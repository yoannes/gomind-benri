import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  AgentMessageRequest,
  AgentMessageResult,
  AgentTranscriptEntry,
  AgentTranscriptResult,
  ContainerInfo,
  OrcaPortInfo,
  OrcaRepoInfo,
  OrcaRuntimeStatus,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProjectInput,
  SkillRunResult,
  TerminalInputResult,
  TerminalScreenResult,
  WorkflowConfig,
  WorkspaceAgentCreateResult,
  WorkspaceTerminalCreateResult,
} from '../../src/shared/types';
import { taskWorkspaceNames } from '../../src/shared/workflow';
import { parseOrcaSnapshot } from './orca-snapshot';
import {
  type AnyRecord,
  asArray,
  asNumber,
  asRecord,
  asString,
  basename,
  extractRepoIdFromWorktreeId,
  firstString,
  normalizeAgentState,
  normalizeTerminalStatus,
  parseOrcaEnvelope,
  worktreeLink,
  worktreeRows,
} from './orca-values';
import { type ExecResult, execLocal, execRemote, shellQuote } from './ssh';

const ORCA_MARKERS = {
  BIN: '___BENRI_ORCA_BIN___',
  STATUS: '___BENRI_ORCA_STATUS___',
  PS: '___BENRI_ORCA_PS___',
  WORKTREES: '___BENRI_ORCA_WORKTREES___',
  TERMINALS: '___BENRI_ORCA_TERMINALS___',
  AGENTS: '___BENRI_ORCA_AGENTS___',
  PORTS: '___BENRI_ORCA_PORTS___',
} as const;

export function buildRemoteOrcaResolveSnippet(customBinary?: string): string {
  if (customBinary?.trim()) {
    return `ORCA_BIN=${shellQuote(customBinary.trim())}`;
  }
  // Important per Orca CLI spec: on Linux, never fall back to bare `orca` because
  // /usr/bin/orca is the GNOME screen reader; prefer ORCA_CLI_COMMAND or `orca-ide`.
  return `
ORCA_BIN=""
if [ -n "$ORCA_CLI_COMMAND" ] && command -v "$ORCA_CLI_COMMAND" >/dev/null 2>&1; then
  ORCA_BIN="$ORCA_CLI_COMMAND"
elif [ "$(uname -s 2>/dev/null)" = "Linux" ]; then
  if command -v orca-ide >/dev/null 2>&1; then
    ORCA_BIN="$(command -v orca-ide)"
  elif [ -x "$HOME/.local/bin/orca-ide" ]; then
    ORCA_BIN="$HOME/.local/bin/orca-ide"
  elif [ -x /usr/local/bin/orca-ide ]; then
    ORCA_BIN="/usr/local/bin/orca-ide"
  fi
else
  if command -v orca >/dev/null 2>&1; then
    ORCA_BIN="$(command -v orca)"
  elif [ -x /Applications/Orca.app/Contents/Resources/bin/orca ]; then
    ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"
  fi
fi
`.trim();
}

function buildRemoteOrcaProbeScript(customBinary?: string, repoId?: string): string {
  const repoFlag = repoId?.trim() ? ` --repo ${shellQuote(`id:${repoId.trim()}`)}` : '';
  return `
${buildRemoteOrcaResolveSnippet(customBinary)}
printf '%s\\n' '${ORCA_MARKERS.BIN}'
printf '%s\\n' "$ORCA_BIN"
if [ -n "$ORCA_BIN" ]; then
  printf '%s\\n' '${ORCA_MARKERS.STATUS}'
  "$ORCA_BIN" status --json 2>&1 || true
  printf '\\n%s\\n' '${ORCA_MARKERS.PS}'
  "$ORCA_BIN" worktree ps --agent-wait --limit 200 --json 2>&1 || true
  printf '\\n%s\\n' '${ORCA_MARKERS.WORKTREES}'
  "$ORCA_BIN" worktree list${repoFlag} --limit 200 --json 2>&1 || true
  printf '\\n%s\\n' '${ORCA_MARKERS.TERMINALS}'
  "$ORCA_BIN" terminal list --limit 200 --include-visual-layouts --json 2>&1 || true
  printf '\\n%s\\n' '${ORCA_MARKERS.AGENTS}'
  "$ORCA_BIN" agent list --json 2>&1 || true
  printf '\\n%s\\n' '${ORCA_MARKERS.PORTS}'
  "$ORCA_BIN" ports --all --json 2>&1 || true
fi
`.trim();
}

