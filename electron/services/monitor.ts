import type { AutopilotRunInfo } from '../../src/shared/autopilot';
import type {
  ConnectionTestResult,
  ContainerInfo,
  OrcaAgentInfo,
  OrcaRuntimeStatus,
  OrcaTerminalInfo,
  ProjectConfig,
  ProjectInput,
  ProjectOverallHealth,
  ProjectSnapshot,
  RelayStatus,
} from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../src/shared/types';
import { fetchContainerAndHostSnapshot } from './docker';
import { externalGitWorktrees, inspectGitRepository } from './git-worktrees';
import {
  buildRemoteOrcaResolveSnippet,
  correlateContainersToWorkspaces,
  fetchOrcaSnapshot,
  listOrcaRepos,
  resolveProjectContainerIds,
} from './orca';
import type { HostContainersPayload } from './relay-manager';
import {
  type AutopilotRunsList,
  applyLiveSessions,
  type BenriSessions,
  mergeAutopilotRuns,
  mergeSessions,
  normPath,
} from './session-merge';
import { execLocal, execRemote } from './ssh';

export function computeOverallHealth(params: {
  connected: boolean;
  containers: ContainerInfo[];
  containerRuntimeAvailable: boolean;
  orcaRuntime: OrcaRuntimeStatus;
  gitWorktrees?: ProjectSnapshot['gitWorktrees'];
}): ProjectOverallHealth {
  if (!params.connected) return 'offline';

  const hasUnhealthyContainer = params.containers.some(
    (c) => c.health === 'unhealthy' || c.health === 'dead' || c.oomKilled
  );
  if (hasUnhealthyContainer) return 'unhealthy';

  const hasRestarting = params.containers.some(
    (c) => c.health === 'restarting' || c.health === 'starting'
  );
  const workspaceAvailable = params.gitWorktrees
    ? !params.gitWorktrees.error
    : params.orcaRuntime.running;
  if (hasRestarting || !workspaceAvailable || !params.containerRuntimeAvailable) {
    return 'degraded';
  }

  return 'healthy';
}

