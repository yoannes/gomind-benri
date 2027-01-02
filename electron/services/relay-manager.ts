import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AutopilotEnvEntry,
  AutopilotEnvSnapshot,
  AutopilotEnvWriteEntry,
  AutopilotResumeRequest,
  AutopilotRunInfo,
} from '../../src/shared/autopilot';
import {
  hasModelSettings,
  type ProviderModelChoice,
  type ReasoningEffort,
} from '../../src/shared/autopilot-model';
import type { StopJobResult } from '../../src/shared/jobs';
import { type SharedEvent, sharedActivity } from '../../src/shared/shared-relay';
import type {
  AccountLoginEvent,
  AccountLoginStartRequest,
  AgentInfo,
  AgentMessageRequest,
  AgentMessageResult,
  AgentRetryRequest,
  AgentRetryResult,
  AgentSteerRequest,
  AgentSteerResult,
  ContainerInfo,
  ContainerRuntimeStatus,
  HostMetrics,
  InspectorStreamEvent,
  InspectorSubscribeRequest,
  McpLoginResult,
  McpRelayUpdateResult,
  ProjectConfig,
  ProviderKind,
  RelayAccountInfo,
  RelayAccountsListResult,
  RelayStatus,
  TerminalInfo,
  TerminalInput,
  TerminalInputRequest,
  TerminalInputResult,
} from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC, PROVIDER_KINDS } from '../../src/shared/types';
import type { AccountUsage, UsageSnapshot, UsageWindow } from '../../src/shared/usage';
import type { PlanStep, RecoveryPlan, ReviewScope } from './autopilot-review';
import { resolveProjectDiskPath } from './docker';
import type { RelayGomindCredentials, RelaySyncedAuth } from './gomind-auth';
import { McpLogin, type McpLoginTarget } from './mcp-login';
import { REMOTE_RELAY_BIN, REMOTE_RELAY_DIR, REMOTE_RELAY_SHA } from './personal-relay';
import {
  isRelayMessageId,
  relayAgent,
  relayAutopilotRun,
  relayLoginEvent,
  relayProviderModels,
  relayStreamEvent,
  relayTerminal,
} from './relay-events';
import { sharedMcpLogin } from './shared-mcp-login';
import { sharedRelayCommand, sharedRelayFailure } from './shared-relay-start';
import {
  buildPersistentSshInvocation,
  execRemote,
  execRemoteWithStdin,
  getAugmentedEnv,
  shellQuote,
} from './ssh';

export const RELAY_VERSION = '2.10.0';

function requiresModelSupport(step: PlanStep): boolean {
  if (step.stepType === 'depend_on') return false;
  return hasModelSettings(step) || (step.stepType === 'skill' && !!step.evaluatorSettings);
}

function needsAutopilotModelSupport(steps: PlanStep[], recovery?: RecoveryPlan): boolean {
  return (
    steps.some(requiresModelSupport) ||
    Boolean(recovery?.settings && hasModelSettings(recovery.settings))
  );
}

export function selectedProjectAccounts(
  project: Pick<ProjectConfig, 'claudeAccountId' | 'codexAccountId' | 'antigravityAccountId'>
): Partial<Record<ProviderKind, string>> {
  const accounts: Partial<Record<ProviderKind, string>> = {};
  const claude = project.claudeAccountId?.trim();
  const codex = project.codexAccountId?.trim();
  const antigravity = project.antigravityAccountId?.trim();
  if (claude) accounts.claude = claude;
  if (codex) accounts.codex = codex;
  if (antigravity) accounts.antigravity = antigravity;
  return accounts;
}

export function isBenriAgentId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith('benri-agent-');
}

export function isBenriTerminalHandle(handle: string | null | undefined): boolean {
  return typeof handle === 'string' && handle.startsWith('benri-term-');
}

interface RelayAccountUsage
  extends Pick<AccountUsage, 'accountId' | 'plan' | 'updatedAt' | 'error'> {
  windows: Array<Omit<UsageWindow, 'resetsAt'> & { resetsAt: number | string | null }>;
}

export function getRelayServerKey(
  project: Pick<
    ProjectConfig,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
    | 'sharedRelay'
    | 'repositoryPath'
  >
): string {
  return JSON.stringify([
    project.connectionType,
    project.serverAddress.trim().toLowerCase(),
    (project.sshUser ?? '').trim(),
    project.sshPort ?? 22,
    (project.sshIdentityFile ?? '').trim(),
    Boolean(project.useTailscaleSsh),
    project.sharedRelay ? [project.repositoryPath, project.sharedRelay.host] : null,
  ]);
}

export function getRelayAccountsCacheKey(
  project: Pick<
    ProjectConfig,
    | 'connectionType'
    | 'serverAddress'
    | 'sshUser'
    | 'sshPort'
    | 'sshIdentityFile'
    | 'useTailscaleSsh'
    | 'sharedRelay'
    | 'repositoryPath'
  >,
  ownerUserId: string
): string {
  return `${getRelayServerKey(project)}\0${ownerUserId.trim()}`;
}

export interface RelayBinaryInfo {
  artifactName: string;
  binaryPath: string;
  buffer: Buffer;
  sha256: string;
  version: string;
}

export function mapRemotePlatformToArtifact(unameS: string, unameM: string): string | null {
  const os = unameS.trim().toLowerCase();
  const arch = unameM.trim().toLowerCase();

  if (os === 'linux') {
    if (arch === 'x86_64' || arch === 'amd64') return 'benri-relay-linux-x86_64';
    if (arch === 'aarch64' || arch === 'arm64') return 'benri-relay-linux-aarch64';
  }
  if (os === 'darwin') {
    if (arch === 'arm64' || arch === 'aarch64') return 'benri-relay-darwin-arm64';
    if (arch === 'x86_64' || arch === 'amd64') return 'benri-relay-darwin-x86_64';
  }
  return null;
}

export function loadRelayBinary(artifactName: string): RelayBinaryInfo {
  const candidates = [
    path.join(__dirname, '..', 'relay', 'bin', artifactName),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'relay', 'bin', artifactName)]
      : []),
    path.join(__dirname, '..', '..', '..', 'electron', 'relay', 'bin', artifactName),
    path.join(process.cwd(), 'electron', 'relay', 'bin', artifactName),
  ];

  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `Bundled Rust relay binary "${artifactName}" not found. Run \`bun run build:relay\` first.`
    );
  }

  const buffer = fs.readFileSync(found);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    artifactName,
    binaryPath: found,
    buffer,
    sha256,
    version: RELAY_VERSION,
  };
}

export interface HostContainersPayload {
  reason: string;
  host: HostMetrics | null;
  containerRuntime: ContainerRuntimeStatus;
  containers: ContainerInfo[];
}

export interface HostToolCall {
  callId: string;
  sessionId: string;
  ownerUserId: string;
  action: string;
  params: Record<string, unknown>;
}

export type HostToolResult = { ok: true; result: unknown } | { ok: false; error: string };

export interface ProjectRelayCallbacks {
  onStatus: (projectId: string, status: RelayStatus) => void;
  onHostContainers: (projectId: string, payload: HostContainersPayload) => void;
  onStreamEvent: (event: InspectorStreamEvent) => void;
  onAccountLoginEvent?: (event: AccountLoginEvent) => void;
  onHostToolCall?: (projectId: string, call: HostToolCall) => Promise<HostToolResult>;
  resolveOwnerUserId?: (projectId: string) => Promise<string | null>;
  getOwnerUserIdSync?: (projectId: string) => string | null;
  resolveOwnerUserName?: (projectId: string) => Promise<string | null>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function parseRemoteInfo(stdout: string) {
  let unameS = '';
  let unameM = '';
  let remoteSha: string | null = null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('UNAME_S=')) unameS = line.slice(8).trim();
    else if (line.startsWith('UNAME_M=')) unameM = line.slice(8).trim();
    else if (line.startsWith('SHA=')) remoteSha = line.slice(4).trim();
  }
  return { unameS, unameM, remoteSha };
}

const agentRequests = new Set([
  'benri_agent_start',
  'benri_agent_send',
  'benri_agent_steer',
  'benri_agent_retry',
  'autopilot_start',
  'autopilot_resume',
  'account_run_prompt',
]);

class ProjectRelayConnection {
  private supportsMcpLogin = false;
  private supportsChatImages = false;
  private supportsChatEffort = false;
  private supportsEffortDefaults = false;
  private supportsMcpTerminal = false;
  private detachedPrompts = false;
  private autopilotModels = false;
  private providerModels = false;
  private agentRuntime: 'bubblewrap' | 'darwin' | null = null;
  private binary: RelayBinaryInfo | null = null;
  private sharedArtifact: string | null = null;
  mcpLogin?: McpLogin;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private generation = 0;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stdoutBuffer = '';
  private status: RelayStatus;
  private diskPath: string | null | undefined;
  private readonly activeRemoteSubs = new Map<string, Record<string, unknown>>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();

  private project: ProjectConfig;
  private readonly callbacks: ProjectRelayCallbacks;

  constructor(project: ProjectConfig, callbacks: ProjectRelayCallbacks) {
    this.project = project;
    this.callbacks = callbacks;
    this.status = {
      state: 'connecting',
      version: RELAY_VERSION,
      bundledVersion: RELAY_VERSION,
      os: null,
      arch: null,
      agentSandbox: null,
      mcpLogin: false,
      mcpLoginTerminal: false,
      sha256Short: null,
      bundledSha256Short: null,
      updateAvailable: false,
      installAction: null,
      error: null,
      connectedAt: null,
    };
  }

  getStatus(): RelayStatus {
    return { ...this.status };
  }

  hasDetachedPrompts(): boolean {
    return this.status.state === 'connected' && this.detachedPrompts;
  }

  hasAutopilotModels(): boolean {
    return this.status.state === 'connected' && this.autopilotModels;
  }

  canListModels(provider: ProviderKind): boolean {
    return (
      this.status.state === 'connected' &&
      (this.providerModels || (provider === 'codex' && this.autopilotModels))
    );
  }

  getProject(): ProjectConfig {
    return this.project;
  }

  updateProject(next: ProjectConfig): boolean {
    if (next !== this.project) this.mcpLogin?.cancel('unavailable');
    const connChanged =
      getRelayServerKey(next) !== getRelayServerKey(this.project) ||
      JSON.stringify(next.sharedRelay) !== JSON.stringify(this.project.sharedRelay);
    this.project = next;

    if (connChanged) {
      this.activeRemoteSubs.clear();
      this.restart();
      return true;
    }

    this.configure();
    return false;
  }