function extractMarkerSection(stdout: string, marker: string, allMarkers: string[]): string {
  const idx = stdout.indexOf(marker);
  if (idx === -1) return '';
  const start = idx + marker.length;
  let end = stdout.length;
  for (const m of allMarkers) {
    if (m === marker) continue;
    const next = stdout.indexOf(m, start);
    if (next !== -1 && next < end) end = next;
  }
  return stdout.slice(start, end).trim();
}

export {
  correlateContainersToWorkspaces,
  parseOrcaSnapshot,
  resolveProjectContainerIds,
} from './orca-snapshot';

function localOrcaBinary(project: ProjectInput): string {
  return project.orcaBinaryPath?.trim() || (process.platform === 'linux' ? 'orca-ide' : 'orca');
}

export function parseOrcaReposJson(raw: string): {
  repos: OrcaRepoInfo[];
  error: string | null;
} {
  const env = parseOrcaEnvelope(raw);
  if (!env.ok) {
    return { repos: [], error: env.error ?? 'Failed to list Orca repos' };
  }
  const rec = asRecord(env.result);
  const rawList = Array.isArray(env.result) ? env.result : asArray(rec?.repos ?? rec?.items);

  const repos: OrcaRepoInfo[] = [];
  for (const item of rawList) {
    const r = asRecord(item);
    if (!r) continue;
    const id = asString(r.id);
    if (!id) continue;
    const repoPath = asString(r.path) ?? '';
    const displayName =
      asString(r.displayName) ?? asString(r.name) ?? (repoPath ? basename(repoPath) : id);
    const kind = asString(r.kind) ?? 'git';
    repos.push({ id, displayName, path: repoPath, kind });
  }

  repos.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { repos, error: null };
}

export async function listOrcaRepos(
  input: ProjectInput
): Promise<{ repos: OrcaRepoInfo[]; error: string | null }> {
  if (input.orcaMode === 'local-environment') {
    const envName = input.orcaEnvironment?.trim();
    const envFlags = envName ? ['--environment', envName] : [];
    const bin = localOrcaBinary(input);
    const res = await execLocal(bin, ['repo', 'list', ...envFlags, '--json'], 12000);
    if (!res.ok && !res.stdout) {
      return { repos: [], error: res.error ?? 'Failed to list Orca projects' };
    }
    return parseOrcaReposJson(res.stdout || res.stderr);
  }

  const script = `
${buildRemoteOrcaResolveSnippet(input.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found on remote host" >&2; exit 1; fi
"$ORCA_BIN" repo list --json 2>&1
`.trim();
  const res = await execRemote(input, script, 15000);
  if (!res.ok && !res.stdout) {
    return { repos: [], error: res.error ?? 'Failed to list Orca projects over SSH' };
  }
  return parseOrcaReposJson(res.stdout || res.stderr);
}

// Keep the preflight and the write on the same explicitly selected Orca host.
export async function runOrcaCommand(
  project: ProjectConfig,
  command: 'worktree' | 'agent' | 'terminal',
  args: string[],
  timeout: number
) {
  if (project.orcaMode === 'local-environment') {
    const env = project.orcaEnvironment?.trim();
    if (!env) throw new Error('Select a paired Orca environment in project settings.');
    return execLocal(
      localOrcaBinary(project),
      [command, ...args, '--environment', env, '--json'],
      timeout
    );
  }
  const script = `
${buildRemoteOrcaResolveSnippet(project.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found on remote host" >&2; exit 1; fi
"$ORCA_BIN" ${command} ${args.map(shellQuote).join(' ')} --json
`.trim();
  return execRemote(project, script, timeout);
}

