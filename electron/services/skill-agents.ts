import { spawn } from 'node:child_process';
import { skillPrompt } from '../../src/shared/skills';
import {
  type OrcaAgentInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
  type SkillRunResult,
  type SkillSelection,
} from '../../src/shared/types';
import type { RelayManager } from './relay-manager';
import { checkoutGuard } from './skills';
import { buildPersistentSshInvocation, execRemote, getAugmentedEnv, shellQuote } from './ssh';

const binaries = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const commands = {
  claude: 'claude --print --output-format text "$prompt"',
  codex: 'codex exec --sandbox workspace-write "$prompt"',
  antigravity:
    'if [ -n "$BENRI_ANTIGRAVITY_APP_DATA_DIR" ]; then exec agy --app_data_dir "$BENRI_ANTIGRAVITY_APP_DATA_DIR" --print="$prompt" --output-format text; else exec agy --print="$prompt" --output-format text; fi',
};

export function isCliAgent(agent: string): agent is ProviderKind {
  return PROVIDER_KINDS.some((kind) => kind === agent);
}

export async function installedCliAgents(project: ProjectConfig): Promise<string[]> {
  const script = PROVIDER_KINDS.map(
    (kind) => `if command -v ${binaries[kind]} >/dev/null 2>&1; then echo ${kind}; fi`
  ).join('\n');
  const result = await execRemote(project, script);
  if (!result.ok) throw new Error(result.error || 'Could not check installed agents.');
  return result.stdout.split(/\r?\n/).filter(isCliAgent);
}

export async function verifyAgentAccount(
  project: ProjectConfig,
  agent: ProviderKind,
  accountId: string,
  relay?: Pick<RelayManager, 'listAccounts'>
) {
  if (!accountId.trim() || !relay) {
    throw new Error('Select a signed-in account for this agent.');
  }
  const roster = await relay.listAccounts(project.id, true);
  const record = roster.accounts.find(
    (account) =>
      account.id === accountId &&
      account.provider === agent &&
      Boolean(roster.ownerUserId) &&
      account.ownerUserId === roster.ownerUserId
  );
  if (!roster.ok || !record?.loggedIn || !record.configDir.startsWith('/')) {
    throw new Error(
      roster.error || 'The selected account is unavailable. Sign in again in AI providers.'
    );
  }

  return record;
}

const safeAccountSegment = /^[A-Za-z0-9_-]{1,96}$/;

function antigravityAccountScript(ownerUserId: string, accountId: string, dir: string): string {
  if (!safeAccountSegment.test(ownerUserId) || !safeAccountSegment.test(accountId)) {
    throw new Error(
      'The selected Antigravity account is unavailable. Sign in again in AI providers.'
    );
  }
  const rel = `benri/${ownerUserId}/${accountId}`;
  const parent = `benri/${ownerUserId}`;
  return `unset GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_GEMINI_BASE_URL
mkdir -p "$HOME/.gemini/${parent}"
chmod 700 "$HOME/.gemini/benri" "$HOME/.gemini/${parent}" 2>/dev/null || true
if [ -e "$HOME/.gemini/${rel}" ] && [ ! -L "$HOME/.gemini/${rel}" ]; then echo "Antigravity account link path is occupied." >&2; exit 1; fi
ln -sfn ${dir} "$HOME/.gemini/${rel}"
export BENRI_ANTIGRAVITY_APP_DATA_DIR=${shellQuote(rel)} JETSKI_APP_DATA_DIR=${dir} ANTIGRAVITY_GEMINI_DIR=${dir} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`;
}

