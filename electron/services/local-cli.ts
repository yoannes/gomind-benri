import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type AssistantSetupEvent,
  extractAuthHints,
  type LocalCliInstallPlan,
  type LocalCliStatus,
  parseCliAuthStatus,
  parseLocalCliStreamLine,
  stripAnsiCodes,
} from '../../src/shared/assistant';
import { PROVIDER_KINDS, type ProviderKind, providerLabel } from '../../src/shared/types';
import { getAugmentedEnv } from './local-command';

const execFileAsync = promisify(execFile);

const PROBE_TIMEOUT_MS = 5_000;
const TURN_TIMEOUT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 180_000;
const LOGIN_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHUNK = 8_192;
const MAX_TURN_BUFFER = 512 * 1024;

const PROVIDER_BINARIES: Record<ProviderKind, string> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'agy',
};

export interface LocalCliCommand {
  bin: string;
  args: string[];
  stdinText: string | null;
  cwd: string;
}

export interface LocalToolAvailability {
  hasCurl: boolean;
  hasBash: boolean;
  hasBrew: boolean;
  hasNpm: boolean;
}

interface CliInstallSpec {
  plan: LocalCliInstallPlan;
  exec: { bin: string; args: string[] } | null;
}

function nvmBinDirs(home: string): string[] {
  const root = path.join(home, '.nvm', 'versions', 'node');
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, 6)
      .map((version) => path.join(root, version, 'bin'));
  } catch {
    return [];
  }
}