export function orcaWorktreeSelector(
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'kind' | 'path'>
): string {
  if (workspace.kind === 'folder') {
    return workspace.id.includes('::') ? `id:${workspace.id}` : `folder:${workspace.id}`;
  }
  if (workspace.kind === 'worktree' && workspace.id.includes('::')) return `id:${workspace.id}`;
  return `path:${workspace.path}`;
}

export async function createOrcaTerminal(
  project: ProjectConfig,
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'kind' | 'path' | 'name'>,
  options?: { title?: string; command?: string }
): Promise<WorkspaceTerminalCreateResult> {
  const args = ['create', '--worktree', orcaWorktreeSelector(workspace)];
  const title = options?.title?.trim();
  const command = options?.command?.trim();
  if (title) args.push('--title', title);
  if (command) args.push('--command', command);

  const response = await runOrcaCommand(project, 'terminal', args, 30000);
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  const termRec = asRecord(result?.terminal) ?? result;
  const handle =
    asString(termRec?.handle) ??
    asString(termRec?.terminalHandle) ??
    asString(result?.handle) ??
    asString(result?.terminalHandle);

  if (!response.ok || !envelope.ok || !handle) {
    return {
      ok: false,
      error: envelope.error || response.error || 'Could not create terminal in Orca.',
    };
  }

  return {
    ok: true,
    terminal: {
      handle,
      source: 'orca',
      worktreeId: workspace.id,
      worktreePath: workspace.path,
      title: asString(termRec?.title) ?? title ?? workspace.name,
      paneTitle: asString(termRec?.paneTitle),
      tabTitle: asString(termRec?.tabTitle),
      status: normalizeTerminalStatus(termRec?.status ?? 'running'),
      agentIdentity: null,
      agentState: null,
      agentSessionId: null,
      lastPrompt: null,
      lastReply: null,
      preview: null,
      cwd: asString(termRec?.cwd) ?? workspace.path,
      command: asString(termRec?.command) ?? command ?? null,
      tabId: asString(termRec?.tabId),
      leafId: asString(termRec?.leafId),
      updatedAt: Date.now() / 1000,
    },
  };
}

export async function closeOrcaTerminal(
  project: ProjectConfig,
  handle: string
): Promise<{ ok: boolean; error?: string }> {
  const cleanHandle = handle.trim();
  if (!cleanHandle) return { ok: false, error: 'Missing terminal handle.' };
  const response = await runOrcaCommand(
    project,
    'terminal',
    ['close', '--terminal', cleanHandle],
    15000
  );
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  if (!response.ok || !envelope.ok) {
    return {
      ok: false,
      error: envelope.error || response.error || 'Could not close terminal in Orca.',
    };
  }
  return { ok: true };
}

