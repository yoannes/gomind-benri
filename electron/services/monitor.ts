import type { AutopilotRunInfo } from '../../src/shared/autopilot';
import type {
  AgentInfo,
  ConnectionTestResult,
  ContainerInfo,
  ProjectConfig,
  ProjectInput,
  ProjectOverallHealth,
  ProjectSnapshot,
  RelayStatus,
  TerminalInfo,
} from '../../src/shared/types';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../src/shared/types';
import { fetchContainerAndHostSnapshot } from './docker';
import { inspectGitRepository } from './git-worktrees';
import type { HostContainersPayload } from './relay-manager';
import {
  type AutopilotRunsList,
  applyLiveSessions,
  type BenriSessions,
  mergeAutopilotRuns,
  mergeSessions,
  normPath,
} from './session-merge';
import { sharedRelayFailure } from './shared-relay-start';
import { projectSnapshotScopeKey, type SnapshotCache } from './snapshot-cache';
import { execRemote } from './ssh';
import {
  correlateContainersToWorkspaces,
  resolveProjectContainerIds,
} from './workspace-containers';

export function computeOverallHealth(params: {
  connected: boolean;
  containers: ContainerInfo[];
  containerRuntimeAvailable: boolean;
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
  const workspaceAvailable = params.gitWorktrees?.error === null;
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

type WorkspaceSnapshot = Pick<
  ProjectSnapshot,
  'workspaces' | 'gitWorktrees' | 'allPorts' | 'orphanTerminals' | 'warnings'
>;

async function fetchWorkspaceSnapshot(project: ProjectConfig): Promise<WorkspaceSnapshot> {
  const empty = { orphanTerminals: [], allPorts: [], warnings: [] };
  try {
    if (!project.repositoryPath) throw new Error('Set a repository path in Settings → Workspaces.');
    const git = await inspectGitRepository(project, project.repositoryPath);
    return { ...empty, workspaces: git.workspaces, gitWorktrees: { error: null } };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { ...empty, workspaces: [], gitWorktrees: { error } };
  }
}

function parseHostProbe(stdout: string) {
  let hostname: string | null = null;
  let os: string | null = null;
  let containerRuntime: 'docker' | 'podman' | null = null;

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
    }
  }
  return { hostname, os, containerRuntime };
}

async function checkWorkspaceAccess(input: ProjectInput, details: string[]) {
  if (!input.repositoryPath) {
    details.push('Enter a repository path to test Git access.');
  } else {
    const git = await inspectGitRepository(input, input.repositoryPath);
    const count = git.workspaces.length;
    details.push(`Git found ${count} worktree${count === 1 ? '' : 's'} at ${git.root}.`);
  }
}