  private configure(): void {
    if (this.status.state !== 'connected') return;
    const { project } = this;
    const diskPath = resolveProjectDiskPath(project);
    this.diskPath = diskPath;
    this.sendCommand({
      type: 'configure',
      pollIntervalSec: Math.max(5, project.pollIntervalSec || DEFAULT_POLL_INTERVAL_SEC),
      diskPath,
    });
  }

  private notifyDisconnectedStreams(): void {
    const notices = new Map<string, { kind: InspectorStreamEvent['kind']; error: string }>([
      ['subscribe_terminal', { kind: 'terminal', error: 'Terminal disconnected. Reconnecting…' }],
      ['subscribe_agent', { kind: 'agent', error: 'Relay disconnected. Reconnecting…' }],
      ['subscribe_autopilot', { kind: 'autopilot', error: 'Relay disconnected. Reconnecting…' }],
      ['subscribe_logs', { kind: 'container', error: 'Relay disconnected. Reconnecting…' }],
    ]);
    for (const [subId, sub] of this.activeRemoteSubs) {
      const notice = typeof sub.type === 'string' ? notices.get(sub.type) : undefined;
      if (notice) this.callbacks.onStreamEvent({ subId, ...notice });
    }
  }

  private setStatus(partial: Partial<RelayStatus>): void {
    const connected = this.status.state === 'connected';
    this.status = { ...this.status, ...partial };
    if (connected && this.status.state !== 'connected') {
      this.notifyDisconnectedStreams();
    }
    this.callbacks.onStatus(this.project.id, this.getStatus());
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  restart(): void {
    this.teardownProc();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    if (!this.stopped) {
      void this.connect();
    }
  }

  stop(): void {
    this.stopped = true;
    this.activeRemoteSubs.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownProc();
    this.setStatus({ state: 'disconnected', error: null });
  }

  private teardownProc(): void {
    this.supportsMcpLogin = false;
    this.supportsChatImages = false;
    this.supportsChatEffort = false;
    this.supportsEffortDefaults = false;
    this.agentRuntime = null;
    this.binary = null;
    this.sharedArtifact = null;
    this.mcpLogin?.cancel('unknown');
    this.generation++;
    const p = this.proc;
    this.proc = null;
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Relay connection closed'));
      this.pendingRpcs.delete(id);
    }
    if (!p) return;
    try {
      p.stdin.write('{"type":"shutdown"}\n');
      p.stdin.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (p.exitCode === null) {
        try {
          p.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, 300);
  }

  sendCommand(cmd: Record<string, unknown>): boolean {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) return false;
    try {
      const frame = `${JSON.stringify(cmd)}\n`;
      if (Buffer.byteLength(frame) > 8 * 1024 * 1024) return false;
      this.proc.stdin.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  subscribeRemote(subId: string, cmd: Record<string, unknown>): void {
    this.activeRemoteSubs.set(subId, cmd);
    this.sendCommand(cmd);
  }

  unsubscribeRemote(subId: string): void {
    if (this.activeRemoteSubs.delete(subId)) {
      this.sendCommand({ type: 'unsubscribe', subId });
    }
  }

  callRpc<T = unknown>(cmd: Record<string, unknown>, timeoutMs = 15000): Promise<T> {
    if (this.status.state !== 'connected') {
      return Promise.reject(
        new Error(`Server relay is ${this.status.state} (wait for Relay to connect first).`)
      );
    }
    if (
      cmd.reasoningEffort &&
      (cmd.type === 'benri_agent_start' || cmd.effortFromDefault) &&
      !this.supportsEffortDefaults
    ) {
      return Promise.reject(
        new Error('Update the project relay or choose Provider default in AI usage.')
      );
    }
    if (cmd.type === 'benri_agent_send' && cmd.reasoningEffort && !this.supportsChatEffort) {
      return Promise.reject(new Error('Update the project relay or use default reasoning effort.'));
    }
    if (cmd.type === 'benri_agent_send' && cmd.images && !this.supportsChatImages) {
      return Promise.reject(new Error('Update the project relay before sending images.'));
    }
    // An older shared daemon may still answer monitoring and stop requests.
    // Never submit work to it without the Linux launch policy.
    if (
      !this.agentRuntime &&
      typeof cmd.type === 'string' &&
      agentRequests.has(cmd.type) &&
      !(cmd.type === 'benri_agent_retry' && cmd.action === 'cancel')
    ) {
      return Promise.reject(
        new Error('Update the project relay for Bubblewrap support before starting agents.')
      );
    }
    const reqId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error(`Relay RPC timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRpcs.set(reqId, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });

      const sent = this.sendCommand({ ...cmd, reqId });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        reject(new Error('Failed to send command to server relay'));
      }
    });
  }

  private makeMcpLogin(
    target: McpLoginTarget,
    ownerUserId: string
  ): McpLogin | Exclude<McpLoginResult, { ok: true }> {
    const supported = target.mode === 'terminal' ? this.supportsMcpTerminal : this.supportsMcpLogin;
    if (supported) return new McpLogin(this, target, ownerUserId);
    if (!this.project.sharedRelay) {
      return {
        ok: false,
        code: 'relay-update',
        error: 'The project relay needs an update for MCP sign-in.',
      };
    }
    try {
      if (this.sharedArtifact && ownerUserId && this.status.sharedOwner === ownerUserId) {
        return sharedMcpLogin(
          this.project,
          loadRelayBinary(this.sharedArtifact),
          target,
          ownerUserId
        );
      }
    } catch {
      return {
        ok: false,
        code: 'unavailable',
        error: 'Could not load the bundled relay for MCP sign-in. Update or rebuild Benri.',
      };
    }
    return {
      ok: false,
      code: 'unavailable',
      error: 'Could not verify the shared relay for MCP sign-in.',
    };
  }

  async startMcpLogin(target: McpLoginTarget, ownerUserId: string): Promise<McpLoginResult> {
    if (this.mcpLogin) {
      return {
        ok: false,
        code: 'failed',
        error: 'Finish the other MCP sign-in for this project first.',
      };
    }
    const login = this.makeMcpLogin(target, ownerUserId);
    if (!(login instanceof McpLogin)) return login;
    this.mcpLogin = login;
    try {
      return await login.run();
    } finally {
      if (this.mcpLogin === login) this.mcpLogin = undefined;
    }
  }

  updateMcpRelay(): McpRelayUpdateResult {
    const { binary } = this;
    if (this.project.sharedRelay || this.status.state !== 'connected' || !binary) {
      return { ok: false, error: 'Connect to the personal project relay before updating.' };
    }
    let latestSha: string;
    try {
      latestSha = loadRelayBinary(binary.artifactName).sha256;
    } catch {
      return { ok: false, error: 'Could not read the bundled relay. Update or rebuild Benri.' };
    }
    const needsMcp = !this.supportsMcpLogin || !this.supportsMcpTerminal;
    if (latestSha === binary.sha256) {
      return needsMcp
        ? { ok: false, error: 'Update Benri or rebuild the bundled relay before trying again.' }
        : { ok: true, state: 'ready' };
    }
    this.restart();
    return { ok: true, state: 'reconnecting' };
  }

  private async ensureInstalled(generation: number): Promise<{
    ok: boolean;
    action: 'installed' | 'updated' | 'up-to-date' | null;
    binary: RelayBinaryInfo | null;
    error: string | null;
  }> {
    if (this.project.sharedRelay) {
      // Shared installation is explicit. Resume and attach in the same SSH session.
      return { ok: true, action: null, binary: null, error: null };
    }
    const checkScript = `
printf 'UNAME_S=%s\\n' "$(uname -s 2>/dev/null || echo unknown)"
printf 'UNAME_M=%s\\n' "$(uname -m 2>/dev/null || echo unknown)"
if [ -x "${REMOTE_RELAY_BIN}" ] && [ -f "${REMOTE_RELAY_SHA}" ]; then
  printf 'SHA=%s\\n' "$(cat "${REMOTE_RELAY_SHA}" 2>/dev/null | tr -d '[:space:]')"
else
  printf 'MISSING\\n'
fi
`.trim();

    const checkRes = await execRemote(this.project, checkScript, 12000);
    if (generation !== this.generation || !checkRes.ok) {
      return {
        ok: false,
        action: null,
        binary: null,
        error: checkRes.error ?? 'SSH connection failed',
      };
    }

    const { unameS, unameM, remoteSha } = parseRemoteInfo(checkRes.stdout);

    const artifactName = mapRemotePlatformToArtifact(unameS, unameM);
    if (!artifactName) {
      return {
        ok: false,
        action: null,
        binary: null,
        error: `Unsupported remote platform for benri-relay: ${unameS} ${unameM}`,
      };
    }

    let binary: RelayBinaryInfo;
    try {
      binary = loadRelayBinary(artifactName);
    } catch (err) {
      return {
        ok: false,
        action: null,
        binary: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    this.setStatus({
      version: binary.version,
      sha256Short: binary.sha256.slice(0, 8),
    });

    if (remoteSha === binary.sha256) {
      return { ok: true, action: 'up-to-date', binary, error: null };
    }

    const action: 'installed' | 'updated' = remoteSha ? 'updated' : 'installed';
    this.setStatus({
      state: action === 'installed' ? 'installing' : 'updating',
      installAction: action,
      error: null,
    });

    // Multiple projects on one host can update their relay at the same time.
    const uploadPath = `${REMOTE_RELAY_BIN}.tmp.${crypto.randomUUID()}`;
    const installScript = `
mkdir -p "${REMOTE_RELAY_DIR}" && \
cat > "${uploadPath}" && \
chmod 700 "${uploadPath}" && \
mv -f "${uploadPath}" "${REMOTE_RELAY_BIN}" && \
printf '%s\\n' ${shellQuote(binary.sha256)} > "${REMOTE_RELAY_SHA}"
`.trim();

    const uploadRes = await execRemoteWithStdin(this.project, installScript, binary.buffer, 30000);
    if (!uploadRes.ok) {
      return {
        ok: false,
        action: null,
        binary: null,
        error: `Failed to ${action === 'installed' ? 'install' : 'update'} ${artifactName}: ${uploadRes.error ?? 'unknown error'}`,
      };
    }

    return { ok: true, action, binary, error: null };
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    try {
      await this.openConnection(generation);
    } catch {
      if (this.stopped || generation !== this.generation) return;
      this.setStatus({
        state: 'error',
        sharedFailure: this.project.sharedRelay ? 'ssh' : undefined,
        error: 'Could not open the server relay. Check the project connection.',
      });
      this.scheduleReconnect();
    }
  }

  private async openConnection(generation: number) {
    this.detachedPrompts = false;
    this.autopilotModels = false;
    this.providerModels = false;
    const retrying = this.reconnectAttempt > 0 && !!this.project.sharedRelay;
    this.setStatus({
      sharedOwner: undefined,
      sharedFailure: retrying ? this.status.sharedFailure : undefined,
      connectedAt: null,
      sha256Short: null,
      bundledSha256Short: null,
      updateAvailable: false,
      installAction: null,
      state: retrying ? 'reconnecting' : 'connecting',
      version: this.project.sharedRelay ? null : RELAY_VERSION,
      bundledVersion: RELAY_VERSION,
      os: null,
      arch: null,
      agentSandbox: null,
      mcpLogin: false,
      mcpLoginTerminal: false,
      error: retrying ? this.status.error : null,
    });

    const installed = await this.ensureInstalled(generation);
    if (this.stopped || generation !== this.generation) return;

    if (!installed.ok) {
      this.setStatus({
        state: 'error',
        error: installed.error ?? 'Failed to initialize server relay',
      });
      this.scheduleReconnect();
      return;
    }

    const { bin, args } = await buildPersistentSshInvocation(
      { ...this.project, sharedRelay: undefined },
      this.project.sharedRelay ? sharedRelayCommand(this.project) : `exec "${REMOTE_RELAY_BIN}"`
    );
    if (this.stopped || generation !== this.generation) return;

    const proc = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: getAugmentedEnv(),
    });
    this.proc = proc;
    this.binary = installed.binary;
    this.stdoutBuffer = '';

    let stderrTail = '';

    // Shared connections also perform the 12s listener check before the 20s handshake.
    const helloTimer = setTimeout(
      () => {
        if (this.proc === proc && this.status.state !== 'connected') proc.kill();
      },
      this.project.sharedRelay ? 32000 : 20000
    );
    proc.stdin.on('error', () => {
      if (this.proc === proc) proc.kill();
    });
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.proc !== proc) return;
      this.stdoutBuffer += chunk;
      if (this.stdoutBuffer.length > 16 * 1024 * 1024) {
        proc.kill();
        return;
      }
      let nl = this.stdoutBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (line) {
          this.handleRelayLine(line, installed.action);
        }
        nl = this.stdoutBuffer.indexOf('\n');
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1000);
    });

    proc.on('error', (err) => {
      clearTimeout(helloTimer);
      if (this.proc !== proc) return;
      this.proc = null;
      this.teardownProc();
      if (!this.stopped) {
        this.setStatus({
          state: 'error',
          ...(this.project.sharedRelay
            ? { sharedFailure: 'ssh', error: 'Could not start SSH. Check the server connection.' }
            : { error: err.message }),
        });
        this.scheduleReconnect();
      }
    });

    proc.on('close', (code) => {
      clearTimeout(helloTimer);
      if (this.proc !== proc) return;
      this.proc = null;
      this.teardownProc();
      if (this.stopped) return;
      if (this.project.sharedRelay) {
        const failure = sharedRelayFailure(this.project, code, stderrTail);
        this.setStatus({
          ...failure,
          state: code === 77 ? 'error' : 'reconnecting',
          sharedOwner: undefined,
          connectedAt: null,
          version: null,
        });
        if (code === 77) return;
      } else {
        const error = stderrTail.trim() || `Relay SSH stream closed (exit ${code ?? 'unknown'})`;
        this.setStatus({ state: 'reconnecting', error });
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(15000, 2000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.connect();
      }
    }, delayMs);
  }

  private onContainers(msg: Record<string, unknown>) {
    const host = (msg.host as HostMetrics | null) ?? null;
    // Ignore a probe that started before a change of project folder.
    if (host && host.diskPath !== this.diskPath) return;
    this.callbacks.onHostContainers(this.project.id, {
      reason: typeof msg.reason === 'string' ? msg.reason : 'poll',
      host,
      containerRuntime: (msg.containerRuntime as ContainerRuntimeStatus) ?? {
        available: false,
        runtime: null,
        error: null,
      },
      containers: Array.isArray(msg.containers) ? (msg.containers as ContainerInfo[]) : [],
    });
  }

  private onRpcResult(msg: Record<string, unknown>) {
    const reqId = String(msg.reqId ?? '');
    const pending = this.pendingRpcs.get(reqId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(reqId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(String(msg.error ?? 'Relay RPC failed')));
      }
    }
  }

  private resolveAgentRuntime(os: string | null, sandbox: unknown): 'bubblewrap' | 'darwin' | null {
    if (os === 'Linux' && sandbox === 'bubblewrap') return 'bubblewrap';
    if (os === 'Darwin' && !this.project.sharedRelay) return 'darwin';
    return null;
  }

  private resolveBinaryHashes(
    os: string | null,
    arch: string | null,
    reported: unknown
  ): { runningSha: string | null; bundledSha: string | null } {
    const reportedSha =
      typeof reported === 'string' && /^[0-9a-f]{64}$/.test(reported) ? reported : null;
    const runningSha = reportedSha ?? this.binary?.sha256 ?? null;
    const artifact = os && arch ? mapRemotePlatformToArtifact(os, arch) : null;
    let bundledSha: string | null = null;
    if (artifact) {
      try {
        bundledSha = loadRelayBinary(artifact).sha256;
      } catch {
        bundledSha = null;
      }
    }
    return { runningSha, bundledSha };
  }

  private hasRelayUpdate(params: {
    os: string | null;
    version: string | null;
    jobs: boolean;
    runningSha: string | null;
    bundledSha: string | null;
  }): boolean {
    const versionMismatch = Boolean(params.version && params.version !== RELAY_VERSION);
    const hashMismatch = Boolean(
      params.bundledSha && (!params.runningSha || params.runningSha !== params.bundledSha)
    );
    const missingSandbox = params.os === 'Linux' && this.agentRuntime !== 'bubblewrap';
    return (
      versionMismatch || hashMismatch || missingSandbox || !this.supportsMcpLogin || !params.jobs
    );
  }

  private onHello(msg: Record<string, unknown>, installAction: RelayStatus['installAction']) {
    const os = typeof msg.os === 'string' ? msg.os : null;
    const arch = typeof msg.arch === 'string' ? msg.arch : null;
    this.agentRuntime = this.resolveAgentRuntime(os, msg.agentSandbox);
    this.supportsMcpLogin = msg.mcpLogin === true;
    this.supportsChatImages = msg.chatImages === true;
    this.supportsChatEffort = msg.chatEffort === true;
    this.supportsEffortDefaults = msg.chatEffortDefaults === true;
    this.supportsMcpTerminal = msg.mcpLoginTerminal === true;
    this.detachedPrompts = msg.detachedPrompts === true;
    this.autopilotModels = msg.autopilotModels === true;
    this.providerModels = msg.providerModels === true;
    const sharedOwner =
      this.project.sharedRelay &&
      typeof msg.sharedOwner === 'string' &&
      /^ssh-\d+$/.test(msg.sharedOwner)
        ? msg.sharedOwner
        : undefined;
    if (this.project.sharedRelay && !sharedOwner) {
      this.teardownProc();
      this.setStatus({
        state: 'error',
        sharedFailure: 'relay',
        error: 'The server does not support authenticated shared sessions.',
      });
      return;
    }
    if (sharedOwner && os && arch) {
      this.sharedArtifact = mapRemotePlatformToArtifact(os, arch);
    }
    const version = typeof msg.version === 'string' ? msg.version : this.status.version;
    const jobs = Array.isArray(msg.cliFeatures) && msg.cliFeatures.includes('jobs');
    const { runningSha, bundledSha } = this.resolveBinaryHashes(os, arch, msg.binarySha256);
    const updateAvailable = this.hasRelayUpdate({ os, version, jobs, runningSha, bundledSha });
    this.reconnectAttempt = 0;
    this.setStatus({
      state: 'connected',
      sharedOwner,
      sharedFailure: undefined,
      jobs,
      githubApp: Boolean(sharedOwner && msg.githubApp === true),
      projectChat: msg.projectChat === true,
      version,
      bundledVersion: RELAY_VERSION,
      os,
      arch,
      agentSandbox: this.agentRuntime,
      mcpLogin: this.supportsMcpLogin,
      mcpLoginTerminal: this.supportsMcpTerminal,
      sha256Short: runningSha ? runningSha.slice(0, 8) : this.status.sha256Short,
      bundledSha256Short: bundledSha ? bundledSha.slice(0, 8) : null,
      updateAvailable,
      installAction,
      error: null,
      connectedAt: new Date().toISOString(),
    });
    this.configure();
    // Re-attach any active remote inspector subscriptions after reconnect
    for (const cmd of this.activeRemoteSubs.values()) {
      this.sendCommand(cmd);
    }
  }

  private handleRelayLine(
    line: string,
    installAction: 'installed' | 'updated' | 'up-to-date' | null
  ): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = msg.type;
    if (type === 'hello') {
      this.onHello(msg, installAction);
      return;
    }

    if (type === 'host_containers') {
      this.onContainers(msg);
      return;
    }
    if (type === 'rpc_result') {
      this.onRpcResult(msg);
      return;
    }
    if (type === 'mcp_login_url' || type === 'mcp_login_output') {
      this.mcpLogin?.receive(msg);
      return;
    }
    if (type === 'account_login_event') {
      this.callbacks.onAccountLoginEvent?.(relayLoginEvent(msg, this.project.id));
      return;
    }
    if (type === 'host_tool_call') {
      this.onHostToolCall(msg);
      return;
    }
    const event = relayStreamEvent(msg);
    if (event) this.callbacks.onStreamEvent(event);
  }

  private onHostToolCall(msg: Record<string, unknown>): void {
    const callId = typeof msg.callId === 'string' ? msg.callId : '';
    if (!callId) return;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const ownerUserId = typeof msg.ownerUserId === 'string' ? msg.ownerUserId : '';
    const action = typeof msg.action === 'string' ? msg.action : '';
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const handler = this.callbacks.onHostToolCall;
    if (!handler) {
      this.sendCommand({
        type: 'host_tool_result',
        callId,
        ok: false,
        error: 'Workspace tools are not enabled.',
      });
      return;
    }
    const generation = this.generation;
    void handler(this.project.id, { callId, sessionId, ownerUserId, action, params })
      .catch(
        (err: unknown): HostToolResult => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      )
      .then((res) => {
        if (this.stopped || this.generation !== generation) return;
        this.sendCommand(
          res.ok
            ? { type: 'host_tool_result', callId, ok: true, result: res.result }
            : { type: 'host_tool_result', callId, ok: false, error: res.error }
        );
      });
  }
}

export function parseTerminalReceipt(handle: string, raw: string): TerminalInputResult {
  try {
    const response = JSON.parse(raw);
    const send = response?.result?.send;
    if (response?.ok === true && send?.accepted === true && send.handle === handle) {
      return { ok: true };
    }
  } catch {
    // A missing or malformed receipt must never cause input to be replayed.
  }
  return { ok: false, error: 'Input unconfirmed. Check the terminal before sending it again.' };
}

function isValidTerminalInput(input: TerminalInput): boolean {
  if (input?.kind === 'interrupt') return true;
  if (input?.kind === 'resize') {
    return (
      typeof input.cols === 'number' &&
      typeof input.rows === 'number' &&
      Number.isInteger(input.cols) &&
      Number.isInteger(input.rows) &&
      input.cols >= 20 &&
      input.cols <= 400 &&
      input.rows >= 5 &&
      input.rows <= 200
    );
  }
  if (typeof input?.text !== 'string' || input.text.includes('\0')) return false;
  if (input.kind === 'line') return !/[\r\n]/.test(input.text);
  return input.kind === 'keys' && input.text.length > 0;
}

function parseProviderKind(value: unknown): ProviderKind | null {
  return PROVIDER_KINDS.find((kind) => kind === value) ?? null;
}

function promptResult(
  reply: unknown,
  expected?: { ownerUserId: string; accountId: string },
  rulePromptId?: string
) {
  if (
    !reply ||
    typeof reply !== 'object' ||
    !('output' in reply) ||
    typeof reply.output !== 'string'
  )
    throw new Error('Missing agent response.');
  if (
    expected &&
    (!('ownerUserId' in reply) ||
      reply.ownerUserId !== expected.ownerUserId ||
      !('accountId' in reply) ||
      reply.accountId !== expected.accountId)
  )
    throw new Error('Agent account changed.');
  if (rulePromptId && (!('rulePromptId' in reply) || reply.rulePromptId !== rulePromptId))
    throw new Error('The relay did not confirm this rule request.');
  const provider =
    'provider' in reply ? PROVIDER_KINDS.find((kind) => kind === reply.provider) : null;
  return {
    ok: true,
    output: reply.output,
    provider: provider ?? null,
    durationMs:
      'durationMs' in reply && typeof reply.durationMs === 'number' ? reply.durationMs : 0,
    error: null,
  };
}

function parseRelaySyncedAuth(raw: unknown): RelaySyncedAuth | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.mcpUrl !== 'string' ||
    typeof rec.clientId !== 'string' ||
    typeof rec.accessToken !== 'string' ||
    !rec.accessToken.trim() ||
    typeof rec.updatedAt !== 'number' ||
    !Number.isFinite(rec.updatedAt)
  ) {
    return null;
  }
  const expiresAtSecs =
    typeof rec.expiresAtSecs === 'number' && Number.isFinite(rec.expiresAtSecs)
      ? rec.expiresAtSecs
      : null;
  const refreshToken =
    typeof rec.refreshToken === 'string' && rec.refreshToken.trim() ? rec.refreshToken : null;
  return {
    mcpUrl: rec.mcpUrl,
    clientId: rec.clientId,
    accessToken: rec.accessToken,
    refreshToken,
    expiresAtSecs,
    updatedAt: rec.updatedAt,
  };
}

function parseAutopilotEnvSnapshot(
  raw: { canEdit?: unknown; entries?: unknown } | undefined
): AutopilotEnvSnapshot {
  const entries: AutopilotEnvEntry[] = [];
  if (Array.isArray(raw?.entries)) {
    for (const item of raw.entries) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name !== 'string' || typeof rec.secret !== 'boolean') continue;
      entries.push({
        name: rec.name,
        secret: rec.secret,
        hasValue: rec.hasValue === true,
        ...(!rec.secret && typeof rec.value === 'string' ? { value: rec.value } : {}),
      });
    }
  }
  return {
    ok: true,
    canEdit: raw?.canEdit === true,
    entries,
    error: null,
  };
}

export class RelayManager {
  private readonly relays = new Map<string, ProjectRelayConnection>();
  private readonly remoteSubOwner = new Map<string, string>();
  private readonly terminalSubs = new Map<
    string,
    { project: ProjectConfig; handle: string; busy: boolean }
  >();
  private readonly accountsCache = new Map<string, RelayAccountsListResult>();
  private readonly accountsInflight = new Map<string, Promise<RelayAccountsListResult>>();
  private readonly accountsGen = new Map<string, number>();
  private readonly usageInflight = new Map<string, Promise<UsageSnapshot>>();
  private readonly relayCallbacks: ProjectRelayCallbacks;

  private readonly callbacks: ProjectRelayCallbacks;

  constructor(callbacks: ProjectRelayCallbacks) {
    this.callbacks = {
      ...callbacks,
      resolveOwnerUserId: async (id) =>
        this.relays.get(id)?.getProject().sharedRelay
          ? this.sharedOwner(id)
          : ((await callbacks.resolveOwnerUserId?.(id)) ?? null),
      getOwnerUserIdSync: (id) =>
        this.relays.get(id)?.getProject().sharedRelay
          ? this.sharedOwner(id)
          : (callbacks.getOwnerUserIdSync?.(id) ?? null),
    };
    this.relayCallbacks = {
      onStatus: (projectId, status) => {
        this.callbacks.onStatus(projectId, status);
        if (status.state === 'connected') {
          this.warmAccountsCache(projectId);
        }
      },
      onHostContainers: (projectId, payload) => {
        this.callbacks.onHostContainers(projectId, payload);
      },
      onStreamEvent: (event) => {
        this.callbacks.onStreamEvent(event);
      },
      onAccountLoginEvent: (event) => {
        if (event.event === 'completed' && event.account) {
          this.upsertCachedAccount(event.projectId, event.account);
        }
        this.callbacks.onAccountLoginEvent?.(event);
      },
      onHostToolCall: (projectId, call) =>
        this.callbacks.onHostToolCall
          ? this.callbacks.onHostToolCall(projectId, call)
          : Promise.resolve({ ok: false, error: 'Workspace tools are not enabled.' }),
    };
  }

  private async resolveOwnerUserName(projectId: string): Promise<string | undefined> {
    const raw = await this.callbacks.resolveOwnerUserName?.(projectId).catch(() => null);
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || /[\p{Cc}]/u.test(trimmed)) return undefined;
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (!collapsed || collapsed.length > 120) return undefined;
    return collapsed;
  }

  sharedOwner(projectId: string) {
    const status = this.relays.get(projectId)?.getStatus();
    return status?.state === 'connected' ? (status.sharedOwner ?? null) : null;
  }

  relayOs(projectId: string): 'linux' | 'darwin' | null {
    const status = this.relays.get(projectId)?.getStatus();
    if (status?.state !== 'connected') return null;
    return status.os === 'linux' || status.os === 'darwin' ? status.os : null;
  }

  async syncGomindAuth(
    projectId: string,
    creds: RelayGomindCredentials,
    options?: { force?: boolean }
  ): Promise<{ synced: boolean; relayAuth: RelaySyncedAuth | null }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') return { synced: false, relayAuth: null };
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? '';
    if (!ownerUserId.trim()) return { synced: false, relayAuth: null };
    try {
      const res = await relay.callRpc<{ synced?: boolean; relayAuth?: unknown }>(
        {
          type: 'gomind_auth_sync',
          ownerUserId,
          mcpUrl: creds.mcpUrl,
          resource: creds.resource,
          tokenEndpoint: creds.tokenEndpoint,
          clientId: creds.clientId,
          clientSecret: creds.clientSecret ?? undefined,
          accessToken: creds.accessToken,
          refreshToken: creds.refreshToken ?? undefined,
          expiresAtSecs: creds.expiresAtSecs ?? undefined,
          updatedAt: creds.updatedAt,
          force: options?.force === true,
        },
        10_000
      );
      return {
        synced: res?.synced === true,
        relayAuth: parseRelaySyncedAuth(res?.relayAuth),
      };
    } catch {
      return { synced: false, relayAuth: null };
    }
  }

  async getRelayGomindAuth(
    projectId: string,
    mcpUrl: string,
    clientId: string
  ): Promise<RelaySyncedAuth | null> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') return null;
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? '';
    if (!ownerUserId.trim()) return null;
    try {
      const res = await relay.callRpc<{ found?: boolean; relayAuth?: unknown }>(
        {
          type: 'gomind_auth_get',
          ownerUserId,
          mcpUrl,
          clientId,
        },
        5_000
      );
      return res?.found === true ? parseRelaySyncedAuth(res.relayAuth) : null;
    } catch {
      return null;
    }
  }

  async clearGomindAuth(
    projectId: string,
    mcpUrl?: string,
    explicitOwnerUserId?: string | null
  ): Promise<boolean> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') return false;
    const ownerUserId =
      (relay.getProject().sharedRelay ? this.sharedOwner(projectId) : explicitOwnerUserId) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      '';
    if (!ownerUserId.trim()) return false;
    try {
      const res = await relay.callRpc<{ cleared?: boolean }>(
        {
          type: 'gomind_auth_clear',
          ownerUserId,
          mcpUrl: mcpUrl?.trim() || undefined,
        },
        10_000
      );
      return res?.cleared === true;
    } catch {
      return false;
    }
  }

  restartShared(projectId: string) {
    const relay = this.relays.get(projectId);
    if (relay?.getProject().sharedRelay) relay.restart();
  }

  async github(
    project: ProjectConfig,
    request: Record<string, unknown>,
    timeout: number
  ): Promise<unknown> {
    const relay = this.relays.get(project.id);
    const owner = this.sharedOwner(project.id);
    if (!project.sharedRelay || relay?.getProject() !== project || !owner) return null;
    if (!relay.getStatus().githubApp) return { ok: false, code: 'update' };
    const result = await relay.callRpc({ ...request, type: 'shared_github' }, timeout);
    if (relay.getProject() !== project || this.sharedOwner(project.id) !== owner) return null;
    return result;
  }

  async stagedDiff(project: ProjectConfig, workspace: string) {
    const relay = this.relays.get(project.id);
    if (!project.sharedRelay || relay?.getProject() !== project || !this.sharedOwner(project.id))
      return null;
    const result = await relay
      .callRpc({ type: 'shared_staged', workspace }, 8000)
      .catch(() => null);
    if (relay.getProject() !== project || !this.sharedOwner(project.id)) return null;
    return typeof result === 'string' && result.length <= 1048576 ? result : null;
  }

  async activity(project: ProjectConfig, workspace: string | null) {
    const relay = this.relays.get(project.id);
    if (!project.sharedRelay || relay?.getProject() !== project || !this.sharedOwner(project.id))
      return null;
    const result = await relay
      .callRpc({ type: 'shared_snapshot', workspace }, 8000)
      .catch(() => null);
    if (relay.getProject() !== project || !this.sharedOwner(project.id)) return null;
    return sharedActivity(result);
  }

  async sharedEvent(project: ProjectConfig, workspace: string, action: SharedEvent['action']) {
    const relay = this.relays.get(project.id);
    if (!project.sharedRelay || relay?.getProject() !== project || !this.sharedOwner(project.id))
      return false;
    const recorded = await relay
      .callRpc({ type: 'shared_event', workspace, action }, 8000)
      .catch(() => null);
    return recorded === true && relay.getProject() === project && !!this.sharedOwner(project.id);
  }

  private bumpAccountsGen(key: string): number {
    const next = (this.accountsGen.get(key) ?? 0) + 1;
    this.accountsGen.set(key, next);
    this.accountsInflight.delete(key);
    return next;
  }

  private warmAccountsCache(projectId: string): void {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') return;
    void (async () => {
      const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? null;
      if (!ownerUserId) return;
      const latestRelay = this.relays.get(projectId);
      if (latestRelay?.getStatus().state !== 'connected') return;
      const key = getRelayAccountsCacheKey(latestRelay.getProject(), ownerUserId);
      if (this.accountsCache.has(key) || this.accountsInflight.has(key)) return;
      void this.listAccounts(projectId, true);
    })();
  }

  onProjectOwnerChanged(projectId: string): void {
    const login = this.relays.get(projectId)?.mcpLogin;
    if (login && !login.target.current()) login.cancel('unavailable');
    this.warmAccountsCache(projectId);
  }

  private upsertCachedAccount(projectId: string, account: RelayAccountInfo): void {
    const relay = this.relays.get(projectId);
    if (!relay) return;
    const ownerUserId =
      account.ownerUserId?.trim() || this.callbacks.getOwnerUserIdSync?.(projectId)?.trim() || '';
    if (!ownerUserId) return;
    const key = getRelayAccountsCacheKey(relay.getProject(), ownerUserId);
    this.bumpAccountsGen(key);
    const existing = this.accountsCache.get(key);
    if (!existing) return;
    const nextAccounts = existing.accounts.some((a) => a.id === account.id)
      ? existing.accounts.map((a) => (a.id === account.id ? account : a))
      : [...existing.accounts, account];
    this.accountsCache.set(key, { ...existing, accounts: nextAccounts });
  }

  syncProjects(projects: ProjectConfig[]): void {
    const activeIds = new Set(projects.map((p) => p.id));
    const activeServerKeys = new Set(projects.map((p) => getRelayServerKey(p)));

    for (const [id, relay] of this.relays.entries()) {
      if (!activeIds.has(id)) {
        relay.stop();
        this.relays.delete(id);
      }
    }

    for (const key of this.accountsCache.keys()) {
      const serverKey = key.split('\0', 1)[0];
      if (!activeServerKeys.has(serverKey)) {
        this.accountsCache.delete(key);
        this.accountsInflight.delete(key);
        this.accountsGen.delete(key);
      }
    }

    for (const project of projects) {
      const existing = this.relays.get(project.id);
      if (existing) {
        existing.updateProject(project);
      } else {
        const relay = new ProjectRelayConnection(project, this.relayCallbacks);
        this.relays.set(project.id, relay);
        relay.start();
      }
    }
  }

  async getProjectUsage(projectId: string, includeUnselected: boolean): Promise<UsageSnapshot> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { accounts: [], error: 'Waiting for the project relay to connect.' };
    }
    const project = relay.getProject();
    const roster = await this.listAccounts(projectId);
    const ownerUserId = roster.ownerUserId;
    if (!roster.ok || !ownerUserId) {
      return { accounts: [], error: roster.error ?? 'Could not list AI provider accounts.' };
    }
    if (relay !== this.relays.get(projectId) || relay.getProject() !== project) {
      return { accounts: [], error: 'Project settings changed. Reload usage.' };
    }

    const accounts: AccountUsage[] = roster.accounts.map((account) => ({
      accountId: account.id,
      accountLabel: account.label,
      provider: account.provider,
      authMode: account.authMode,
      loggedIn: account.loggedIn,
      plan: account.plan,
      selected: project[`${account.provider}AccountId`] === account.id,
      windows: [],
      updatedAt: null,
      error: account.loggedIn ? null : 'Sign in again in AI providers.',
    }));
    accounts.sort(
      (left, right) =>
        PROVIDER_KINDS.indexOf(left.provider) - PROVIDER_KINDS.indexOf(right.provider) ||
        Number(right.selected) - Number(left.selected)
    );
    const accountIds = accounts
      .filter((account) => !account.error && (account.selected || includeUnselected))
      .map((account) => account.accountId);
    if (!accountIds.length) return { accounts, error: null };

    const key = JSON.stringify([projectId, project.updatedAt, ownerUserId, accountIds]);
    const inflight = this.usageInflight.get(key);
    if (inflight) return inflight;

    const request = relay
      .callRpc<{ accounts: RelayAccountUsage[] }>(
        {
          type: 'account_usage',
          ownerUserId,
          accountIds,
        },
        24_000
      )
      .then((result): UsageSnapshot => {
        const usageById = new Map(result.accounts.map((usage) => [usage.accountId, usage]));
        return {
          accounts: accounts.map((account) => {
            const usage = usageById.get(account.accountId);
            if (!usage) return account;
            return {
              ...account,
              plan: usage.plan ?? account.plan,
              error: usage.error,
              updatedAt: usage.updatedAt,
              windows: usage.windows.map((window) => {
                const reset =
                  typeof window.resetsAt === 'string'
                    ? Date.parse(window.resetsAt)
                    : window.resetsAt;
                return {
                  ...window,
                  resetsAt: reset !== null && Number.isFinite(reset) ? reset : null,
                };
              }),
            };
          }),
          error: null,
        };
      })
      .catch(
        (): UsageSnapshot => ({
          accounts,
          error: 'Could not read project account usage from the relay.',
        })
      )
      .finally(() => {
        this.usageInflight.delete(key);
      });
    this.usageInflight.set(key, request);
    return request;
  }

  async listAccounts(projectId: string, force = false): Promise<RelayAccountsListResult> {
    const emptyProviders = {
      claude: { installed: false, binary: null, version: null },
      codex: { installed: false, binary: null, version: null },
      antigravity: { installed: false, binary: null, version: null },
    };
    const relay = this.relays.get(projectId);
    if (!relay) {
      return {
        ok: false,
        providers: emptyProviders,
        accounts: [],
        ownerUserId: null,
        error: 'Save the project first so its server relay can connect.',
      };
    }

    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? null;
    if (!ownerUserId) {
      return {
        ok: false,
        requiresAuth: !relay.getProject().sharedRelay,
        ownerUserId: null,
        providers: emptyProviders,
        accounts: [],
        error: relay.getProject().sharedRelay
          ? 'Connect to the shared relay to manage your accounts.'
          : 'Sign in with Gomind on this project to manage your private AI accounts on this server.',
      };
    }

    const key = getRelayAccountsCacheKey(relay.getProject(), ownerUserId);
    if (!force) {
      const cached = this.accountsCache.get(key);
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    const inflight = this.accountsInflight.get(key);
    if (inflight) {
      return inflight;
    }

    const gen = this.accountsGen.get(key) ?? 0;
    const reqPromise: Promise<RelayAccountsListResult> = relay
      .callRpc<{
        ownerUserId?: string;
        providers: RelayAccountsListResult['providers'];
        accounts: RelayAccountInfo[];
      }>({ type: 'accounts_list', ownerUserId }, 18000)
      .then((res): RelayAccountsListResult => {
        const result: RelayAccountsListResult = {
          ok: true,
          ownerUserId: res.ownerUserId ?? ownerUserId,
          providers: res.providers ?? emptyProviders,
          accounts: Array.isArray(res.accounts) ? res.accounts : [],
          error: null,
          cached: false,
        };
        if ((this.accountsGen.get(key) ?? 0) === gen) {
          this.accountsCache.set(key, result);
        }
        return result;
      })
      .catch(
        (err): RelayAccountsListResult => ({
          ok: false,
          ownerUserId,
          providers: emptyProviders,
          accounts: [],
          error: err instanceof Error ? err.message : String(err),
          cached: false,
        })
      )
      .finally(() => {
        if (this.accountsInflight.get(key) === reqPromise) {
          this.accountsInflight.delete(key);
        }
      });

    this.accountsInflight.set(key, reqPromise);
    return reqPromise;
  }

  async deleteAccount(
    projectId: string,
    accountId: string
  ): Promise<{ ok: boolean; error: string | null }> {
    const relay = this.relays.get(projectId);
    if (!relay) {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? null;
    if (!ownerUserId) {
      return { ok: false, error: 'Sign in with Gomind on this project first.' };
    }
    try {
      await relay.callRpc({ type: 'account_delete', ownerUserId, accountId }, 15000);
      const key = getRelayAccountsCacheKey(relay.getProject(), ownerUserId);
      this.bumpAccountsGen(key);
      const cached = this.accountsCache.get(key);
      if (cached) {
        this.accountsCache.set(key, {
          ...cached,
          accounts: cached.accounts.filter((a) => a.id !== accountId),
        });
      }
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private failPrompt(error: string) {
    return {
      ok: false,
      output: '',
      provider: null as ProviderKind | null,
      durationMs: 0,
      error,
    };
  }

  private async resolvePromptRelay(
    projectId: string,
    current?: (owner: string) => boolean
  ): Promise<{ relay: ProjectRelayConnection; ownerUserId: string } | { error: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return {
        error: `Server relay is ${relay?.getStatus().state ?? 'not connected'}. Wait for Relay to connect first.`,
      };
    }
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? null;
    if (!ownerUserId) {
      return {
        error: 'Sign in with Gomind on this project first to run prompts with your relay account.',
      };
    }
    if (current && (this.relays.get(projectId) !== relay || !current(ownerUserId))) {
      return { error: 'The selection changed.' };
    }
    return { relay, ownerUserId };
  }

  async runAccountPrompt(params: {
    projectId: string;
    accountId: string;
    cwd?: string;
    prompt: string;
    timeoutSec?: number;
    /** Recheck the bound workspace and account after asynchronous owner resolution. */
    current?: (owner: string) => boolean;
    /** Only Code Rules turns opt into public documentation lookup and cancellation. */
    ruleSignal?: AbortSignal;
    /** Optional GoMind MCP credentials attached only to Task Chat turns. */
    gomindMcp?: { url: string; token: string } | null;
    gomindMcpUrl?: string;
  }): Promise<{
    ok: boolean;
    output: string;
    provider: ProviderKind | null;
    durationMs: number;
    error: string | null;
  }> {
    const target = await this.resolvePromptRelay(params.projectId, params.current);
    if ('error' in target) return this.failPrompt(target.error);
    const { relay, ownerUserId } = target;
    const timeoutSec = Math.max(15, Math.min(240, params.timeoutSec ?? 120));
    const rulePromptId = params.ruleSignal ? crypto.randomUUID() : undefined;
    const cancel = () =>
      relay.sendCommand({ type: 'account_stop_rule_prompt', ownerUserId, rulePromptId });
    try {
      params.ruleSignal?.throwIfAborted();
      params.ruleSignal?.addEventListener('abort', cancel, { once: true });
      const res = await relay.callRpc(
        {
          type: 'account_run_prompt',
          rulePromptId,
          ownerUserId,
          accountId: params.accountId,
          cwd: params.cwd ?? '',
          prompt: params.prompt,
          timeoutSec,
          gomindMcp: params.ruleSignal ? undefined : (params.gomindMcp ?? undefined),
          gomindMcpUrl: params.ruleSignal
            ? undefined
            : (params.gomindMcpUrl ?? params.gomindMcp?.url ?? undefined),
        },
        (timeoutSec + 15) * 1000
      );
      return promptResult(
        res,
        params.current ? { ownerUserId, accountId: params.accountId } : undefined,
        rulePromptId
      );
    } catch (err) {
      return this.failPrompt(err instanceof Error ? err.message : String(err));
    } finally {
      params.ruleSignal?.removeEventListener('abort', cancel);
    }
  }

  supportsDetachedPrompts(projectId: string): boolean {
    return this.relays.get(projectId)?.hasDetachedPrompts() ?? false;
  }

  async startAccountPrompt(params: {
    projectId: string;
    accountId: string;
    jobId: string;
    cwd?: string;
    prompt: string;
    timeoutSec?: number;
    current?: (owner: string) => boolean;
    gomindMcp?: { url: string; token: string } | null;
    gomindMcpUrl?: string;
  }): Promise<{
    ok: boolean;
    jobId: string | null;
    provider: ProviderKind | null;
    error: string | null;
  }> {
    const target = await this.resolvePromptRelay(params.projectId, params.current);
    if ('error' in target) {
      return { ok: false, jobId: null, provider: null, error: target.error };
    }
    const { relay, ownerUserId } = target;
    const timeoutSec = Math.max(15, Math.min(240, params.timeoutSec ?? 120));
    try {
      const res = await relay.callRpc(
        {
          type: 'account_prompt_start',
          jobId: params.jobId,
          ownerUserId,
          accountId: params.accountId,
          cwd: params.cwd ?? '',
          prompt: params.prompt,
          timeoutSec,
          gomindMcp: params.gomindMcp ?? undefined,
          gomindMcpUrl: params.gomindMcpUrl ?? params.gomindMcp?.url ?? undefined,
        },
        15_000
      );
      const record = res as Record<string, unknown> | undefined;
      const provider = parseProviderKind(record?.provider);
      const jobId = typeof record?.jobId === 'string' ? record.jobId : null;
      if (!provider || !jobId) {
        return { ok: false, jobId: null, provider: null, error: 'Invalid relay response.' };
      }
      return { ok: true, jobId, provider, error: null };
    } catch (err) {
      return {
        ok: false,
        jobId: null,
        provider: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAccountPromptStatus(params: {
    projectId: string;
    jobId: string;
    ack?: boolean;
  }): Promise<
    | { state: 'running'; provider: ProviderKind | null }
    | {
        state: 'done';
        ok: boolean;
        output: string;
        provider: ProviderKind | null;
        error: string | null;
      }
    | { state: 'missing' }
    | { state: 'offline' }
  > {
    const target = await this.resolvePromptRelay(params.projectId);
    if ('error' in target) return { state: 'offline' };
    try {
      const res = await target.relay.callRpc(
        {
          type: 'account_prompt_status',
          ownerUserId: target.ownerUserId,
          jobId: params.jobId,
          ack: Boolean(params.ack),
        },
        10_000
      );
      const record = res as Record<string, unknown> | undefined;
      if (record?.state === 'running') {
        return {
          state: 'running',
          provider: parseProviderKind(record.provider),
        };
      }
      if (record?.state === 'done') {
        return {
          state: 'done',
          ok: record.ok === true,
          output: typeof record.output === 'string' ? record.output : '',
          provider: parseProviderKind(record.provider),
          error: typeof record.error === 'string' ? record.error : null,
        };
      }
      return { state: 'missing' };
    } catch {
      return { state: 'offline' };
    }
  }

  async startAccountLogin(
    req: AccountLoginStartRequest
  ): Promise<{ loginId: string; error: string | null }> {
    const loginId = req.loginId || crypto.randomUUID();
    const relay = this.relays.get(req.projectId);
    if (relay?.getStatus().state !== 'connected') {
      return {
        loginId,
        error: `Server relay is ${relay?.getStatus().state ?? 'not connected'}. Wait for Relay to connect first.`,
      };
    }
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(req.projectId)) ?? null;
    if (!ownerUserId) {
      return {
        loginId,
        error: 'Sign in with Gomind on this project first to save your private AI account.',
      };
    }
    const ok = relay.sendCommand({
      type: 'account_login_start',
      loginId,
      ownerUserId,
      provider: req.provider,
      accountId: req.accountId ?? '',
      authMode: req.authMode ?? '',
    });
    return { loginId, error: ok ? null : 'Failed to start login session on server relay.' };
  }

  sendAccountLoginInput(projectId: string, loginId: string, text: string): { ok: boolean } {
    const relay = this.relays.get(projectId);
    if (!relay) return { ok: false };
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(projectId) ?? '';
    return {
      ok: relay.sendCommand({ type: 'account_login_input', ownerUserId, loginId, text }),
    };
  }

  cancelAccountLogin(projectId: string, loginId: string): { ok: boolean } {
    const relay = this.relays.get(projectId);
    if (!relay) return { ok: false };
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(projectId) ?? '';
    return {
      ok: relay.sendCommand({ type: 'account_login_cancel', ownerUserId, loginId }),
    };
  }

  isConnected(projectId: string): boolean {
    return this.relays.get(projectId)?.getStatus().state === 'connected';
  }

  /** `activeOnly` skips archived sessions for frequent refreshes; history needs them all. */
  async listBenriSessions(
    projectId: string,
    { activeOnly = false }: { activeOnly?: boolean } = {}
  ): Promise<{
    ok: boolean;
    agents: AgentInfo[];
    terminals: TerminalInfo[];
    error?: string | null;
  }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, agents: [], terminals: [], error: 'Server relay is not connected.' };
    }
    try {
      const ownerUserId =
        this.callbacks.getOwnerUserIdSync?.(projectId) ??
        (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
        '';
      const res = await relay.callRpc<{
        agents?: Array<Record<string, unknown>>;
        terminals?: Array<Record<string, unknown>>;
      }>({ type: 'benri_sessions_list', ownerUserId, activeOnly }, 10000);
      const agents = (Array.isArray(res?.agents) ? res.agents : []).map(relayAgent);
      const terminals = (Array.isArray(res?.terminals) ? res.terminals : [])
        .map(relayTerminal)
        .filter((term) => Boolean(term.handle));
      return { ok: true, agents, terminals, error: null };
    } catch (err) {
      return {
        ok: false,
        agents: [],
        terminals: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async startBenriAgent(params: {
    projectId: string;
    provider: ProviderKind;
    reasoningEffort?: ReasoningEffort;
    worktreePath: string;
    title: string;
    prompt: string;
    accountId?: string;
    projectChat?: boolean;
    systemPrompt?: string;
    gomindMcp?: { url: string; token: string } | null;
    gomindMcpUrl?: string;
  }): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
    const relay = this.relays.get(params.projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    // Record the owner on every chat, so closing its tab can stop it later.
    const resolved = await this.callbacks.resolveOwnerUserId?.(params.projectId).catch(() => null);
    const ownerUserId =
      resolved ??
      (params.accountId ? '' : (this.callbacks.getOwnerUserIdSync?.(params.projectId) ?? ''));
    if (params.accountId && !ownerUserId) {
      return {
        ok: false,
        error: 'Sign in with Gomind on this project to use a private relay account.',
      };
    }
    const ownerUserName = await this.resolveOwnerUserName(params.projectId);
    try {
      const res = await relay.callRpc<{ sessionId: string }>(
        {
          type: 'benri_agent_start',
          promptSuggestions: relay.getProject().promptSuggestions !== false,
          reasoningEffort: params.reasoningEffort,
          ownerUserId,
          ownerUserName,
          accountId: params.accountId ?? '',
          provider: params.provider,
          worktreePath: params.worktreePath,
          title: params.title,
          prompt: params.prompt,
          projectChat: params.projectChat === true,
          systemPrompt: params.systemPrompt,
          gomindMcp: params.gomindMcp ?? undefined,
          gomindMcpUrl: params.gomindMcpUrl ?? params.gomindMcp?.url ?? undefined,
        },
        20000
      );
      if (!res?.sessionId) {
        return { ok: false, error: 'Relay did not confirm the agent session ID.' };
      }
      return { ok: true, sessionId: res.sessionId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async startMcpLogin(target: McpLoginTarget): Promise<McpLoginResult> {
    const { projectId } = target;
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, code: 'unavailable', error: 'Reconnect the project relay to sign in.' };
    }
    const owner = () => this.callbacks.getOwnerUserIdSync?.(projectId) ?? '';
    const ownerUserId = owner();
    return relay.startMcpLogin(
      {
        ...target,
        current: () => owner() === ownerUserId && target.current(),
      },
      ownerUserId
    );
  }

  cancelMcpLogin(projectId: string, attemptId: string) {
    const login = this.relays.get(projectId)?.mcpLogin;
    if (login?.target.attemptId === attemptId) login.cancel();
  }

  sendMcpTerminalInput(
    projectId: string,
    attemptId: string,
    input: TerminalInput
  ): TerminalInputResult {
    const login = this.relays.get(projectId)?.mcpLogin;
    if (login?.target.attemptId !== attemptId) {
      return { ok: false, error: 'Claude’s terminal is no longer connected.' };
    }
    if (
      !isValidTerminalInput(input) ||
      input.kind === 'line' ||
      (input.kind === 'keys' && Buffer.byteLength(input.text) > 8192)
    ) {
      return { ok: false, error: 'Invalid terminal input.' };
    }
    return login.input(input);
  }

  async openMcpTerminalLink(
    projectId: string,
    attemptId: string,
    url: unknown
  ): Promise<TerminalInputResult> {
    const login = this.relays.get(projectId)?.mcpLogin;
    if (login?.target.attemptId !== attemptId) {
      return { ok: false, error: 'Claude’s terminal is no longer connected.' };
    }
    return login.openTerminalLink(url);
  }

  updateMcpRelay(project: ProjectConfig): McpRelayUpdateResult {
    const relay = this.relays.get(project.id);
    if (relay?.getProject() !== project) {
      return { ok: false, error: 'The project connection changed. Open the chat again.' };
    }
    return relay.updateMcpRelay();
  }

  async sendBenriAgentMessage(
    project: ProjectConfig,
    {
      sessionId,
      text,
      images,
      autoRecheck,
      reasoningEffort,
      effortFromDefault,
    }: AgentMessageRequest,
    gomindMcp: { url: string; token: string } | null | undefined,
    current: () => boolean
  ): Promise<AgentMessageResult> {
    const projectId = project.id;
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId = (await this.callbacks.resolveOwnerUserId?.(projectId)) ?? '';
    if (!current() || relay !== this.relays.get(projectId) || relay.getProject() !== project) {
      return { ok: false, error: 'The project changed. Open the chat again.' };
    }
    const selectedAccounts = selectedProjectAccounts(project);
    try {
      const res = await relay.callRpc<{
        ok?: boolean;
        queued?: boolean;
        queueId?: unknown;
        autoRecheck?: unknown;
      }>(
        {
          type: 'benri_agent_send',
          promptSuggestions: project.promptSuggestions !== false,
          ownerUserId,
          sessionId,
          text,
          images,
          reasoningEffort,
          effortFromDefault,
          gomindMcp: gomindMcp ?? undefined,
          gomindMcpUrl: gomindMcp?.url,
          selectedAccounts: Object.keys(selectedAccounts).length ? selectedAccounts : undefined,
          autoRecheck: autoRecheck ? true : undefined,
        },
        20000
      );
      const armed = autoRecheck ? { autoRecheck: res?.autoRecheck === true } : {};
      if (res?.queued === true && isRelayMessageId(res.queueId)) {
        return { ok: true, queued: true, queueId: res.queueId, ...armed };
      }
      return { ok: true, queued: Boolean(res?.queued), ...armed };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async steerBenriAgent({
    projectId,
    sessionId,
    turnId,
    queueId,
  }: AgentSteerRequest): Promise<AgentSteerResult> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(projectId) ?? '';
    try {
      const result = await relay.callRpc<Record<string, unknown>>(
        { type: 'benri_agent_steer', ownerUserId, sessionId, turnId, queueId },
        10000
      );
      if (result?.accepted === true && result.turnId === turnId && result.queueId === queueId) {
        return { ok: true };
      }
    } catch {
      // A lost acknowledgement may mean the worker already took the request.
    }
    return {
      ok: false,
      error: 'Could not confirm the interruption. Check the conversation and queue.',
    };
  }

  async retryBenriAgent(
    request: AgentRetryRequest,
    worktreePath: string,
    current: () => boolean
  ): Promise<AgentRetryResult> {
    const { projectId, sessionId, limitId, action } = request;
    const relay = this.relays.get(projectId);
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(projectId) ?? '';
    if (relay?.getStatus().state !== 'connected' || !current()) {
      return { ok: false, error: 'This Claude chat is unavailable for retry.' };
    }
    try {
      const response = await relay.callRpc<{ accepted?: unknown; error?: unknown }>(
        {
          type: 'benri_agent_retry',
          ownerUserId,
          sessionId,
          limitId,
          action,
          worktreePath,
          resetAt: request.action === 'schedule' ? Math.floor(request.resetAtMs / 1000) : undefined,
        },
        20000
      );
      if (response?.accepted === true) return { ok: true };
      if (response?.accepted === false && typeof response.error === 'string') {
        return { ok: false, error: response.error };
      }
    } catch {
      // The request may have taken effect even if its acknowledgement was lost.
    }
    return {
      ok: false,
      error: 'Could not confirm the retry request. Check the chat before trying again.',
    };
  }

  async stopBenriAgent(
    projectId: string,
    sessionId: string
  ): Promise<{ ok: boolean; error?: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      '';
    try {
      await relay.callRpc({ type: 'benri_agent_stop', ownerUserId, sessionId }, 10000);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async createBenriTerminal(params: {
    projectId: string;
    worktreePath: string;
    title?: string;
    command?: string;
  }): Promise<{ ok: true; terminal: TerminalInfo } | { ok: false; error: string }> {
    const relay = this.relays.get(params.projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    try {
      const res = await relay.callRpc<{ handle: string; meta?: Record<string, unknown> }>(
        {
          type: 'benri_terminal_create',
          worktreePath: params.worktreePath,
          title: params.title ?? '',
          command: params.command ?? '',
          cols: 120,
          rows: 36,
        },
        15000
      );
      if (!res?.handle) {
        return { ok: false, error: 'Relay did not return a terminal handle.' };
      }
      const meta = res.meta ?? {};
      return {
        ok: true,
        terminal: {
          handle: res.handle,
          source: 'benri',
          worktreeId: null,
          worktreePath: params.worktreePath,
          title: typeof meta.title === 'string' ? meta.title : params.title || 'Terminal',
          paneTitle: null,
          tabTitle: null,
          status: 'running',
          agentIdentity: null,
          agentState: null,
          agentSessionId: null,
          lastPrompt: null,
          lastReply: null,
          preview: null,
          cwd: params.worktreePath,
          command: typeof meta.command === 'string' ? meta.command : (params.command ?? null),
          tabId: null,
          leafId: null,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async killBenriTerminal(
    projectId: string,
    handle: string
  ): Promise<{ ok: boolean; error?: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    try {
      await relay.callRpc({ type: 'benri_terminal_kill', handle }, 10000);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** With `ifIdle`, a chat running a turn is left alone and `busy` is returned. */
  async archiveBenriSession(
    projectId: string,
    id: string,
    { ifIdle = false }: { ifIdle?: boolean } = {}
  ): Promise<{ ok: boolean; busy?: boolean; error?: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      '';
    try {
      const res = await relay.callRpc<{ busy?: boolean } | null>(
        { type: 'benri_session_archive', ownerUserId, id, ifIdle },
        12000
      );
      return res?.busy === true ? { ok: false, busy: true } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async getAutopilotEnv(projectId: string, repoRoot: string): Promise<AutopilotEnvSnapshot> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: 'Server relay is not connected.',
      };
    }
    try {
      const res = await relay.callRpc<{ canEdit?: unknown; entries?: unknown }>(
        { type: 'autopilot_env_get', repoRoot },
        10_000
      );
      return parseAutopilotEnvSnapshot(res);
    } catch (err) {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async saveAutopilotEnv(
    projectId: string,
    repoRoot: string,
    entries: AutopilotEnvWriteEntry[]
  ): Promise<AutopilotEnvSnapshot> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: 'Server relay is not connected.',
      };
    }
    try {
      const res = await relay.callRpc<{ canEdit?: unknown; entries?: unknown }>(
        { type: 'autopilot_env_set', repoRoot, entries },
        10_000
      );
      return parseAutopilotEnvSnapshot(res);
    } catch (err) {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listAutopilotRuns(projectId: string): Promise<{
    ok: boolean;
    runs: AutopilotRunInfo[];
    error: string | null;
  }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, runs: [], error: 'Server relay is not connected.' };
    }
    try {
      const ownerUserId =
        this.callbacks.getOwnerUserIdSync?.(projectId) ??
        (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
        '';
      const res = await relay.callRpc<{ runs?: Array<Record<string, unknown>> }>(
        { type: 'autopilot_list', ownerUserId },
        10000
      );
      const runs = (Array.isArray(res?.runs) ? res.runs : [])
        .map(relayAutopilotRun)
        .filter((run) => Boolean(run.runId));
      return { ok: true, runs, error: null };
    } catch (err) {
      return { ok: false, runs: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listProviderModels(
    project: ProjectConfig,
    provider: ProviderKind,
    model?: string,
    chatAccountId?: string | null
  ): Promise<ProviderModelChoice[] | null> {
    const relay = this.relays.get(project.id);
    if (!relay?.canListModels(provider)) return null;
    const accountId = selectedProjectAccounts(project)[provider] ?? chatAccountId?.trim() ?? '';
    if (project.sharedRelay && !accountId) return null;
    try {
      const ownerUserId = accountId ? await this.callbacks.resolveOwnerUserId?.(project.id) : '';
      if (accountId && !ownerUserId) return null;
      const current = () =>
        this.relays.get(project.id) === relay &&
        relay.canListModels(provider) &&
        relay.getProject().updatedAt === project.updatedAt &&
        (!accountId || this.callbacks.getOwnerUserIdSync?.(project.id) === ownerUserId);
      if (!current()) return null;
      const result = await relay.callRpc<unknown>(
        {
          type: provider === 'codex' ? 'autopilot_codex_models' : 'provider_models',
          provider,
          model,
          ownerUserId,
          accountId,
        },
        12000
      );
      return current() ? relayProviderModels(provider, result) : null;
    } catch {
      // The editor can still use provider defaults or an explicit model ID.
      return null;
    }
  }

  async startAutopilot(params: {
    projectId: string;
    flowId: string;
    flowName: string;
    repoRoot: string;
    worktreePath: string;
    accounts: Partial<Record<ProviderKind, string>>;
    context?: string;
    steps: PlanStep[];
    review?: ReviewScope;
    recovery?: RecoveryPlan;
    taskId?: string;
    gomindMcpUrl?: string;
  }): Promise<{ ok: true; run: AutopilotRunInfo } | { ok: false; error: string }> {
    const relay = this.relays.get(params.projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const hasPrivateAccount = Object.values(params.accounts).some((id) => Boolean(id?.trim()));
    const hasPrivateGomind = Boolean(params.gomindMcpUrl?.trim());
    const ownerUserId =
      hasPrivateAccount || hasPrivateGomind
        ? ((await this.callbacks.resolveOwnerUserId?.(params.projectId)) ?? '')
        : (this.callbacks.getOwnerUserIdSync?.(params.projectId) ?? '');
    if (hasPrivateAccount && !ownerUserId) {
      return {
        ok: false,
        error: 'Sign in with Gomind on this project to use a private relay account.',
      };
    }
    if (needsAutopilotModelSupport(params.steps, params.recovery) && !relay.hasAutopilotModels()) {
      return {
        ok: false,
        error: 'Update the project relay to use Autopilot model and reasoning settings.',
      };
    }
    const ownerUserName = await this.resolveOwnerUserName(params.projectId);
    try {
      const res = await relay.callRpc<{ run?: Record<string, unknown> }>(
        {
          type: 'autopilot_start',
          ownerUserId,
          ownerUserName,
          flowId: params.flowId,
          flowName: params.flowName,
          repoRoot: params.repoRoot,
          worktreePath: params.worktreePath,
          accounts: params.accounts,
          context: params.context ?? '',
          steps: params.steps,
          review: params.review,
          recovery: params.recovery,
          taskId: params.taskId,
          gomindMcpUrl: ownerUserId ? params.gomindMcpUrl : undefined,
        },
        20000
      );
      if (!res?.run) {
        return { ok: false, error: 'Relay did not confirm the Autopilot run.' };
      }
      return { ok: true, run: relayAutopilotRun(res.run) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async jobsBusy(project: ProjectConfig, worktreePath: string) {
    const relay = this.relays.get(project.id);
    if (!relay?.getStatus().jobs) return false;
    if (relay.getProject() !== project) return true;
    const res = await relay
      .callRpc<{ busy?: unknown }>({ type: 'benri_jobs_busy', worktreePath }, 5000)
      .catch(() => null);
    return res?.busy !== false;
  }

  async stopJob(
    project: ProjectConfig,
    worktreePath: string,
    sessionId: string,
    jobId: string
  ): Promise<StopJobResult> {
    const relay = this.relays.get(project.id);
    if (
      relay?.getProject() !== project ||
      !relay.getStatus().jobs ||
      relay.getStatus().state !== 'connected'
    ) {
      return { ok: false, error: 'Reconnect to a relay with job support.' };
    }
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(project.id) ?? '';
    try {
      const result = await relay.callRpc<{ job?: { jobId?: unknown; sessionId?: unknown } }>(
        { type: 'benri_job_stop', worktreePath, sessionId, jobId, ownerUserId },
        10000
      );
      if (
        result?.job?.jobId === jobId &&
        result.job.sessionId === sessionId &&
        relay.getProject() === project
      )
        return { ok: true };
    } catch {
      // A dropped acknowledgement can follow a successful stop.
    }
    return { ok: false, error: 'Stop unconfirmed. Check the current job status.' };
  }

  async stopAutopilot(
    projectId: string,
    runId: string
  ): Promise<{ ok: true; run?: AutopilotRunInfo } | { ok: false; error: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      '';
    try {
      const res = await relay.callRpc<{ run?: Record<string, unknown> }>(
        { type: 'autopilot_stop', ownerUserId, runId },
        15000
      );
      return { ok: true, run: res?.run ? relayAutopilotRun(res.run) : undefined };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async resumeAutopilot(
    params: AutopilotResumeRequest,
    gomindMcpUrl?: string,
    resumePlan?: {
      recovery?: RecoveryPlan | null;
      recoveryAccountId?: string;
      taskId?: string;
    }
  ): Promise<{ ok: true; run?: AutopilotRunInfo } | { ok: false; error: string }> {
    const relay = this.relays.get(params.projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const project = relay.getProject();
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(params.projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(params.projectId) ??
      '';
    const recovery = resumePlan?.recovery;
    if (recovery?.settings && hasModelSettings(recovery.settings) && !relay.hasAutopilotModels()) {
      return {
        ok: false,
        error: 'Update the project relay to use Autopilot model and reasoning settings.',
      };
    }
    const ownerUserName = await this.resolveOwnerUserName(params.projectId);
    if (this.relays.get(params.projectId) !== relay || relay.getProject() !== project) {
      return { ok: false, error: 'The project connection changed. Refresh the run and try again.' };
    }
    try {
      const res = await relay.callRpc<{ run?: Record<string, unknown> }>(
        {
          type: 'autopilot_resume',
          ownerUserId,
          ownerUserName,
          runId: params.runId,
          mode: params.mode,
          stepIndex: params.stepIndex,
          expectedAttempt: 'expectedAttempt' in params ? params.expectedAttempt : undefined,
          gomindMcpUrl: ownerUserId ? gomindMcpUrl : undefined,
          hasRecoveryUpdate: recovery !== undefined ? true : undefined,
          recovery,
          recoveryAccountId: resumePlan?.recoveryAccountId,
          taskId: resumePlan?.taskId,
        },
        20000
      );
      return { ok: true, run: res?.run ? relayAutopilotRun(res.run) : undefined };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async archiveAutopilotRun(
    projectId: string,
    runId: string
  ): Promise<{ ok: true; run?: AutopilotRunInfo } | { ok: false; error: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      '';
    try {
      const res = await relay.callRpc<{ run?: Record<string, unknown> }>(
        { type: 'autopilot_archive', ownerUserId, runId },
        12000
      );
      return { ok: true, run: res?.run ? relayAutopilotRun(res.run) : undefined };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async deleteBenriSession(
    projectId: string,
    id: string
  ): Promise<{ ok: boolean; error?: string }> {
    const relay = this.relays.get(projectId);
    if (relay?.getStatus().state !== 'connected') {
      return { ok: false, error: 'Server relay is not connected.' };
    }
    const ownerUserId =
      (await this.callbacks.resolveOwnerUserId?.(projectId)) ??
      this.callbacks.getOwnerUserIdSync?.(projectId) ??
      '';
    try {
      await relay.callRpc({ type: 'benri_session_delete', ownerUserId, id }, 12000);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async sendRemoteInput(
    project: ProjectConfig,
    { subId, handle, input }: TerminalInputRequest
  ): Promise<TerminalInputResult> {
    const relay = this.relays.get(project.id);
    if (
      !relay ||
      this.remoteSubOwner.get(subId) !== project.id ||
      relay.getStatus().state !== 'connected'
    ) {
      return {
        ok: false,
        error:
          input.kind === 'resize'
            ? 'Wait for the relay to reconnect before resizing.'
            : 'Wait for the relay to reconnect before sending input.',
      };
    }
    const raw = await relay.callRpc<string>(
      { type: 'terminal_input', subId, input },
      input.kind === 'resize' ? 5000 : undefined
    );
    return parseTerminalReceipt(handle, raw);
  }

  async sendTerminalInput(
    project: ProjectConfig,
    req: TerminalInputRequest
  ): Promise<TerminalInputResult> {
    const { subId, handle, input } = req;
    const sub = this.terminalSubs.get(subId);
    if (
      !sub ||
      sub.project.id !== project.id ||
      req.projectId !== project.id ||
      !handle ||
      sub.handle !== handle
    ) {
      return { ok: false, error: 'Open a live terminal to send input.' };
    }
    if (sub.project.updatedAt !== project.updatedAt) {
      return {
        ok: false,
        error: 'Project settings changed. Reopen this terminal before sending input.',
      };
    }
    if (!isValidTerminalInput(input)) {
      return { ok: false, error: 'Invalid terminal input.' };
    }
    if (input.kind === 'resize') {
      try {
        return await this.sendRemoteInput(project, req);
      } catch {
        return { ok: false, error: 'Terminal resize failed.' };
      }
    }
    if (sub.busy) return { ok: false, error: 'The previous input is still being sent.' };

    sub.busy = true;
    try {
      return await this.sendRemoteInput(project, req);
    } catch {
      // A missing receipt is ambiguous. Never replay a write on reconnect.
      return { ok: false, error: 'Input unconfirmed. Check the terminal before sending it again.' };
    } finally {
      sub.busy = false;
    }
  }

  private subscribeRemote(
    project: ProjectConfig,
    subId: string,
    req: InspectorSubscribeRequest,
    relay: ProjectRelayConnection | undefined
  ) {
    if (!relay) {
      this.callbacks.onStreamEvent({
        subId,
        kind: req.kind,
        error: 'Server relay is not connected.',
      });
      return { subId };
    }
    this.remoteSubOwner.set(subId, project.id);
    const ownerUserId = this.callbacks.getOwnerUserIdSync?.(project.id) ?? '';
    if (req.kind === 'container') {
      relay.subscribeRemote(subId, {
        type: 'subscribe_logs',
        subId,
        containerId: req.containerId,
        tail: req.tail ?? 200,
      });
    } else if (req.kind === 'terminal') {
      relay.subscribeRemote(subId, {
        type: 'subscribe_terminal',
        ownerUserId,
        subId,
        handle: req.handle,
        mode: req.mode ?? 'pty',
      });
    } else if (req.kind === 'autopilot') {
      relay.subscribeRemote(subId, {
        type: 'subscribe_autopilot',
        subId,
        runId: req.runId,
        ownerUserId,
      });
    } else {
      relay.subscribeRemote(subId, {
        type: 'subscribe_agent',
        promptSuggestions: project.promptSuggestions !== false,
        subId,
        sessionId: req.sessionId,
        ownerUserId,
      });
    }
    return { subId };
  }

  subscribeInspector(project: ProjectConfig, req: InspectorSubscribeRequest): { subId: string } {
    const subId = req.subId || crypto.randomUUID();
    this.unsubscribeInspector(subId);

    const relay = this.relays.get(project.id);
    if (req.kind === 'agent' && !isBenriAgentId(req.sessionId))
      throw new Error('Unknown agent session.');
    if (req.kind === 'terminal') {
      if (!isBenriTerminalHandle(req.handle)) throw new Error('Unknown terminal handle.');
      if (!relay) {
        throw new Error('Server relay is not connected.');
      }
      this.terminalSubs.set(subId, { project, handle: req.handle, busy: false });
    }

    return this.subscribeRemote(project, subId, req, relay);
  }

  unsubscribeInspector(subId: string): void {
    this.terminalSubs.delete(subId);
    const ownerProjectId = this.remoteSubOwner.get(subId);
    if (ownerProjectId) {
      this.remoteSubOwner.delete(subId);
      this.relays.get(ownerProjectId)?.unsubscribeRemote(subId);
    }
  }

  stopAll(): void {
    this.terminalSubs.clear();
    this.remoteSubOwner.clear();
    for (const relay of this.relays.values()) {
      relay.stop();
    }
    this.relays.clear();
  }
}