function launchedAgent(
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'path'>,
  agent: string,
  trimmedPrompt: string,
  outcome: AnyRecord
): WorkspaceAgentCreateResult | null {
  const state = trimmedPrompt ? 'working' : 'idle';
  const lastPrompt = trimmedPrompt || null;
  if (outcome.kind === 'structured') {
    const rawHandle = asString(outcome.handle);
    const sessionId =
      firstString(outcome.orcaSessionId, outcome.sessionId) ??
      (rawHandle ? rawHandle.replace(/^orca_session_id:/, '') : null);
    if (!sessionId) return null;
    return {
      ok: true,
      surface: 'chat',
      agent: {
        sessionId,
        source: 'orca',
        kind: 'chat',
        agentType: agent,
        state,
        title: trimmedPrompt ? trimmedPrompt.split('\n', 1)[0].slice(0, 80) : `${agent} chat`,
        worktreeId: workspace.id,
        worktreePath: workspace.path,
        terminalHandle: null,
        paneKey: asString(outcome.paneKey),
        lastPrompt,
        lastReply: null,
        updatedAt: Date.now() / 1000,
      },
    };
  }

  if (outcome.kind === 'terminal') {
    const handle = firstString(outcome.terminalHandle, outcome.handle);
    if (!handle) return null;
    return {
      ok: true,
      surface: 'terminal',
      terminal: {
        handle,
        source: 'orca',
        worktreeId: workspace.id,
        worktreePath: workspace.path,
        title: agent,
        paneTitle: null,
        tabTitle: null,
        status: 'running',
        agentIdentity: agent,
        agentState: state,
        agentSessionId: firstString(outcome.orcaSessionId, outcome.sessionId),
        lastPrompt,
        lastReply: null,
        preview: null,
        cwd: workspace.path,
        command: agent,
        tabId: null,
        leafId: null,
        updatedAt: Date.now() / 1000,
      },
    };
  }
  return null;
}