function toEpochMs(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value >= 1e11 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function latestAgentActivityMs(ws: ProjectSnapshot['workspaces'][number]): number | null {
  let latest: number | null = null;
  for (const agent of ws.agents) {
    const ts = toEpochMs(agent.updatedAt);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  for (const term of ws.terminals) {
    if (!term.agentIdentity && !term.agentState && !term.agentSessionId) continue;
    const ts = toEpochMs(term.updatedAt);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}

function latestWorkspaceTimestampMs(ws: ProjectSnapshot['workspaces'][number]): number | null {
  const agentMs = latestAgentActivityMs(ws);
  if (agentMs !== null) return agentMs;
  let latest = toEpochMs(ws.lastActivityAt);
  for (const term of ws.terminals) {
    const ts = toEpochMs(term.updatedAt);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}

function inactiveOrca(): OrcaRuntimeStatus {
  return {
    available: false,
    running: false,
    worktreeListAvailable: false,
    binaryUsed: null,
    version: null,
    error: null,
  };
}

type WorkspaceSnapshot = Pick<
  ProjectSnapshot,
  'workspaces' | 'gitWorktrees' | 'orcaRuntime' | 'allPorts' | 'orphanTerminals' | 'warnings'
>;

async function registeredGitWorktrees(project: ProjectConfig) {
  const repos =
    project.orcaRepoId && project.orcaRepoPath
      ? [
          {
            id: project.orcaRepoId,
            path: project.orcaRepoPath,
            displayName: project.name,
            kind: 'git',
          },
        ]
      : (await listOrcaRepos(project)).repos.filter(
          (repo) => !project.orcaRepoId || repo.id === project.orcaRepoId
        );
  return externalGitWorktrees(project, repos);
}

function limitSharedSessions(project: ProjectConfig, workspaceRes: WorkspaceSnapshot) {
  if (project.sharedRelay) {
    workspaceRes.orphanTerminals = [];
    for (const ws of workspaceRes.workspaces) {
      ws.agents = [];
      ws.terminals = [];
    }
  }
}

async function fetchWorkspaceSnapshot(
  project: ProjectConfig,
  agentRepoId?: string
): Promise<WorkspaceSnapshot> {
  if (project.repositoryPath) {
    const empty = { orcaRuntime: inactiveOrca(), orphanTerminals: [], allPorts: [], warnings: [] };
    try {
      const git = await inspectGitRepository(project, project.repositoryPath);
      // A direct repository can still launch a skill through Orca. Preserve
      // the Git IDs used to link tasks and merge sessions by exact path.
      if (agentRepoId) {
        const orca = await fetchOrcaSnapshot({ ...project, orcaRepoId: agentRepoId }, []).catch(
          () => null
        );
        for (const workspace of git.workspaces) {
          const linked = orca?.workspaces.find((item) => item.path === workspace.path);
          if (linked) {
            workspace.agents = linked.agents;
            workspace.terminals = linked.terminals;
          }
        }
      }
      return {
        ...empty,
        workspaces: git.workspaces,
        gitWorktrees: { error: null, hasOrcaConfig: git.hasOrcaConfig },
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { ...empty, workspaces: [], gitWorktrees: { error, hasOrcaConfig: false } };
    }
  }

  const [orca, external] = await Promise.all([
    fetchOrcaSnapshot(project, []),
    registeredGitWorktrees(project).catch(() => []),
  ]);
  // Keep the richer session and agent data for any path already reported by Orca.
  const seen = new Set(orca.workspaces.map((ws) => `${ws.repoId}::${ws.path}`));
  orca.workspaces.push(...external.filter((ws) => !seen.has(ws.id)));
  return orca;
}

function parseHostProbe(stdout: string) {
  let hostname: string | null = null;
  let os: string | null = null;
  let containerRuntime: 'docker' | 'podman' | null = null;
  let orcaBinary: string | null = null;
  let orcaRunning = false;

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    const i = trimmed.indexOf('=');
    if (i < 0) continue;
    const value = trimmed.slice(i + 1);
    switch (trimmed.slice(0, i)) {
      case 'HOST':
        hostname = value || null;
        break;
      case 'OS':
        os = value || null;
        break;
      case 'RT':
        containerRuntime = value === 'docker' || value === 'podman' ? value : null;
        break;
      case 'ORCA_BIN':
        orcaBinary = value || null;
        break;
      case 'ORCA_RUNNING':
        orcaRunning = value === '1';
        break;
    }
  }
  return { hostname, os, containerRuntime, orcaBinary, orcaRunning };
}

async function checkLocalOrca(
  input: ProjectInput,
  host: ReturnType<typeof parseHostProbe>,
  details: string[]
) {
  const bin = input.orcaBinaryPath?.trim() || (process.platform === 'linux' ? 'orca-ide' : 'orca');
  const envFlags = input.orcaEnvironment?.trim()
    ? ['--environment', input.orcaEnvironment.trim()]
    : [];
  const localOrca = await execLocal(bin, ['status', ...envFlags, '--json'], 8000);
  host.orcaBinary = `${bin}${input.orcaEnvironment ? ` --environment ${input.orcaEnvironment}` : ''}`;
  host.orcaRunning = localOrca.ok;
  details.push(
    localOrca.ok
      ? `Local Orca CLI reachable (${host.orcaBinary})`
      : `Local Orca CLI check failed: ${localOrca.error ?? 'unknown error'}`
  );
}
async function checkWorkspaceAccess(
  input: ProjectInput,
  host: ReturnType<typeof parseHostProbe>,
  details: string[]
) {
  if (input.repositoryPath === '') {
    details.push('Enter a repository path in Workspaces to test Git access.');
  } else if (input.repositoryPath) {
    const git = await inspectGitRepository(input, input.repositoryPath);
    const count = git.workspaces.length;
    details.push(`Git found ${count} worktree${count === 1 ? '' : 's'} at ${git.root}.`);
    if (git.hasOrcaConfig) details.push('Found orca.yaml. Automatic workspace creation uses Orca.');
  } else if (input.orcaMode === 'local-environment') {
    await checkLocalOrca(input, host, details);
  } else {
    details.push(
      host.orcaBinary
        ? `Remote Orca CLI found: ${host.orcaBinary} (${host.orcaRunning ? 'runtime running' : 'runtime not running'})`
        : 'Remote Orca CLI not found (install `orca-ide` on Linux or set explicit path)'
    );
  }
}

export async function testProjectConnection(input: ProjectInput): Promise<ConnectionTestResult> {
  const start = Date.now();
  const details: string[] = [];

  const orcaProbe =
    input.repositoryPath != null || input.orcaMode === 'local-environment'
      ? ''
      : `
${buildRemoteOrcaResolveSnippet(input.orcaBinaryPath)}
printf 'ORCA_BIN=%s\\n' "$ORCA_BIN"
if [ -n "$ORCA_BIN" ]; then
  if "$ORCA_BIN" status --json >/dev/null 2>&1; then
    printf 'ORCA_RUNNING=1\\n'
  else
    printf 'ORCA_RUNNING=0\\n'
  fi
fi
`;
  const testScript = `
printf 'HOST=%s\\n' "$(hostname 2>/dev/null || echo unknown)"
printf 'OS=%s\\n' "$(uname -s 2>/dev/null || echo unknown)"
if command -v docker >/dev/null 2>&1; then printf 'RT=docker\\n'; elif command -v podman >/dev/null 2>&1; then printf 'RT=podman\\n'; else printf 'RT=none\\n'; fi
${orcaProbe}
`.trim();

  const res = await execRemote(input, testScript, 15000);
  const latencyMs = Date.now() - start;

  if (!res.ok) {
    return {
      ok: false,
      latencyMs,
      hostname: null,
      os: null,
      containerRuntime: null,
      orcaBinary: null,
      orcaRunning: false,
      error: res.error ?? 'Failed to reach remote server',
      details: res.stderr ? [res.stderr.trim()] : [],
    };
  }

  const host = parseHostProbe(res.stdout);
  const { hostname, os, containerRuntime } = host;

  details.push(
    `SSH connected to ${hostname ?? input.serverAddress} (${os ?? 'unknown OS'}) in ${latencyMs}ms`
  );
  details.push(
    containerRuntime
      ? `Container runtime detected: ${containerRuntime}`
      : 'No docker or podman CLI detected on remote host'
  );

  try {
    await checkWorkspaceAccess(input, host, details);
    return { ok: true, latencyMs, ...host, error: null, details };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { ok: false, latencyMs, ...host, error, details };
  }
}

/** Benri sessions and Autopilot runs are cheap relay reads, so the sidebar refreshes them between full polls. */
const LIVE_SESSIONS_INTERVAL_MS = 2_000;

export class FactoryMonitor {
  private readonly snapshots = new Map<string, ProjectSnapshot>();
  private readonly skillSessions = new Map<
    string,
    {
      updatedAt: string;
      orcaRepoId?: string;
      cli: Map<string, OrcaAgentInfo>;
    }
  >();
  private readonly relayStatuses = new Map<string, RelayStatus>();
  private readonly relayHostCache = new Map<
    string,
    { payload: HostContainersPayload; updatedAt: number; projectUpdatedAt: string }
  >();
  private readonly workspaceActivity = new Map<
    string,
    { fingerprint: string; lastActivityAt: string }
  >();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Map<string, Promise<ProjectSnapshot>>();
  private liveTimer: NodeJS.Timeout | null = null;
  private readonly liveInFlight = new Set<string>();
  private benriSessionsProvider?: (projectId: string) => Promise<BenriSessions>;
  private autopilotRunsProvider?: (projectId: string) => Promise<AutopilotRunsList>;
  private autoRefresh = true;

  private readonly getProjects: () => ProjectConfig[];
  private readonly onUpdate: (snapshot: ProjectSnapshot) => void;
  private readonly onPollState?: (projectId: string, polling: boolean) => void;

  constructor(
    getProjects: () => ProjectConfig[],
    onUpdate: (snapshot: ProjectSnapshot) => void,
    onPollState?: (projectId: string, polling: boolean) => void
  ) {
    this.getProjects = getProjects;
    this.onUpdate = onUpdate;
    this.onPollState = onPollState;
  }

  setBenriSessionsProvider(provider: (projectId: string) => Promise<BenriSessions>): void {
    this.benriSessionsProvider = provider;
  }

  setAutopilotRunsProvider(provider: (projectId: string) => Promise<AutopilotRunsList>): void {
    this.autopilotRunsProvider = provider;
  }

  private sessionsFor(project: ProjectConfig) {
    let sessions = this.skillSessions.get(project.id);
    if (sessions?.updatedAt !== project.updatedAt) {
      sessions = { updatedAt: project.updatedAt, cli: new Map() };
      this.skillSessions.set(project.id, sessions);
    }
    return sessions;
  }

  observeOrcaRepo(project: ProjectConfig, repoId: string): void {
    if (project.repositoryPath) this.sessionsFor(project).orcaRepoId = repoId;
  }

  applyCliAgent(project: ProjectConfig, agent: OrcaAgentInfo): void {
    if (
      !agent.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stampedAgent: OrcaAgentInfo = {
      ...agent,
      updatedAt: agent.updatedAt ?? Date.now() / 1000,
    };
    this.sessionsFor(project).cli.set(agent.worktreeId, stampedAgent);
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const workspaces = current.workspaces.map((ws) =>
      ws.id === stampedAgent.worktreeId
        ? {
            ...ws,
            agents: [...ws.agents.filter((a) => a.kind !== 'cli'), stampedAgent],
            lastActivityAt: new Date().toISOString(),
          }
        : ws
    );
    const next = { ...current, workspaces };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  applyWorkspaceTerminal(project: ProjectConfig, terminal: OrcaTerminalInfo): void {
    if (
      !terminal.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stamped: OrcaTerminalInfo = {
      ...terminal,
      createdAt: terminal.createdAt ?? Date.now() / 1000,
      updatedAt: terminal.updatedAt ?? Date.now() / 1000,
    };
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const workspaces = current.workspaces.map((ws) => {
      if (ws.id !== stamped.worktreeId) return ws;
      const terminals = [...ws.terminals.filter((t) => t.handle !== stamped.handle), stamped];
      const hasAgentTs = latestAgentActivityMs(ws) !== null;
      return {
        ...ws,
        terminals,
        lastActivityAt: hasAgentTs ? ws.lastActivityAt : new Date().toISOString(),
      };
    });
    const next = { ...current, workspaces };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  applyWorkspaceAgent(project: ProjectConfig, agent: OrcaAgentInfo): void {
    if (
      !agent.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stamped: OrcaAgentInfo = {
      ...agent,
      createdAt: agent.createdAt ?? Date.now() / 1000,
      updatedAt: agent.updatedAt ?? Date.now() / 1000,
    };
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const workspaces = current.workspaces.map((ws) => {
      if (ws.id !== stamped.worktreeId) return ws;
      const agents = stamped.sessionId
        ? [...ws.agents.filter((a) => a.sessionId !== stamped.sessionId), stamped]
        : [...ws.agents, stamped];
      return { ...ws, agents, lastActivityAt: new Date().toISOString() };
    });
    const next = { ...current, workspaces };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  applyWorkspaceAutopilot(project: ProjectConfig, run: AutopilotRunInfo): void {
    if (!this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)) {
      return;
    }
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const targetPath = normPath(run.worktreePath);
    const matched = current.workspaces.find(
      (ws) => (run.worktreeId && ws.id === run.worktreeId) || normPath(ws.path) === targetPath
    );
    const linked: AutopilotRunInfo = { ...run, worktreeId: matched?.id ?? run.worktreeId ?? null };
    const existingRuns = (current.autopilotRuns ?? []).filter(
      (item) => item.runId !== linked.runId
    );
    const autopilotRuns = linked.archived ? existingRuns : [linked, ...existingRuns];
    const workspaces = current.workspaces.map((ws) => {
      if (ws.id !== linked.worktreeId) return ws;
      if (linked.archived) {
        return ws.autopilot?.runId === linked.runId ? { ...ws, autopilot: null } : ws;
      }
      return { ...ws, autopilot: linked, lastActivityAt: new Date().toISOString() };
    });
    const next: ProjectSnapshot = { ...current, workspaces, autopilotRuns };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  removeWorkspaceTerminal(project: ProjectConfig, handle: string): void {
    const current = this.snapshots.get(project.id);
    if (!current || !handle) return;
    const workspaces = current.workspaces.map((ws) =>
      ws.terminals.some((t) => t.handle === handle)
        ? { ...ws, terminals: ws.terminals.filter((t) => t.handle !== handle) }
        : ws
    );
    const orphanTerminals = current.orphanTerminals.filter((t) => t.handle !== handle);
    const next = { ...current, workspaces, orphanTerminals };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  applyProjectChat(project: ProjectConfig, agent: OrcaAgentInfo): void {
    if (
      !agent.sessionId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const existing = current.projectChats ?? [];
    const nextChats = [agent, ...existing.filter((item) => item.sessionId !== agent.sessionId)];
    const next = { ...current, projectChats: nextChats };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  removeWorkspaceAgent(project: ProjectConfig, sessionId: string): void {
    const current = this.snapshots.get(project.id);
    if (!current || !sessionId) return;
    const workspaces = current.workspaces.map((ws) =>
      ws.agents.some((a) => a.sessionId === sessionId)
        ? { ...ws, agents: ws.agents.filter((a) => a.sessionId !== sessionId) }
        : ws
    );
    const projectChats = current.projectChats?.filter((chat) => chat.sessionId !== sessionId);
    const next = { ...current, workspaces, ...(projectChats ? { projectChats } : {}) };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  removeWorkspace(project: ProjectConfig, workspaceId: string): void {
    this.workspaceActivity.delete(`${project.id}:${workspaceId}`);
    this.skillSessions.get(project.id)?.cli.delete(workspaceId);
    this.relayHostCache.delete(project.id);
    const current = this.snapshots.get(project.id);
    if (!current || !workspaceId) return;
    const workspaces = current.workspaces.filter((ws) => ws.id !== workspaceId);
    if (workspaces.length === current.workspaces.length) return;
    const projectContainerIds = resolveProjectContainerIds(project, workspaces, current.containers);
    const next = { ...current, workspaces, projectContainerIds };
    this.snapshots.set(project.id, next);
    this.onUpdate(next);
  }

  private stampWorkspaceActivity(
    projectId: string,
    workspaces: ProjectSnapshot['workspaces']
  ): void {
    const nowIso = new Date().toISOString();
    const activeKeys = new Set<string>();

    for (const ws of workspaces) {
      const key = `${projectId}:${ws.id}`;
      activeKeys.add(key);

      const isWorking =
        ws.agents.some((a) => a.state === 'working') ||
        ws.terminals.some((t) => t.agentState === 'working');

      const fingerprint = JSON.stringify({
        a: ws.agents.map((a) => [a.sessionId ?? a.paneKey, a.state, a.lastReply, a.lastPrompt]),
        t: ws.terminals.map((t) => [t.handle, t.status, t.agentState, t.lastReply, t.preview]),
      });

      if (isWorking) {
        this.workspaceActivity.set(key, { fingerprint, lastActivityAt: nowIso });
        ws.lastActivityAt = nowIso;
        continue;
      }

      // Prefer real server-side agent activity timestamps (from Benri sessions or Orca)
      // so idle duration stays accurate across Benri restarts instead of resetting to 0m.
      const realActivityMs = latestWorkspaceTimestampMs(ws);
      if (realActivityMs !== null) {
        const realIso = new Date(realActivityMs).toISOString();
        this.workspaceActivity.set(key, { fingerprint, lastActivityAt: realIso });
        ws.lastActivityAt = realIso;
        continue;
      }

      const prev = this.workspaceActivity.get(key);
      if (!prev || prev.fingerprint !== fingerprint) {
        this.workspaceActivity.set(key, { fingerprint, lastActivityAt: nowIso });
        ws.lastActivityAt = nowIso;
      } else {
        ws.lastActivityAt = prev.lastActivityAt;
      }
    }

    const prefix = `${projectId}:`;
    for (const k of this.workspaceActivity.keys()) {
      if (k.startsWith(prefix) && !activeKeys.has(k)) {
        this.workspaceActivity.delete(k);
      }
    }
  }

  applyRelayStatus(projectId: string, status: RelayStatus): void {
    this.relayStatuses.set(projectId, status);
    const project = this.getProjects().find((p) => p.id === projectId);
    if (project?.sharedRelay && status.state === 'connected') {
      void this.pollProject(project, true).catch(() => {});
    }
    const existing = this.snapshots.get(projectId);
    if (existing) {
      const updated: ProjectSnapshot = { ...existing, relay: status };
      if (status.state !== 'connected' && (existing.relay?.sharedOwner || project?.sharedRelay)) {
        this.relayHostCache.delete(projectId);
        updated.host = null;
        updated.containers = [];
        updated.allPorts = [];
        updated.overallHealth = 'offline';
        updated.workspaces = [];
        updated.orphanTerminals = [];
        updated.autopilotRuns = [];
        updated.connected = false;
        updated.connectionError = status.error ?? 'Waiting for shared relay access.';
      }
      this.snapshots.set(projectId, updated);
      this.onUpdate(updated);
    }
  }

  applyRelayHostContainers(projectId: string, payload: HostContainersPayload): void {
    const project = this.getProjects().find((p) => p.id === projectId);
    if (!project) return;
    this.relayHostCache.set(projectId, {
      payload,
      updatedAt: Date.now(),
      projectUpdatedAt: project.updatedAt,
    });

    const existing = this.snapshots.get(projectId);
    const workspaces = existing ? existing.workspaces.map((w) => ({ ...w })) : [];
    correlateContainersToWorkspaces(workspaces, payload.containers);

    const projectContainerIds = resolveProjectContainerIds(project, workspaces, payload.containers);
    const scopedContainers =
      projectContainerIds !== null
        ? payload.containers.filter((c) => projectContainerIds.includes(c.id))
        : payload.containers;

    const orcaRuntime = existing?.orcaRuntime ?? inactiveOrca();
    const gitWorktrees = existing?.gitWorktrees;

    const overallHealth = computeOverallHealth({
      connected: true,
      containers: scopedContainers,
      containerRuntimeAvailable:
        payload.containerRuntime.available ||
        Boolean(gitWorktrees && !payload.containerRuntime.runtime),
      orcaRuntime,
      gitWorktrees,
    });

    const updated: ProjectSnapshot = {
      projectId,
      fetchedAt: new Date().toISOString(),
      durationMs: existing?.durationMs ?? 0,
      connected: true,
      connectionError: null,
      overallHealth,
      relay: this.relayStatuses.get(projectId) ?? existing?.relay ?? null,
      host: payload.host,
      containerRuntime: payload.containerRuntime,
      containers: payload.containers,
      projectContainerIds,
      gitWorktrees,
      orcaRuntime,
      workspaces,
      autopilotRuns: existing?.autopilotRuns ?? [],
      orphanTerminals: existing?.orphanTerminals ?? [],
      allPorts: existing?.allPorts ?? [],
      warnings: existing?.warnings ?? [],
    };

    this.snapshots.set(projectId, updated);
    this.onUpdate(updated);
  }

  getAllSnapshots(): Record<string, ProjectSnapshot> {
    const out: Record<string, ProjectSnapshot> = {};
    for (const [id, snap] of this.snapshots.entries()) {
      out[id] = snap;
    }
    return out;
  }

  setAutoRefresh(enabled: boolean): boolean {
    this.autoRefresh = enabled;
    if (enabled) {
      this.syncSchedules();
    } else {
      this.clearAllTimers();
    }
    return this.autoRefresh;
  }

  syncSchedules(): void {
    const projects = this.getProjects();
    const activeIds = new Set(projects.map((p) => p.id));
    for (const id of this.skillSessions.keys()) {
      if (!activeIds.has(id)) this.skillSessions.delete(id);
    }

    for (const [id, timer] of this.timers.entries()) {
      if (!activeIds.has(id)) {
        clearTimeout(timer);
        this.timers.delete(id);
        this.snapshots.delete(id);
        this.relayStatuses.delete(id);
        this.relayHostCache.delete(id);
      }
    }

    if (!this.autoRefresh) return;

    for (const project of projects) {
      if (!this.timers.has(project.id) && !this.inFlight.has(project.id)) {
        this.scheduleNext(project.id);
      }
    }
    this.liveTimer ??= setInterval(() => {
      for (const project of this.getProjects()) {
        if (!this.liveInFlight.has(project.id)) void this.refreshLiveSessions(project.id);
      }
    }, LIVE_SESSIONS_INTERVAL_MS);
  }

  private listRelaySessions(projectId: string): Promise<[BenriSessions, AutopilotRunsList]> {
    return Promise.all([
      this.benriSessionsProvider
        ? this.benriSessionsProvider(projectId).catch(() => ({
            ok: false,
            agents: [],
            terminals: [],
          }))
        : Promise.resolve({ ok: false, agents: [], terminals: [] }),
      this.autopilotRunsProvider
        ? this.autopilotRunsProvider(projectId).catch(() => ({ ok: false, runs: [] }))
        : Promise.resolve({ ok: false, runs: [] }),
    ]);
  }

  private async refreshLiveSessions(projectId: string): Promise<void> {
    const base = this.snapshots.get(projectId);
    if (!base?.connected || this.relayStatuses.get(projectId)?.state !== 'connected') return;
    this.liveInFlight.add(projectId);
    try {
      const [sessions, runs] = await this.listRelaySessions(projectId);
      // A poll, launch or removal replaced the snapshot meanwhile. Drop this
      // listing rather than undo that change; the next tick reads again.
      if (
        !this.autoRefresh ||
        this.snapshots.get(projectId) !== base ||
        !this.getProjects().some((p) => p.id === projectId)
      ) {
        return;
      }
      const next = applyLiveSessions(base, sessions, runs);
      if (!next) return;
      this.stampWorkspaceActivity(projectId, next.workspaces);
      this.snapshots.set(projectId, next);
      this.onUpdate(next);
    } finally {
      this.liveInFlight.delete(projectId);
    }
  }

  private scheduleNext(projectId: string): void {
    const existing = this.timers.get(projectId);
    if (existing) clearTimeout(existing);
    if (!this.autoRefresh) return;

    const project = this.getProjects().find((p) => p.id === projectId);
    if (!project) {
      this.timers.delete(projectId);
      return;
    }

    const intervalMs = Math.max(5, project.pollIntervalSec || DEFAULT_POLL_INTERVAL_SEC) * 1000;
    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      const current = this.getProjects().find((p) => p.id === projectId);
      if (current && this.autoRefresh) {
        void this.pollProject(current);
      }
    }, intervalMs);
    this.timers.set(projectId, timer);
  }

  stop(): void {
    this.setAutoRefresh(false);
  }

  private clearAllTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
  }

  async refreshAll(): Promise<Record<string, ProjectSnapshot>> {
    const projects = this.getProjects();
    await Promise.all(projects.map((p) => this.pollProject(p)));
    return this.getAllSnapshots();
  }

  async pollProject(project: ProjectConfig, forceFresh = false): Promise<ProjectSnapshot> {
    const pending = this.inFlight.get(project.id);
    if (pending) {
      if (!forceFresh) return pending;
      // A poll started before a workspace was created may still be reading the old list.
      await pending.catch(() => undefined);
      return this.pollProject(project);
    }
    const poll = this.runPoll(project);
    this.inFlight.set(project.id, poll);
    return poll;
  }

  private hostSnapshot(project: ProjectConfig) {
    // Reuse fresh host/container data pushed by the server-side relay when connected,
    // avoiding redundant SSH + docker stats round-trips.
    const relayStatus = this.relayStatuses.get(project.id) ?? null;
    const relayCache = this.relayHostCache.get(project.id);
    const relayFresh =
      relayStatus?.state === 'connected' &&
      relayCache &&
      relayCache.projectUpdatedAt === project.updatedAt &&
      Date.now() - relayCache.updatedAt <
        Math.max(20000, (project.pollIntervalSec || DEFAULT_POLL_INTERVAL_SEC) * 4000);
    return relayFresh
      ? Promise.resolve({
          connected: true,
          connectionError: null,
          host: relayCache.payload.host,
          containerRuntime: relayCache.payload.containerRuntime,
          containers: relayCache.payload.containers,
        })
      : fetchContainerAndHostSnapshot(project);
  }

  private async runPoll(project: ProjectConfig): Promise<ProjectSnapshot> {
    const pendingTimer = this.timers.get(project.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.timers.delete(project.id);
    }

    this.onPollState?.(project.id, true);
    const start = Date.now();

    try {
      const sessions = this.sessionsFor(project);
      // Read relay sessions after the slower SSH reads so this poll doesn't
      // publish session state older than the live refresh already showed.
      const [dockerRes, [workspaceRes, [benriSessions, autopilotRes]]] = await Promise.all([
        this.hostSnapshot(project),
        fetchWorkspaceSnapshot(project, sessions.orcaRepoId).then(
          async (res) => [res, await this.listRelaySessions(project.id)] as const
        ),
      ]);

      limitSharedSessions(project, workspaceRes);
      for (const ws of workspaceRes.workspaces) {
        const agent = sessions.cli.get(ws.id);
        if (agent && agent.worktreePath === ws.path) ws.agents.push(agent);
      }

      mergeSessions(workspaceRes, benriSessions);
      const autopilotRuns = mergeAutopilotRuns(workspaceRes.workspaces, autopilotRes);
      correlateContainersToWorkspaces(workspaceRes.workspaces, dockerRes.containers);
      this.stampWorkspaceActivity(project.id, workspaceRes.workspaces);
      const projectContainerIds = resolveProjectContainerIds(
        project,
        workspaceRes.workspaces,
        dockerRes.containers
      );
      const scopedContainers =
        projectContainerIds !== null
          ? dockerRes.containers.filter((c) => projectContainerIds.includes(c.id))
          : dockerRes.containers;

      const connected =
        dockerRes.connected ||
        workspaceRes.orcaRuntime.running ||
        workspaceRes.gitWorktrees?.error === null;
      const overallHealth = computeOverallHealth({
        connected,
        containers: scopedContainers,
        containerRuntimeAvailable:
          dockerRes.containerRuntime.available ||
          Boolean(workspaceRes.gitWorktrees && !dockerRes.containerRuntime.runtime),
        orcaRuntime: workspaceRes.orcaRuntime,
        gitWorktrees: workspaceRes.gitWorktrees,
      });

      const snapshot: ProjectSnapshot = {
        projectId: project.id,
        fetchedAt: new Date().toISOString(),
        durationMs: Date.now() - start,
        connected,
        connectionError: dockerRes.connectionError,
        overallHealth,
        relay: this.relayStatuses.get(project.id) ?? null,
        host: dockerRes.host,
        containerRuntime: dockerRes.containerRuntime,
        containers: dockerRes.containers,
        projectContainerIds,
        autopilotRuns,
        ...workspaceRes,
      };

      if (
        !this.getProjects().some(
          (current) => current.id === project.id && current.updatedAt === project.updatedAt
        )
      )
        return snapshot;
      // An SSH poll may have completed after a member lost their grant.
      if (project.sharedRelay && snapshot.relay?.state !== 'connected' && snapshot.connected)
        return snapshot;
      this.snapshots.set(project.id, snapshot);
      this.onUpdate(snapshot);
      return snapshot;
    } finally {
      this.inFlight.delete(project.id);
      this.onPollState?.(project.id, false);
      if (this.autoRefresh) {
        this.scheduleNext(project.id);
      }
    }
  }
}