/** Builds a local environment with common user-level CLI directories on PATH. */
function getLocalCliEnv(home = os.homedir()): NodeJS.ProcessEnv {
  const base = getAugmentedEnv();
  const userBins = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.antigravity', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.cargo', 'bin'),
    '/Applications/Antigravity.app/Contents/Resources/app/bin',
    ...nvmBinDirs(home),
  ];
  const existing = (base.PATH ?? '').split(':').filter(Boolean);
  const merged = Array.from(new Set([...userBins, ...existing]));
  return { ...base, PATH: merged.join(':') };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveLocalBinary(name: string, env: NodeJS.ProcessEnv): string | null {
  const parts = (env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of parts) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Pure builder for read-only local assistant invocations (isolated from remote relay flags). */
export function buildAssistantTurnCommand(
  provider: ProviderKind,
  binPath: string,
  docsDir: string,
  systemPrompt: string,
  prompt: string
): LocalCliCommand {
  if (provider === 'claude') {
    return {
      bin: binPath,
      args: [
        '--print',
        '--verbose',
        '--output-format',
        'stream-json',
        '--tools',
        'Read,Glob,Grep',
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        'Read,Glob,Grep',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--append-system-prompt',
        systemPrompt,
      ],
      stdinText: prompt,
      cwd: docsDir,
    };
  }
  const combined = `${systemPrompt}\n\nUser request:\n${prompt}`;
  if (provider === 'codex') {
    return {
      bin: binPath,
      args: [
        'exec',
        '--json',
        '--sandbox',
        'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '-C',
        docsDir,
        '-',
      ],
      stdinText: combined,
      cwd: docsDir,
    };
  }
  return {
    bin: binPath,
    args: [
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--sandbox',
      '--disable-slash-commands',
      `--print=${combined}`,
    ],
    stdinText: null,
    cwd: docsDir,
  };
}

/** Pure builder describing how a missing local CLI can be installed with explicit user approval. */
export function buildCliInstallSpec(
  provider: ProviderKind,
  tools: LocalToolAvailability
): CliInstallSpec {
  if (provider === 'claude') {
    const commandLabel = 'curl -fsSL https://claude.ai/install.sh | bash';
    const externalUrl = 'https://docs.anthropic.com/en/docs/claude-code/overview';
    if (tools.hasCurl && tools.hasBash) {
      return {
        plan: { supported: true, commandLabel, prereqError: null, externalUrl },
        exec: { bin: 'bash', args: ['-c', commandLabel] },
      };
    }
    return {
      plan: {
        supported: false,
        commandLabel,
        prereqError: 'curl and bash are required to run the Claude Code installer.',
        externalUrl,
      },
      exec: null,
    };
  }
  if (provider === 'codex') {
    const externalUrl = 'https://github.com/openai/codex';
    if (tools.hasBrew) {
      return {
        plan: {
          supported: true,
          commandLabel: 'brew install --cask codex',
          prereqError: null,
          externalUrl,
        },
        exec: { bin: 'brew', args: ['install', '--cask', 'codex'] },
      };
    }
    if (tools.hasNpm) {
      return {
        plan: {
          supported: true,
          commandLabel: 'npm install -g @openai/codex',
          prereqError: null,
          externalUrl,
        },
        exec: { bin: 'npm', args: ['install', '-g', '@openai/codex'] },
      };
    }
    return {
      plan: {
        supported: false,
        commandLabel: 'brew install --cask codex',
        prereqError: 'Install Homebrew or Node.js (npm) first, or install Claude Code instead.',
        externalUrl,
      },
      exec: null,
    };
  }
  return {
    plan: {
      supported: false,
      commandLabel: 'Install Antigravity CLI (agy)',
      prereqError:
        'Install Antigravity on this computer to get the agy CLI, then click Check again.',
      externalUrl: 'https://antigravity.google',
    },
    exec: null,
  };
}

export function buildCliLoginCommand(
  provider: ProviderKind,
  binPath: string
): { bin: string; args: string[] } {
  if (provider === 'claude') return { bin: binPath, args: ['auth', 'login'] };
  if (provider === 'codex') return { bin: binPath, args: ['login'] };
  return { bin: binPath, args: ['login'] };
}

function authStatusArgs(provider: ProviderKind): string[] {
  if (provider === 'claude') return ['auth', 'status'];
  if (provider === 'codex') return ['login', 'status'];
  return ['login', '--status'];
}

async function runQuickProbe(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      env,
    });
    return { exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

export interface LocalTurnResult {
  ok: boolean;
  text: string;
  error: string | null;
  cancelled?: boolean;
}

interface TurnStreamState {
  text: string;
  tool: string | null;
  streamError: string | null;
  sawJson: boolean;
  rawLines: string[];
}

function applyParsedLine(
  state: TurnStreamState,
  provider: ProviderKind,
  line: string,
  onStream: (text: string, tool: string | null) => void
): void {
  const parsed = parseLocalCliStreamLine(provider, line);
  if (!parsed) {
    const clean = stripAnsiCodes(line).trim();
    if (clean && !clean.startsWith('{') && state.rawLines.length < 200) {
      state.rawLines.push(clean);
    }
    return;
  }
  state.sawJson = true;
  if (parsed.error) state.streamError = parsed.error;
  if (parsed.toolName) state.tool = parsed.toolName;
  if (parsed.textDelta) {
    state.text += parsed.textDelta;
    state.tool = null;
  } else if (parsed.textSnapshot) {
    state.text = parsed.textSnapshot;
    state.tool = null;
  }
  onStream(state.text, state.tool);
}

/** Manages local CLI discovery, user-approved installation, local login, and read-only assistant turns. */
export class LocalCliManager {
  private readonly activeSetups = new Map<string, ChildProcess>();
  private readonly cancelledSetups = new Set<string>();
  private readonly activeTurns = new Set<ChildProcess>();

  private toolAvailability(env: NodeJS.ProcessEnv): LocalToolAvailability {
    return {
      hasCurl: Boolean(resolveLocalBinary('curl', env)),
      hasBash: Boolean(resolveLocalBinary('bash', env)),
      hasBrew: Boolean(resolveLocalBinary('brew', env)),
      hasNpm: Boolean(resolveLocalBinary('npm', env)),
    };
  }

  async detectProvider(provider: ProviderKind): Promise<LocalCliStatus> {
    const env = getLocalCliEnv();
    const tools = this.toolAvailability(env);
    const { plan } = buildCliInstallSpec(provider, tools);
    const binPath = resolveLocalBinary(PROVIDER_BINARIES[provider], env);
    if (!binPath) {
      return {
        provider,
        installed: false,
        binaryPath: null,
        loggedIn: false,
        accountLabel: null,
        statusText: `${providerLabel(provider)} CLI not installed`,
        install: plan,
      };
    }
    const probe = await runQuickProbe(binPath, authStatusArgs(provider), env);
    const auth = parseCliAuthStatus(provider, probe.exitCode, probe.stdout, probe.stderr);
    return {
      provider,
      installed: true,
      binaryPath: binPath,
      loggedIn: auth.loggedIn,
      accountLabel: auth.accountLabel,
      statusText: auth.statusText,
      install: plan,
    };
  }

  detectAll(): Promise<LocalCliStatus[]> {
    return Promise.all(PROVIDER_KINDS.map((provider) => this.detectProvider(provider)));
  }

  startInstall(
    provider: ProviderKind,
    runId: string,
    onEvent: (event: AssistantSetupEvent) => void
  ): { ok: true } | { ok: false; error: string } {
    if (this.activeSetups.has(runId)) {
      return { ok: false, error: 'An installation is already running.' };
    }
    const env = getLocalCliEnv();
    const spec = buildCliInstallSpec(provider, this.toolAvailability(env));
    if (!spec.exec) {
      return { ok: false, error: spec.plan.prereqError ?? 'Automatic install is unavailable.' };
    }
    this.spawnSetupProcess({
      runId,
      kind: 'install',
      provider,
      bin: spec.exec.bin,
      args: spec.exec.args,
      env,
      timeoutMs: INSTALL_TIMEOUT_MS,
      onEvent,
    });
    return { ok: true };
  }

  startLogin(
    provider: ProviderKind,
    runId: string,
    onEvent: (event: AssistantSetupEvent) => void
  ): { ok: true } | { ok: false; error: string } {
    if (this.activeSetups.has(runId)) {
      return { ok: false, error: 'Sign-in is already running.' };
    }
    const env = getLocalCliEnv();
    const binPath = resolveLocalBinary(PROVIDER_BINARIES[provider], env);
    if (!binPath) {
      return {
        ok: false,
        error: `Install ${providerLabel(provider)} CLI first before signing in.`,
      };
    }
    const cmd = buildCliLoginCommand(provider, binPath);
    this.spawnSetupProcess({
      runId,
      kind: 'login',
      provider,
      bin: cmd.bin,
      args: cmd.args,
      env,
      timeoutMs: LOGIN_TIMEOUT_MS,
      onEvent,
    });
    return { ok: true };
  }

  sendLoginInput(runId: string, text: string): boolean {
    const child = this.activeSetups.get(runId);
    if (!child?.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(`${text}\n`);
      return true;
    } catch {
      return false;
    }
  }

  cancelSetup(runId: string): void {
    const child = this.activeSetups.get(runId);
    if (!child) return;
    this.cancelledSetups.add(runId);
    this.activeSetups.delete(runId);
    child.kill('SIGTERM');
  }

  stopAll(): void {
    for (const [runId, child] of this.activeSetups) {
      this.cancelledSetups.add(runId);
      child.kill('SIGTERM');
    }
    this.activeSetups.clear();
    for (const child of this.activeTurns) {
      child.kill('SIGTERM');
    }
    this.activeTurns.clear();
  }

  private spawnSetupProcess(params: {
    runId: string;
    kind: 'install' | 'login';
    provider: ProviderKind;
    bin: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onEvent: (event: AssistantSetupEvent) => void;
  }): void {
    const { runId, kind, provider, bin, args, env, timeoutMs, onEvent } = params;
    const child = spawn(bin, args, {
      cwd: os.homedir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.activeSetups.set(runId, child);
    let combinedTail = '';
    let settled = false;
    const finish = (event: AssistantSetupEvent) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this.activeSetups.get(runId) === child) this.activeSetups.delete(runId);
      this.cancelledSetups.delete(runId);
      onEvent(event);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({
        runId,
        kind,
        provider,
        event: 'error',
        error: `${kind === 'install' ? 'Installation' : 'Sign-in'} timed out.`,
      });
    }, timeoutMs);
    const handleChunk = (raw: Buffer) => {
      const chunk = stripAnsiCodes(raw.toString('utf8')).slice(0, MAX_OUTPUT_CHUNK);
      if (!chunk) return;
      combinedTail = (combinedTail + chunk).slice(-8192);
      const hints = kind === 'login' ? extractAuthHints(provider, combinedTail) : null;
      onEvent({
        runId,
        kind,
        provider,
        event: 'output',
        chunk,
        authUrl: hints?.authUrl ?? undefined,
        deviceCode: hints?.deviceCode ?? undefined,
        needsCodeInput: hints?.needsCodeInput || undefined,
      });
    };
    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.once('error', (err) => {
      finish({ runId, kind, provider, event: 'error', error: err.message });
    });
    child.once('close', (code) => {
      if (this.cancelledSetups.has(runId)) {
        finish({ runId, kind, provider, event: 'cancelled' });
        return;
      }
      if (code === 0) {
        finish({ runId, kind, provider, event: 'completed' });
        return;
      }
      const lastLine =
        combinedTail
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .at(-1) ?? '';
      finish({
        runId,
        kind,
        provider,
        event: 'error',
        error: lastLine.slice(0, 240) || `Process exited with code ${code ?? 'unknown'}.`,
      });
    });
  }

  runTurn(params: {
    provider: ProviderKind;
    binPath: string;
    docsDir: string;
    systemPrompt: string;
    prompt: string;
    signal: AbortSignal;
    onStream: (text: string, tool: string | null) => void;
  }): Promise<LocalTurnResult> {
    const { provider, binPath, docsDir, systemPrompt, prompt, signal, onStream } = params;
    const cmd = buildAssistantTurnCommand(provider, binPath, docsDir, systemPrompt, prompt);
    const env = getLocalCliEnv();
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve({ ok: false, text: '', error: 'Cancelled.', cancelled: true });
        return;
      }
      const child = spawn(cmd.bin, cmd.args, {
        cwd: cmd.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.activeTurns.add(child);
      const state: TurnStreamState = {
        text: '',
        tool: null,
        streamError: null,
        sawJson: false,
        rawLines: [],
      };
      let stdoutBuf = '';
      let stderrTail = '';
      let totalBytes = 0;
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.activeTurns.delete(child);
      };
      const finish = (result: LocalTurnResult) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(result);
      };
      const onAbort = () => {
        child.kill('SIGTERM');
        finish({ ok: false, text: '', error: 'Cancelled.', cancelled: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish({ ok: false, text: '', error: 'The assistant took too long to respond.' });
      }, TURN_TIMEOUT_MS);

      child.stdout?.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_TURN_BUFFER) return;
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) applyParsedLine(state, provider, line, onStream);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + stripAnsiCodes(chunk.toString('utf8'))).slice(-4096);
      });
      child.once('error', (err) => {
        finish({ ok: false, text: '', error: err.message });
      });
      child.once('close', (code) => {
        if (stdoutBuf.trim()) applyParsedLine(state, provider, stdoutBuf, onStream);
        const reply = (state.text || (!state.sawJson ? state.rawLines.join('\n') : '')).trim();
        if (code === 0 && reply && !state.streamError) {
          finish({ ok: true, text: reply, error: null });
          return;
        }
        const errText =
          state.streamError ||
          stderrTail.trim().split(/\r?\n/).at(-1) ||
          'No usable reply from the local CLI.';
        finish({ ok: false, text: reply, error: errText.slice(0, 300) });
      });

      if (cmd.stdinText !== null && child.stdin) {
        child.stdin.write(cmd.stdinText);
        child.stdin.end();
      } else {
        child.stdin?.end();
      }
    });
  }
}