export async function createOrcaWorkspaceAgent(
  project: ProjectConfig,
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'kind' | 'path' | 'name'>,
  agent: string,
  prompt?: string
): Promise<WorkspaceAgentCreateResult> {
  const trimmedPrompt = prompt?.trim() || '';
  const args = ['launch', '--agent', agent, '--worktree', orcaWorktreeSelector(workspace)];
  if (trimmedPrompt) args.push('--prompt', trimmedPrompt);

  const response = await runOrcaCommand(project, 'agent', args, 60000);
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  const outcome = asRecord(result?.outcome);
  const delivery = asRecord(result?.prompt)?.outcome;

  const promptOk = !trimmedPrompt || delivery === 'journaled' || delivery === 'handed-to-terminal';
  if (response.ok && envelope.ok && outcome && promptOk) {
    const created = launchedAgent(workspace, agent, trimmedPrompt, outcome);
    if (created) return created;
  }

  if (
    envelope.error &&
    !outcome &&
    !/operationId|retry-launch|timed? out|unknown outcome/i.test(envelope.error)
  ) {
    return { ok: false, error: envelope.error };
  }
  return {
    ok: false,
    unconfirmed: true,
    error: [
      envelope.error,
      'Agent launch unconfirmed. Check the workspace in Orca before retrying.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export async function installedOrcaAgents(project: ProjectConfig, root: string): Promise<string[]> {
  const response = await runOrcaCommand(
    project,
    'agent',
    ['installed', '--worktree', `path:${root}`],
    15000
  );
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const agents = asRecord(envelope.result)?.agents;
  if (!response.ok || !envelope.ok || !Array.isArray(agents)) {
    throw new Error(envelope.error || 'Could not list the agents installed in Orca.');
  }
  return agents.flatMap((item) => {
    const id = asString(asRecord(item)?.id);
    return id ? [id] : [];
  });
}

export async function launchOrcaAgent(
  project: ProjectConfig,
  worktreeId: string,
  agent: string,
  prompt: string
): Promise<SkillRunResult> {
  const response = await runOrcaCommand(
    project,
    'agent',
    ['launch', '--agent', agent, '--worktree', `id:${worktreeId}`, '--prompt', prompt],
    60000
  );
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  const outcome = asRecord(result?.outcome);
  const delivery = asRecord(result?.prompt)?.outcome;
  if (
    response.ok &&
    envelope.ok &&
    (outcome?.kind === 'structured' || outcome?.kind === 'terminal') &&
    (asString(outcome.handle) || asString(outcome.sessionId) || asString(outcome.terminalHandle)) &&
    (delivery === 'journaled' || delivery === 'handed-to-terminal')
  ) {
    return { ok: true };
  }
  // Never resubmit a prompt that may already have reached a session.
  if (
    envelope.error &&
    !outcome &&
    !/operationId|retry-launch|timed? out|unknown outcome/i.test(envelope.error)
  ) {
    return { ok: false, error: envelope.error };
  }
  return {
    ok: false,
    unconfirmed: true,
    error: [
      envelope.error,
      'Prompt delivery unconfirmed. Check the workspace in Orca before starting another session.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** Check the current repo even when dashboard polling is paused or its last page was incomplete. */
export async function listRepoWorktrees(project: ProjectConfig, repoId: string) {
  const response = await runOrcaCommand(
    project,
    'worktree',
    ['list', '--repo', `id:${repoId}`, '--limit', '10000'],
    20000
  );
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr);
  const rows = worktreeRows(envelope.result);
  const page = asRecord(envelope.result);
  if (
    !response.ok ||
    !envelope.ok ||
    !rows ||
    page?.truncated === true ||
    (asNumber(page?.totalCount) ?? 0) > rows.length
  ) {
    throw new Error(envelope.error || 'Could not verify the complete Orca workspace list.');
  }
  return rows.flatMap((item) => {
    const raw = asRecord(item);
    const ws = raw && worktreeLink(raw);
    if (!raw || !ws?.id || ws.repoId !== repoId) {
      throw new Error('Could not verify workspaces for the selected Orca repository.');
    }
    return raw.prunable === true ? [] : [ws];
  });
}

export async function createOrcaWorktree(
  project: ProjectConfig,
  repoId: string,
  taskId: string,
  config: WorkflowConfig
): Promise<{ ok: true; worktreeId: string } | { ok: false; error: string }> {
  const { name, branch } = taskWorkspaceNames(taskId, config);
  const { baseBranch, runSetup } = config.workspaceCreate;
  const invalid = (value: string) =>
    !value.trim() || value.startsWith('-') || hasControlCharacters(value);
  if (
    !repoId ||
    invalid(name) ||
    invalid(branch) ||
    (baseBranch && invalid(baseBranch)) ||
    /(^|[\\/])\.{1,2}([\\/]|$)|^[\\/]/.test(name)
  ) {
    throw new Error('Check the workspace name, branch and base branch in benri.yaml.');
  }
  const args = [
    'create',
    '--repo',
    `id:${repoId}`,
    '--name',
    name,
    '--branch',
    branch,
    '--no-parent',
    '--setup',
    runSetup ? 'run' : 'skip',
  ];
  if (baseBranch) args.push('--base-branch', baseBranch);
  const response = await runOrcaCommand(project, 'worktree', args, 120000);
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  const worktreeId =
    asString(asRecord(result?.worktree)?.id) ??
    asString(result?.worktreeId) ??
    asString(result?.id);
  if (
    !response.ok ||
    !envelope.ok ||
    !worktreeId ||
    extractRepoIdFromWorktreeId(worktreeId) !== repoId
  ) {
    return {
      ok: false,
      error: envelope.error || 'Creation unconfirmed. Check Orca before trying again.',
    };
  }
  return { ok: true, worktreeId };
}

async function fetchLocalOrcaSnapshot(
  project: ProjectConfig,
  containers: ContainerInfo[],
  filterOptions: { repoId?: string }
) {
  const envName = project.orcaEnvironment?.trim();
  const envFlags = envName ? ['--environment', envName] : [];
  const repoFlags = project.orcaRepoId?.trim() ? ['--repo', `id:${project.orcaRepoId.trim()}`] : [];
  const bin = localOrcaBinary(project);

  const [statusRes, psRes, wtRes, termRes, agentRes, portsRes] = await Promise.all([
    execLocal(bin, ['status', ...envFlags, '--json'], 12000),
    execLocal(
      bin,
      ['worktree', 'ps', '--agent-wait', '--limit', '200', ...envFlags, '--json'],
      15000
    ),
    execLocal(
      bin,
      ['worktree', 'list', ...repoFlags, '--limit', '200', ...envFlags, '--json'],
      15000
    ),
    execLocal(
      bin,
      ['terminal', 'list', '--limit', '200', '--include-visual-layouts', ...envFlags, '--json'],
      15000
    ),
    execLocal(bin, ['agent', 'list', ...envFlags, '--json'], 12000),
    execLocal(bin, ['ports', '--all', ...envFlags, '--json'], 12000),
  ]);

  return parseOrcaSnapshot(
    {
      binaryUsed: `${bin}${envName ? ` --environment ${envName}` : ''}`,
      statusRaw: statusRes.stdout || statusRes.stderr,
      psRaw: psRes.stdout || psRes.stderr,
      worktreesRaw: wtRes.stdout || wtRes.stderr,
      terminalsRaw: termRes.stdout || termRes.stderr,
      agentsRaw: agentRes.stdout || agentRes.stderr,
      portsRaw: portsRes.stdout || portsRes.stderr,
    },
    containers,
    filterOptions
  );
}

export async function fetchOrcaSnapshot(
  project: ProjectConfig,
  containers: ContainerInfo[]
): Promise<{
  orcaRuntime: OrcaRuntimeStatus;
  workspaces: OrcaWorkspaceInfo[];
  orphanTerminals: OrcaTerminalInfo[];
  allPorts: OrcaPortInfo[];
  warnings: string[];
}> {
  const filterOptions = {
    repoId: project.orcaRepoId,
  };

  if (project.orcaMode === 'local-environment') {
    return fetchLocalOrcaSnapshot(project, containers, filterOptions);
  }

  // Default: remote-ssh mode
  const script = buildRemoteOrcaProbeScript(project.orcaBinaryPath, project.orcaRepoId);
  const res = await execRemote(project, script, 22000);
  if (!res.ok && !res.stdout) {
    return {
      orcaRuntime: {
        available: false,
        running: false,
        worktreeListAvailable: false,
        binaryUsed: null,
        version: null,
        error: res.error ?? 'Failed to query Orca CLI over SSH',
      },
      workspaces: [],
      orphanTerminals: [],
      allPorts: [],
      warnings: [],
    };
  }

  const allMarkers = Object.values(ORCA_MARKERS);
  const binUsed = extractMarkerSection(res.stdout, ORCA_MARKERS.BIN, allMarkers) || null;

  return parseOrcaSnapshot(
    {
      binaryUsed: binUsed,
      statusRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.STATUS, allMarkers),
      psRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.PS, allMarkers),
      worktreesRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.WORKTREES, allMarkers),
      terminalsRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.TERMINALS, allMarkers),
      agentsRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.AGENTS, allMarkers),
      portsRaw: extractMarkerSection(res.stdout, ORCA_MARKERS.PORTS, allMarkers),
    },
    containers,
    filterOptions
  );
}