// Resolve private directories from the current owner's relay roster. Never accept
// an environment variable, config path or binary name from the renderer.
export async function accountEnvironment(
  project: ProjectConfig,
  skill: SkillSelection,
  relay?: Pick<RelayManager, 'listAccounts'>
): Promise<string> {
  if (project.sharedRelay && !skill.accountId)
    throw new Error('Select your account in AI providers for shared mode.');
  if (!skill.accountId) return '';
  const { agent, accountId } = skill;
  if (!isCliAgent(agent)) throw new Error('Select a supported agent.');
  const record = await verifyAgentAccount(project, agent, accountId, relay);
  // Match the isolated CLI homes used for account sign-in in relay/src/accounts.rs.
  const dir = shellQuote(record.configDir);
  const settings = {
    claude: `unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
export CLAUDE_CONFIG_DIR=${dir}`,
    codex: `unset OPENAI_API_KEY CODEX_API_KEY
export CODEX_HOME=${dir}`,
    antigravity: antigravityAccountScript(record.ownerUserId, record.id, dir),
  };
  return `test -d ${dir} || { echo "Account directory missing on the server." >&2; exit 1; }
${settings[agent]}`;
}

export interface SkillWorkspace {
  id: string;
  path: string;
  branch: string | null;
}

export async function launchCliAgent(
  project: ProjectConfig,
  root: string,
  workspace: SkillWorkspace,
  skill: SkillSelection,
  environment: string,
  onUpdate: (agent: OrcaAgentInfo) => void
): Promise<SkillRunResult> {
  if (!isCliAgent(skill.agent)) throw new Error('Select a supported server CLI agent.');
  const prompt = skillPrompt(skill);
  const marker = 'BENRI_SKILL_START\n';
  const script = `[ "$(/usr/bin/uname -s)" = Darwin ] || { echo "Linux agents require the connected Benri relay and Bubblewrap." >&2; exit 1; }
${checkoutGuard(root, workspace.path, workspace.branch)}
${environment}
command -v ${binaries[skill.agent]} >/dev/null || { echo "Install ${binaries[skill.agent]} on the project server." >&2; exit 1; }
test -f ${shellQuote(`.agents/skills/${skill.name}/SKILL.md`)} || { echo "Skill disappeared from the workspace." >&2; exit 1; }
prompt=${shellQuote(prompt)}
printf 'BENRI_SKILL_START\\n'
${skill.agent === 'antigravity' ? commands.antigravity : `exec ${commands[skill.agent]}`}`;
  const { bin, args } = await buildPersistentSshInvocation(project, script);
  const session: OrcaAgentInfo = {
    kind: 'cli',
    agentType: skill.agent,
    title: skill.name,
    sessionId: null,
    paneKey: null,
    worktreeId: workspace.id,
    worktreePath: workspace.path,
    terminalHandle: null,
    state: 'working',
    lastPrompt: prompt,
    lastReply: null,
  };

  // Keep a dedicated SSH channel open for the session. Normal command timeouts
  // would interrupt a skill while it waits for the workspace to become ready.
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env: getAugmentedEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let started = false;
    const timeout = setTimeout(() => {
      child.kill();
      resolve({
        ok: false,
        unconfirmed: true,
        error: 'Agent startup timed out. Check the server before retrying.',
      });
    }, 30000);

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (!started && stdout.includes(marker)) {
        clearTimeout(timeout);
        started = true;
        stdout = stdout.slice(stdout.indexOf(marker) + marker.length);
        onUpdate(session);
        resolve({ ok: true });
      }
      stdout = stdout.slice(-16384);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.once('error', (err) => {
      clearTimeout(timeout);
      resolve({ ok: false, error: err.message });
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      const error = stderr.trim() || stdout.trim() || 'The agent connection closed.';
      const lost = code === 255 || code === null;
      if (!started) {
        resolve({ ok: false, error, unconfirmed: lost });
        return;
      }
      onUpdate({
        ...session,
        ...exitSummary(code, lost, stdout, error),
      });
    });
  });
}

function exitSummary(code: number | null, lost: boolean, stdout: string, error: string) {
  if (code === 0) return { state: 'done', lastReply: stdout.trim() || 'Finished' } as const;
  return { state: lost ? 'unknown' : 'exited', lastReply: error } as const;
}