export async function testProjectConnection(input: ProjectInput): Promise<ConnectionTestResult> {
  const start = Date.now();
  const details: string[] = [];

  const testScript = `
printf 'HOST=%s\\n' "$(hostname 2>/dev/null || echo unknown)"
printf 'OS=%s\\n' "$(uname -s 2>/dev/null || echo unknown)"
if command -v docker >/dev/null 2>&1; then printf 'RT=docker\\n'; elif command -v podman >/dev/null 2>&1; then printf 'RT=podman\\n'; else printf 'RT=none\\n'; fi
`.trim();

  const res = await execRemote(input, testScript, 15000);
  const latencyMs = Date.now() - start;

  if (!res.ok) {
    const sharedError = input.sharedRelay
      ? sharedRelayFailure(input, res.exitCode, res.stderr).error
      : null;
    return {
      ok: false,
      latencyMs,
      hostname: null,
      os: null,
      containerRuntime: null,
      error: sharedError ?? res.error ?? 'Failed to reach remote server',
      details: !sharedError && res.stderr ? [res.stderr.trim()] : [],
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
    await checkWorkspaceAccess(input, details);
    return { ok: true, latencyMs, ...host, error: null, details };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { ok: false, latencyMs, ...host, error, details };
  }
}

/** Benri sessions and Autopilot runs are cheap relay reads, so the sidebar refreshes them between full polls. */
const LIVE_SESSIONS_INTERVAL_MS = 2_000;

// The relay handshake is authoritative for shared access, even if an
// independent SSH command succeeds. Never reuse data from a previous grant.
function sharedConnectionSnapshot(projectId: string, relay: RelayStatus | null): ProjectSnapshot {
  const failed = relay?.error || relay?.state === 'disconnected' || relay?.state === 'error';
  return {
    projectId,
    fetchedAt: new Date().toISOString(),
    durationMs: 0,
    connected: false,
    connectionError: relay?.error ?? null,
    overallHealth: failed ? 'offline' : 'loading',
    relay,
    host: null,
    containerRuntime: { available: false, runtime: null, error: null },
    containers: [],
    projectContainerIds: [],
    workspaces: [],
    orphanTerminals: [],
    autopilotRuns: [],
    projectChats: [],
    allPorts: [],
    warnings: [],
  };
}

function hasPreservedSnapshotData(
  snapshot: ProjectSnapshot | undefined
): snapshot is ProjectSnapshot {
  return Boolean(snapshot && (snapshot.connected || snapshot.stale));
}

export interface FactoryMonitorOptions {
  cache?: SnapshotCache;
  getOwnerUserId?: (projectId: string) => string | null;
}

export class FactoryMonitor {
  private readonly snapshots = new Map<string, ProjectSnapshot>();
  private readonly snapshotScope = new Map<string, string>();
  private readonly sharedOwners = new Map<string, string>();
  private readonly skillSessions = new Map<
    string,
    {
      updatedAt: string;
      cli: Map<string, AgentInfo>;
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
  private readonly snapshotRevision = new Map<string, number>();
  private liveTimer: NodeJS.Timeout | null = null;
  private readonly liveInFlight = new Set<string>();
  private benriSessionsProvider?: (projectId: string) => Promise<BenriSessions>;
  private autopilotRunsProvider?: (projectId: string) => Promise<AutopilotRunsList>;
  private autoRefresh = true;

  private readonly getProjects: () => ProjectConfig[];
  private readonly onUpdate: (snapshot: ProjectSnapshot) => void;
  private readonly onPollState?: (projectId: string, polling: boolean) => void;
  private readonly cache?: SnapshotCache;
  private readonly getOwnerUserId?: (projectId: string) => string | null;

  constructor(
    getProjects: () => ProjectConfig[],
    onUpdate: (snapshot: ProjectSnapshot) => void,
    onPollState?: (projectId: string, polling: boolean) => void,
    options?: FactoryMonitorOptions
  ) {
    this.getProjects = getProjects;
    this.onUpdate = onUpdate;
    this.onPollState = onPollState;
    this.cache = options?.cache;
    this.getOwnerUserId = options?.getOwnerUserId;
  }

  private scopeKeyFor(project: ProjectConfig): string {
    return projectSnapshotScopeKey(project, this.getOwnerUserId?.(project.id) ?? null);
  }

  private persistSnapshot(project: ProjectConfig, snapshot: ProjectSnapshot): void {
    if (!this.cache || project.sharedRelay || !snapshot.connected || snapshot.stale) return;
    const scope = this.scopeKeyFor(project);
    this.snapshotScope.set(project.id, scope);
    this.cache.saveProjectSnapshot(project.id, scope, snapshot);
  }

  hydrateFromCache(): void {
    if (!this.cache) return;
    const projects = this.getProjects();
    this.cache.prune(projects.map((p) => p.id));
    for (const project of projects) {
      if (project.sharedRelay || this.snapshots.has(project.id)) continue;
      const scope = this.scopeKeyFor(project);
      const cached = this.cache.loadProjectSnapshot(project.id, scope);
      if (!cached) continue;
      this.snapshotScope.set(project.id, scope);
      this.snapshots.set(project.id, cached);
    }
  }

  onProjectOwnerChanged(projectId: string): void {
    const project = this.getProjects().find((p) => p.id === projectId);
    if (!project || project.sharedRelay) return;
    const nextScope = this.scopeKeyFor(project);
    const prevScope = this.snapshotScope.get(projectId);
    if (!prevScope || prevScope === nextScope) return;
    this.snapshotScope.delete(projectId);
    this.cache?.deleteProjectSnapshot(projectId);
    this.snapshotRevision.set(projectId, (this.snapshotRevision.get(projectId) ?? 0) + 1);
    const current = this.snapshots.get(projectId);
    if (current && !current.connected) {
      this.snapshots.delete(projectId);
    }
    if (this.autoRefresh) void this.pollProject(project, true).catch(() => {});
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

  private commitMutation(projectId: string, next: ProjectSnapshot): void {
    this.snapshotRevision.set(projectId, (this.snapshotRevision.get(projectId) ?? 0) + 1);
    this.snapshots.set(projectId, next);
    if (next.connected && !next.stale) {
      const project = this.getProjects().find((p) => p.id === projectId);
      if (project) this.persistSnapshot(project, next);
    }
    this.onUpdate(next);
  }

  applyCliAgent(project: ProjectConfig, agent: AgentInfo): void {
    if (
      !agent.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stampedAgent: AgentInfo = {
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
    this.commitMutation(project.id, { ...current, workspaces });
  }

  applyWorkspaceTerminal(project: ProjectConfig, terminal: TerminalInfo): void {
    if (
      !terminal.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stamped: TerminalInfo = {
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
    this.commitMutation(project.id, { ...current, workspaces });
  }

  applyWorkspaceAgent(project: ProjectConfig, agent: AgentInfo): void {
    if (
      !agent.worktreeId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const stamped: AgentInfo = {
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
    this.commitMutation(project.id, { ...current, workspaces });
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
    this.commitMutation(project.id, next);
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
    this.commitMutation(project.id, { ...current, workspaces, orphanTerminals });
  }

  applyProjectChat(project: ProjectConfig, agent: AgentInfo): void {
    if (
      !agent.sessionId ||
      !this.getProjects().some((p) => p.id === project.id && p.updatedAt === project.updatedAt)
    )
      return;
    const current = this.snapshots.get(project.id);
    if (!current) return;
    const existing = current.projectChats ?? [];
    const nextChats = [agent, ...existing.filter((item) => item.sessionId !== agent.sessionId)];
    this.commitMutation(project.id, { ...current, projectChats: nextChats });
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
    this.commitMutation(project.id, {
      ...current,
      workspaces,
      ...(projectChats ? { projectChats } : {}),
    });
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
    this.commitMutation(project.id, { ...current, workspaces, projectContainerIds });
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

      // Prefer real server-side agent activity timestamps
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

  private applySharedRelayStatus(
    project: ProjectConfig,
    status: RelayStatus,
    existing: ProjectSnapshot | undefined
  ): void {
    this.relayHostCache.delete(project.id);
    this.skillSessions.delete(project.id);
    const sameScope = this.snapshotScope.get(project.id) === this.scopeKeyFor(project);
    const canPreserve = Boolean(
      project.sharedRelay && sameScope && hasPreservedSnapshotData(existing)
    );
    if (project.sharedRelay && status.state === 'connected' && status.sharedOwner) {
      const sameOwner = this.sharedOwners.get(project.id) === status.sharedOwner;
      this.sharedOwners.set(project.id, status.sharedOwner);
      const next =
        canPreserve && sameOwner && existing
          ? {
              ...existing,
              connected: false,
              stale: true,
              connectionError: null,
              overallHealth: 'loading' as const,
              relay: status,
            }
          : sharedConnectionSnapshot(project.id, status);
      this.commitMutation(project.id, next);
      void this.pollProject(project, true).catch(() => {});
      return;
    }
    if (
      canPreserve &&
      existing &&
      status.state === 'reconnecting' &&
      status.sharedFailure !== 'access' &&
      this.sharedOwners.has(project.id)
    ) {
      this.commitMutation(project.id, {
        ...existing,
        connected: false,
        stale: true,
        connectionError: status.error ?? existing.connectionError,
        overallHealth: 'offline',
        relay: status,
      });
      return;
    }
    this.sharedOwners.delete(project.id);
    this.snapshotScope.delete(project.id);
    this.commitMutation(project.id, sharedConnectionSnapshot(project.id, status));
  }

  applyRelayStatus(projectId: string, status: RelayStatus): void {
    const project = this.getProjects().find((p) => p.id === projectId);
    if (!project) return;
    this.relayStatuses.set(projectId, status);
    const existing = this.snapshots.get(projectId);
    if (project.sharedRelay || existing?.relay?.sharedOwner) {
      this.applySharedRelayStatus(project, status, existing);
      return;
    }
    if (existing) {
      const updated: ProjectSnapshot = { ...existing, relay: status };
      this.snapshots.set(projectId, updated);
      this.onUpdate(updated);
    }
  }

  private sharedAccessReady(projectId: string): boolean {
    const relay = this.relayStatuses.get(projectId);
    return relay?.state === 'connected' && !!relay.sharedOwner;
  }

  applyRelayHostContainers(projectId: string, payload: HostContainersPayload): void {
    const project = this.getProjects().find((p) => p.id === projectId);
    if (!project || (project.sharedRelay && !this.sharedAccessReady(projectId))) return;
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

    const gitWorktrees = existing?.gitWorktrees;

    const overallHealth = computeOverallHealth({
      connected: true,
      containers: scopedContainers,
      containerRuntimeAvailable:
        payload.containerRuntime.available ||
        Boolean(gitWorktrees && !payload.containerRuntime.runtime),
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
      workspaces,
      autopilotRuns: existing?.autopilotRuns ?? [],
      projectChats: existing?.projectChats ?? [],
      orphanTerminals: existing?.orphanTerminals ?? [],
      allPorts: existing?.allPorts ?? [],
      warnings: existing?.warnings ?? [],
    };

    this.snapshotScope.set(projectId, this.scopeKeyFor(project));
    this.snapshots.set(projectId, updated);
    if (existing?.connected) this.persistSnapshot(project, updated);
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

  private pruneRemovedProject(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.skillSessions.delete(id);
    this.snapshotRevision.delete(id);
    this.snapshots.delete(id);
    this.snapshotScope.delete(id);
    this.sharedOwners.delete(id);
    this.relayStatuses.delete(id);
    this.relayHostCache.delete(id);
    this.cache?.deleteProject(id);
    const prefix = `${id}:`;
    for (const key of this.workspaceActivity.keys()) {
      if (key.startsWith(prefix)) this.workspaceActivity.delete(key);
    }
  }

  private invalidateChangedProjectScope(project: ProjectConfig): void {
    const prevScope = this.snapshotScope.get(project.id);
    const nextScope = this.scopeKeyFor(project);
    if (project.sharedRelay) this.cache?.deleteProjectSnapshot(project.id);
    if (!prevScope || prevScope === nextScope) return;
    this.snapshotScope.delete(project.id);
    this.sharedOwners.delete(project.id);
    this.relayHostCache.delete(project.id);
    this.snapshots.delete(project.id);
    this.cache?.deleteProjectSnapshot(project.id);
    this.snapshotRevision.set(project.id, (this.snapshotRevision.get(project.id) ?? 0) + 1);
  }

  syncSchedules(): void {
    const projects = this.getProjects();
    const activeIds = new Set(projects.map((p) => p.id));
    const trackedIds = new Set([
      ...this.skillSessions.keys(),
      ...this.snapshotRevision.keys(),
      ...this.timers.keys(),
      ...this.snapshots.keys(),
      ...this.snapshotScope.keys(),
    ]);
    for (const id of trackedIds) {
      if (!activeIds.has(id)) this.pruneRemovedProject(id);
    }
    for (const project of projects) this.invalidateChangedProjectScope(project);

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
      const project = this.getProjects().find((p) => p.id === projectId);
      if (project) this.persistSnapshot(project, next);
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
    this.cache?.flush();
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
    // Shared startup already schedules a fresh poll on authenticated hello.
    // Racing it can delay the first usable poll behind two stale SSH reads.
    if (project.sharedRelay && !this.sharedAccessReady(project.id)) {
      return (
        this.snapshots.get(project.id) ??
        sharedConnectionSnapshot(project.id, this.relayStatuses.get(project.id) ?? null)
      );
    }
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

  private buildPollSnapshot(params: {
    project: ProjectConfig;
    connected: boolean;
    overallHealth: ProjectOverallHealth;
    durationMs: number;
    dockerRes: Awaited<ReturnType<FactoryMonitor['hostSnapshot']>>;
    workspaceRes: WorkspaceSnapshot;
    projectContainerIds: string[] | null;
    autopilotRuns: AutopilotRunInfo[];
  }): ProjectSnapshot {
    const { project, connected, overallHealth, durationMs, dockerRes, workspaceRes } = params;
    const relay = this.relayStatuses.get(project.id) ?? null;
    if (!connected) {
      const previous = this.snapshots.get(project.id);
      const sameScope = this.snapshotScope.get(project.id) === this.scopeKeyFor(project);
      if (sameScope && hasPreservedSnapshotData(previous)) {
        return {
          ...previous,
          projectId: project.id,
          durationMs,
          connected: false,
          stale: true,
          connectionError: dockerRes.connectionError ?? workspaceRes.gitWorktrees?.error ?? null,
          overallHealth: 'offline',
          relay: relay ?? previous.relay ?? null,
        };
      }
    }
    return {
      projectId: project.id,
      fetchedAt: new Date().toISOString(),
      durationMs,
      connected,
      connectionError: dockerRes.connectionError,
      overallHealth,
      relay,
      host: dockerRes.host,
      containerRuntime: dockerRes.containerRuntime,
      containers: dockerRes.containers,
      projectContainerIds: params.projectContainerIds,
      autopilotRuns: params.autopilotRuns,
      ...workspaceRes,
    };
  }

  private canPublishPoll(
    project: ProjectConfig,
    snapshot: ProjectSnapshot,
    revision: number
  ): boolean {
    if (
      !this.getProjects().some(
        (current) => current.id === project.id && current.updatedAt === project.updatedAt
      )
    )
      return false;
    // An SSH poll may have completed after a member lost their grant.
    if (project.sharedRelay && snapshot.relay?.state !== 'connected' && snapshot.connected)
      return false;
    // A local launch, close or workspace removal updated the snapshot while
    // this poll was reading older state; keep the mutation instead of reverting it.
    return (this.snapshotRevision.get(project.id) ?? 0) === revision;
  }

  private async runPoll(project: ProjectConfig): Promise<ProjectSnapshot> {
    const pendingTimer = this.timers.get(project.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.timers.delete(project.id);
    }

    this.onPollState?.(project.id, true);
    const start = Date.now();
    const revision = this.snapshotRevision.get(project.id) ?? 0;

    try {
      const sessions = this.sessionsFor(project);
      // Read relay sessions after the slower SSH reads so this poll doesn't
      // publish session state older than the live refresh already showed.
      const [dockerRes, [workspaceRes, [benriSessions, autopilotRes]]] = await Promise.all([
        this.hostSnapshot(project),
        fetchWorkspaceSnapshot(project).then(
          async (res) => [res, await this.listRelaySessions(project.id)] as const
        ),
      ]);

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

      const connected = dockerRes.connected || workspaceRes.gitWorktrees?.error === null;
      const overallHealth = computeOverallHealth({
        connected,
        containers: scopedContainers,
        containerRuntimeAvailable:
          dockerRes.containerRuntime.available ||
          Boolean(workspaceRes.gitWorktrees && !dockerRes.containerRuntime.runtime),
        gitWorktrees: workspaceRes.gitWorktrees,
      });

      const snapshot = this.buildPollSnapshot({
        project,
        connected,
        overallHealth,
        durationMs: Date.now() - start,
        dockerRes,
        workspaceRes,
        projectContainerIds,
        autopilotRuns,
      });

      if (!this.canPublishPoll(project, snapshot, revision)) {
        return this.snapshots.get(project.id) ?? snapshot;
      }
      if (snapshot.connected) {
        this.snapshotScope.set(project.id, this.scopeKeyFor(project));
      }
      this.snapshots.set(project.id, snapshot);
      this.persistSnapshot(project, snapshot);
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