export function parseTerminalReceipt(handle: string, raw: string): TerminalInputResult {
  const envelope = parseOrcaEnvelope(raw, true);
  const receipt = asRecord(asRecord(envelope.result)?.send);
  if (envelope.ok && receipt?.accepted === true && receipt.handle === handle) {
    return { ok: true };
  }
  return {
    ok: false,
    error: envelope.error || 'Input unconfirmed. Check the terminal before sending it again.',
  };
}

export function parseTerminalScreenJson(handle: string, raw: string): TerminalScreenResult {
  const env = parseOrcaEnvelope(raw);
  if (!env.ok) {
    return {
      ok: false,
      handle,
      status: 'unknown',
      source: null,
      lines: [],
      nextCursor: null,
      error: env.error ?? 'Could not parse terminal output',
    };
  }

  const resRec = asRecord(env.result);
  const termRec = asRecord(resRec?.terminal) ?? resRec;
  const tail = asArray(termRec?.tail).map((line) => String(line));
  const status = normalizeTerminalStatus(termRec?.status);
  const source = asString(termRec?.source);
  const rawCursor = termRec?.nextCursor;
  const nextCursor =
    typeof rawCursor === 'number' || typeof rawCursor === 'string' ? rawCursor : null;

  return {
    ok: true,
    handle,
    status,
    source,
    lines: tail,
    nextCursor,
    error: null,
  };
}

export async function fetchTerminalScreen(
  project: ProjectConfig,
  handle: string
): Promise<TerminalScreenResult> {
  let raw = '';

  if (project.orcaMode === 'local-environment') {
    const envName = project.orcaEnvironment?.trim();
    const envFlags = envName ? ['--environment', envName] : [];
    const bin = project.orcaBinaryPath?.trim() || 'orca';
    const res = await execLocal(
      bin,
      ['terminal', 'read', '--terminal', handle, '--screen', ...envFlags, '--json'],
      12000
    );
    raw = res.stdout || res.stderr;
  } else {
    const script = `
${buildRemoteOrcaResolveSnippet(project.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found" >&2; exit 1; fi
"$ORCA_BIN" terminal read --terminal ${shellQuote(handle)} --screen --json 2>&1 || "$ORCA_BIN" terminal read --terminal ${shellQuote(handle)} --limit 120 --json 2>&1
`.trim();
    const res = await execRemote(project, script, 15000);
    if (!res.ok && !res.stdout) {
      return {
        ok: false,
        handle,
        status: 'unknown',
        source: null,
        lines: [],
        nextCursor: null,
        error: res.error ?? 'Failed to read terminal output',
      };
    }
    raw = res.stdout || res.stderr;
  }

  return parseTerminalScreenJson(handle, raw);
}

export async function openTerminalInOrca(
  project: ProjectConfig,
  handle: string
): Promise<{ ok: boolean; error: string | null }> {
  if (project.orcaMode === 'local-environment') {
    const envName = project.orcaEnvironment?.trim();
    const envFlags = envName ? ['--environment', envName] : [];
    const bin = project.orcaBinaryPath?.trim() || 'orca';
    const res = await execLocal(
      bin,
      ['terminal', 'switch', '--terminal', handle, ...envFlags, '--json'],
      10000
    );
    if (!res.ok && !res.stdout) {
      return { ok: false, error: res.error ?? 'Failed to switch terminal in Orca' };
    }
    const env = parseOrcaEnvelope(res.stdout || res.stderr);
    return { ok: env.ok, error: env.error };
  }

  const script = `
${buildRemoteOrcaResolveSnippet(project.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found" >&2; exit 1; fi
"$ORCA_BIN" terminal switch --terminal ${shellQuote(handle)} --json 2>&1
`.trim();
  const res = await execRemote(project, script, 10000);
  if (!res.ok && !res.stdout) {
    return { ok: false, error: res.error ?? 'Failed to switch terminal over SSH' };
  }
  const env = parseOrcaEnvelope(res.stdout || res.stderr);
  return { ok: env.ok, error: env.error };
}

// Match the host and binary used for agent reads. Never retry a write on another route.
export async function sendAgentMessage(
  project: ProjectConfig,
  request: AgentMessageRequest
): Promise<AgentMessageResult> {
  const { sessionId, text, now } = request;
  if (project.id !== request.projectId || typeof sessionId !== 'string' || !sessionId.trim()) {
    return { ok: false, error: 'Select a chat in this project first.' };
  }
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) {
    return { ok: false, error: 'Enter a text message.' };
  }

  // A single --text= argument keeps leading dashes and line breaks in the message.
  const args = ['agent', 'send', `--id=${sessionId}`, `--text=${text}`, '--json'];
  if (now === true) args.push('--now');
  let response: ExecResult;
  if (project.orcaMode === 'local-environment') {
    const env = project.orcaEnvironment?.trim();
    if (env) args.push('--environment', env);
    response = await execLocal(project.orcaBinaryPath?.trim() || 'orca', args, 20000);
  } else {
    const script = `
${buildRemoteOrcaResolveSnippet(project.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found" >&2; exit 1; fi
"$ORCA_BIN" ${args.map(shellQuote).join(' ')}
`.trim();
    response = await execRemote(project, script, 20000);
  }

  // execFile errors may contain the command (including the entire private draft).
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  if (
    !response.ok ||
    !envelope.ok ||
    !result ||
    result.accepted === false ||
    result.status === 'refused'
  ) {
    return {
      ok: false,
      error:
        envelope.error ||
        asString(result?.message) ||
        'Delivery unconfirmed. Check the conversation before sending again.',
    };
  }
  return { ok: true, queued: result.queued === true || result.status === 'queued' };
}

export function parseAgentTranscriptJson(sessionId: string, raw: string): AgentTranscriptResult {
  const env = parseOrcaEnvelope(raw);
  if (!env.ok) {
    return {
      ok: false,
      sessionId,
      kind: null,
      agent: null,
      source: null,
      state: 'unknown',
      limited: false,
      entries: [],
      error: env.error ?? 'Could not parse agent transcript',
    };
  }

  const resRec = asRecord(env.result);
  const rawEntries = asArray(resRec?.entries ?? resRec?.messages);
  const entries: AgentTranscriptEntry[] = [];

  for (const item of rawEntries) {
    const r = asRecord(item);
    if (!r) continue;
    const kind = asString(r.kind) ?? (asString(r.text) ? 'message' : 'tool');
    entries.push({
      kind,
      role: asString(r.role),
      text: asString(r.text) ?? asString(r.content),
      name: asString(r.name) ?? asString(r.toolName),
      state: asString(r.state) ?? asString(r.status),
    });
  }

  return {
    ok: true,
    sessionId: asString(resRec?.orcaSessionId) ?? sessionId,
    kind: asString(resRec?.kind),
    agent: asString(resRec?.agent),
    source: asString(resRec?.source),
    state: normalizeAgentState(resRec?.state),
    limited: Boolean(resRec?.limited),
    entries,
    error: null,
  };
}

export async function fetchAgentTranscript(
  project: ProjectConfig,
  sessionId: string
): Promise<AgentTranscriptResult> {
  let raw = '';

  if (project.orcaMode === 'local-environment') {
    const envName = project.orcaEnvironment?.trim();
    const envFlags = envName ? ['--environment', envName] : [];
    const bin = project.orcaBinaryPath?.trim() || 'orca';
    const res = await execLocal(
      bin,
      ['agent', 'read', sessionId, '--limit', '100', ...envFlags, '--json'],
      15000
    );
    if (!res.ok && !res.stdout) {
      return {
        ok: false,
        sessionId,
        kind: null,
        agent: null,
        source: null,
        state: 'unknown',
        limited: false,
        entries: [],
        error: res.error ?? 'Failed to read agent transcript',
      };
    }
    raw = res.stdout || res.stderr;
  } else {
    const script = `
${buildRemoteOrcaResolveSnippet(project.orcaBinaryPath)}
if [ -z "$ORCA_BIN" ]; then echo "Orca CLI not found" >&2; exit 1; fi
"$ORCA_BIN" agent read ${shellQuote(sessionId)} --limit 100 --json 2>&1
`.trim();
    const res = await execRemote(project, script, 15000);
    if (!res.ok && !res.stdout) {
      return {
        ok: false,
        sessionId,
        kind: null,
        agent: null,
        source: null,
        state: 'unknown',
        limited: false,
        entries: [],
        error: res.error ?? 'Failed to read agent transcript over SSH',
      };
    }
    raw = res.stdout || res.stderr;
  }

  return parseAgentTranscriptJson(sessionId, raw);
}
