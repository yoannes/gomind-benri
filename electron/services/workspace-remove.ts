import type {
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProjectSnapshot,
  WorkspaceRemoveRequest,
  WorkspaceRemoveResult,
} from '../../src/shared/types';
import { inspectGitRepository, removeGitWorktree } from './git-worktrees';
import type { FactoryMonitor } from './monitor';
import { listOrcaRepos, listRepoWorktrees } from './orca';
import { extractRepoIdFromWorktreeId } from './orca-values';
import { removeOrcaWorktree } from './orca-worktree-remove';
import { isBenriAgentId, isBenriTerminalHandle, type RelayManager } from './relay-manager';

function normPath(p: string | null | undefined): string {
  return (p ?? '').trim().replace(/\/+$/, '');
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isOptionalBool(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function validateRequest(request: unknown): WorkspaceRemoveRequest | WorkspaceRemoveResult {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return { ok: false, code: 'invalid_request', error: 'Invalid workspace removal request.' };
  }
  const raw = request as Record<string, unknown>;
  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : '';
  const workspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId.trim() : '';
  if (!projectId || !workspaceId) {
    return { ok: false, code: 'invalid_request', error: 'Select a project and workspace first.' };
  }
  if (
    !isOptionalBool(raw.force) ||
    !isOptionalBool(raw.deleteBranch) ||
    !isOptionalBool(raw.runHooks) ||
    !isOptionalBool(raw.allowFailedArchiveHook)
  ) {
    return { ok: false, code: 'invalid_request', error: 'Invalid workspace removal options.' };
  }
  if (raw.allowFailedArchiveHook && !raw.runHooks) {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'Allowing a failed archive hook requires running archive hooks.',
    };
  }
  return {
    projectId,
    workspaceId,
    force: raw.force,
    deleteBranch: raw.deleteBranch,
    runHooks: raw.runHooks,
    allowFailedArchiveHook: raw.allowFailedArchiveHook,
  };
}

function isProtectedRoot(project: ProjectConfig, ws: OrcaWorkspaceInfo): boolean {
  if (ws.isMainWorktree) return true;
  const configuredRoot = normPath(project.repositoryPath || project.orcaRepoPath);
  const wsPath = normPath(ws.path);
  return Boolean(configuredRoot && wsPath && wsPath === configuredRoot);
}

function joinWarnings(...parts: Array<string | null | undefined>): string | undefined {
  const nonEmpty = parts.map((p) => p?.trim()).filter((p): p is string => Boolean(p));
  return nonEmpty.length > 0 ? nonEmpty.join(' ') : undefined;
}

type MonitorDeps = Pick<FactoryMonitor, 'pollProject' | 'removeWorkspace'>;
type RelayDeps = Partial<
  Pick<
    RelayManager,
    | 'jobsBusy'
    | 'sharedEvent'
    | 'isConnected'
    | 'listBenriSessions'
    | 'archiveBenriSession'
    | 'listAutopilotRuns'
    | 'archiveAutopilotRun'
  >
>;

export class WorkspaceRemoveService {
  private readonly inFlight = new Set<string>();
  private readonly getProject: (id: string) => ProjectConfig | undefined;
  private readonly monitor: MonitorDeps;
  private readonly relay?: RelayDeps;

  constructor(
    getProject: (id: string) => ProjectConfig | undefined,
    monitor: MonitorDeps,
    relay?: RelayDeps
  ) {
    this.getProject = getProject;
    this.monitor = monitor;
    this.relay = relay;
  }

  async remove(rawRequest: WorkspaceRemoveRequest): Promise<WorkspaceRemoveResult> {
    const parsed = validateRequest(rawRequest);
    if ('ok' in parsed) return parsed;

    const project = this.getProject(parsed.projectId);
    if (!project) return { ok: false, code: 'not_found', error: 'Project not found.' };
    if (project.orcaMode === 'local-environment' && !project.orcaEnvironment?.trim()) {
      return {
        ok: false,
        code: 'provider_unavailable',
        error: 'Select a paired Orca environment in project settings.',
      };
    }

    const key = JSON.stringify([project.id, parsed.workspaceId]);
    if (this.inFlight.has(key)) {
      return { ok: false, code: 'busy', error: 'This workspace is already being removed.' };
    }
    this.inFlight.add(key);
    try {
      return await this.run(project, parsed);
    } catch (err) {
      return { ok: false, code: 'failed', error: message(err) };
    } finally {
      this.inFlight.delete(key);
    }
  }

  private settingsChanged(project: ProjectConfig): boolean {
    return this.getProject(project.id)?.updatedAt !== project.updatedAt;
  }

  private async run(
    project: ProjectConfig,
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult> {
    const snapshot = await this.monitor.pollProject(project, true);
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    const ws = snapshot.workspaces.find((item) => item.id === request.workspaceId);
    if (!ws?.path) {
      return {
        ok: false,
        code: 'not_found',
        error: 'Workspace not found. It may already have been removed.',
      };
    }
    if (isProtectedRoot(project, ws)) {
      return {
        ok: false,
        code: 'root_protected',
        error: 'The main repository checkout cannot be removed.',
      };
    }
    return this.removeCheckedWorkspace(project, snapshot, { ...ws, path: ws.path }, request);
  }

  private async removeCheckedWorkspace(
    project: ProjectConfig,
    snapshot: ProjectSnapshot,
    ws: OrcaWorkspaceInfo & { path: string },
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult> {
    if (this.relay?.jobsBusy && (await this.relay.jobsBusy(project, ws.path))) {
      return {
        ok: false,
        code: 'busy',
        error: 'Confirm all Benri jobs have stopped before removing this workspace.',
      };
    }
    if (
      ws.autopilot?.status === 'running' ||
      (this.relay?.listAutopilotRuns && (await this.hasRunningAutopilot(project, ws)))
    ) {
      return {
        ok: false,
        code: 'busy',
        error: 'Stop the running Autopilot flow before removing this workspace.',
      };
    }

    if (project.sharedRelay && !(await this.relay?.sharedEvent?.(project, ws.path, 'archiving'))) {
      return {
        ok: false,
        code: 'busy',
        error:
          'Cannot confirm this workspace is idle. Check shared activity and ask teammates to close running sessions.',
      };
    }
    if (this.settingsChanged(project))
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    const outcome =
      ws.kind === 'git-worktree'
        ? await this.removeGitWorkspace(project, ws, request)
        : await this.removeOrcaWorkspace(project, snapshot, ws, request);

    const finalized = await this.reconcileOutcome(project, ws, outcome);
    if (project.sharedRelay)
      await this.relay?.sharedEvent?.(
        project,
        ws.path,
        finalized.ok ? 'archived' : 'archiveFailed'
      );
    if (!finalized.ok) return finalized;

    const sessionWarning = await this.archiveWorkspaceBenriSessions(project, ws);
    await this.archiveWorkspaceAutopilotRuns(project, ws);
    this.monitor.removeWorkspace(project, ws.id);
    void this.monitor.pollProject(project, true).catch(() => {});

    const warning = joinWarnings(finalized.warning, sessionWarning);
    return {
      ...finalized,
      ...(warning ? { warning } : {}),
    };
  }

  private async removeOrcaWorkspace(
    project: ProjectConfig,
    snapshot: ProjectSnapshot,
    ws: OrcaWorkspaceInfo,
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult> {
    if (!snapshot.orcaRuntime.running) {
      return {
        ok: false,
        code: 'provider_unavailable',
        error: 'Orca runtime is not available for this project.',
      };
    }
    if (project.orcaRepoId) {
      const wsRepoId = ws.repoId ?? extractRepoIdFromWorktreeId(ws.id);
      if (wsRepoId && wsRepoId !== project.orcaRepoId) {
        return {
          ok: false,
          code: 'not_found',
          error: 'Workspace does not belong to the selected Orca project.',
        };
      }
    }
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    return removeOrcaWorktree(project, ws, {
      force: request.force,
      deleteBranch: request.deleteBranch,
      runHooks: request.runHooks,
      allowFailedArchiveHook: request.allowFailedArchiveHook,
    });
  }

  private async resolveGitRoot(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo
  ): Promise<string | null> {
    if (project.repositoryPath) return project.repositoryPath;
    if (project.orcaRepoPath && (!ws.repoId || ws.repoId === project.orcaRepoId)) {
      return project.orcaRepoPath;
    }
    if (!ws.repoId) return null;
    const { repos } = await listOrcaRepos(project);
    const match = repos.find((repo) => repo.kind === 'git' && repo.id === ws.repoId);
    return match?.path || null;
  }

  private async findTrackedOrcaWorktree(
    project: ProjectConfig,
    root: string,
    targetPath: string
  ): Promise<{ ok: true; worktreeId: string | null } | { ok: false; error: string }> {
    const { repos, error } = await listOrcaRepos(project);
    if (error) return { ok: false, error };
    const normRoot = normPath(root);
    const configured = normPath(project.repositoryPath);
    const match = repos.find((repo) => {
      if (repo.kind !== 'git') return false;
      const candidate = normPath(repo.path);
      return candidate === normRoot || (Boolean(configured) && candidate === configured);
    });
    if (!match) return { ok: true, worktreeId: null };
    try {
      const worktrees = await listRepoWorktrees(project, match.id);
      const found = worktrees.find((item) => normPath(item.path) === normPath(targetPath));
      return { ok: true, worktreeId: found?.id ?? null };
    } catch (err) {
      return { ok: false, error: message(err) };
    }
  }

  private async removeGitWorkspace(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo,
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult> {
    const root = await this.resolveGitRoot(project, ws);
    if (!root) {
      return {
        ok: false,
        code: 'provider_unavailable',
        error: 'Set a repository path in Settings → Workspaces to remove Git worktrees.',
      };
    }
    const git = await inspectGitRepository(project, root, ws.repoId ?? undefined);
    const current = git.workspaces.find((item) => normPath(item.path) === normPath(ws.path));
    if (!current) {
      return {
        ok: false,
        code: 'not_found',
        error: 'Git worktree was not found in this repository.',
      };
    }
    if (current.isMainWorktree || normPath(current.path) === normPath(git.root)) {
      return {
        ok: false,
        code: 'root_protected',
        error: 'The main repository checkout cannot be removed.',
      };
    }
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    if (project.repositoryPath && git.hasOrcaConfig) {
      const delegated = await this.tryRemoveViaOrca(project, git.root, current, request);
      if (delegated) return delegated;
    }
    return removeGitWorktree(project, git.root, current.path, {
      force: request.force,
      deleteBranch: request.deleteBranch,
      branch: current.branch,
    });
  }

  private async tryRemoveViaOrca(
    project: ProjectConfig,
    gitRoot: string,
    current: OrcaWorkspaceInfo,
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult | null> {
    const tracked = await this.findTrackedOrcaWorktree(project, gitRoot, current.path);
    if (!tracked.ok) {
      if (!request.runHooks) return null;
      return {
        ok: false,
        code: 'provider_unavailable',
        error: `This repository has orca.yaml and archive hooks are enabled, but Orca is unavailable (${tracked.error}). Start Orca or uncheck Run archive hooks to remove via Git directly.`,
      };
    }
    if (!tracked.worktreeId) return null;
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    return removeOrcaWorktree(
      project,
      { id: tracked.worktreeId, kind: 'worktree', path: current.path },
      {
        force: request.force,
        deleteBranch: request.deleteBranch,
        runHooks: request.runHooks,
        allowFailedArchiveHook: request.allowFailedArchiveHook,
      }
    );
  }

  /** Never repeat an unconfirmed removal; check live state once instead. */
  private async reconcileOutcome(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo,
    outcome: WorkspaceRemoveResult
  ): Promise<WorkspaceRemoveResult> {
    if (outcome.ok || outcome.code !== 'unconfirmed') return outcome;
    const verified = await this.monitor.pollProject(project, true).catch(() => null);
    if (!verified?.connected) return outcome;
    const listReliable =
      ws.kind === 'git-worktree'
        ? verified.gitWorktrees?.error === null || verified.orcaRuntime.running
        : (verified.orcaRuntime.worktreeListAvailable ?? verified.orcaRuntime.running);
    if (!listReliable) return outcome;

    const targetPath = normPath(ws.path);
    const stillExists = verified.workspaces.some(
      (item) => item.id === ws.id || (Boolean(targetPath) && normPath(item.path) === targetPath)
    );
    if (stillExists) return outcome;
    return {
      ok: true,
      warning:
        'The workspace disappeared, though removal confirmation was lost. Check Git branches and containers.',
    };
  }

  private async archiveWorkspaceBenriSessions(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo
  ): Promise<string | null> {
    const archive = this.relay?.archiveBenriSession;
    const targetPath = normPath(ws.path);
    if (!archive || !targetPath) return null;

    const listed =
      this.relay?.listBenriSessions && this.relay.isConnected?.(project.id) !== false
        ? await this.relay.listBenriSessions(project.id).catch(() => null)
        : null;
    const { ownedIds, skippedReadOnly } = collectWorkspaceBenriSessions(ws, listed, targetPath);

    let failedCount = 0;
    for (const id of ownedIds) {
      const res = await archive.call(this.relay, project.id, id).catch(() => ({ ok: false }));
      if (!res.ok) failedCount += 1;
    }
    return formatSessionArchiveWarning(failedCount, skippedReadOnly);
  }

  private async hasRunningAutopilot(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo
  ): Promise<boolean> {
    if (ws.autopilot?.status === 'running') return true;
    const listRuns = this.relay?.listAutopilotRuns;
    if (!listRuns || this.relay?.isConnected?.(project.id) === false) return false;
    const targetPath = normPath(ws.path);
    const listed = await listRuns.call(this.relay, project.id).catch(() => null);
    if (!listed?.ok) return false;
    return listed.runs.some(
      (run) =>
        !run.archived && run.status === 'running' && normPath(run.worktreePath) === targetPath
    );
  }

  private async archiveWorkspaceAutopilotRuns(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo
  ): Promise<void> {
    const listRuns = this.relay?.listAutopilotRuns;
    const archiveRun = this.relay?.archiveAutopilotRun;
    if (!listRuns || !archiveRun || this.relay?.isConnected?.(project.id) === false) return;
    const targetPath = normPath(ws.path);
    const listed = await listRuns.call(this.relay, project.id).catch(() => null);
    if (!listed?.ok) return;
    for (const run of listed.runs) {
      if (run.archived || run.readOnly || run.status === 'running') continue;
      if (normPath(run.worktreePath) !== targetPath) continue;
      await archiveRun.call(this.relay, project.id, run.runId).catch(() => {});
    }
  }
}

interface ListedSessions {
  ok: boolean;
  terminals: OrcaWorkspaceInfo['terminals'];
  agents: OrcaWorkspaceInfo['agents'];
}

function addSessionCandidate(
  ownedIds: Set<string>,
  readOnlyIds: Set<string>,
  id: string | null | undefined,
  readOnly?: boolean,
  archived?: boolean
) {
  if (!id || archived) return;
  if (readOnly) readOnlyIds.add(id);
  else ownedIds.add(id);
}

function collectFromWorkspace(
  ws: OrcaWorkspaceInfo,
  ownedIds: Set<string>,
  readOnlyIds: Set<string>
) {
  for (const term of ws.terminals) {
    if (term.source === 'benri' || isBenriTerminalHandle(term.handle)) {
      addSessionCandidate(ownedIds, readOnlyIds, term.handle, false, term.archived);
    }
  }
  for (const agent of ws.agents) {
    if (agent.source === 'benri' || (agent.sessionId && isBenriAgentId(agent.sessionId))) {
      addSessionCandidate(ownedIds, readOnlyIds, agent.sessionId, agent.readOnly, agent.archived);
    }
  }
}

function collectFromRelayList(
  listed: ListedSessions,
  targetPath: string,
  ownedIds: Set<string>,
  readOnlyIds: Set<string>
) {
  for (const term of listed.terminals) {
    if (normPath(term.worktreePath) === targetPath) {
      addSessionCandidate(ownedIds, readOnlyIds, term.handle, false, term.archived);
    }
  }
  for (const agent of listed.agents) {
    if (normPath(agent.worktreePath) === targetPath) {
      addSessionCandidate(ownedIds, readOnlyIds, agent.sessionId, agent.readOnly, agent.archived);
    }
  }
}

function collectWorkspaceBenriSessions(
  ws: OrcaWorkspaceInfo,
  listed: ListedSessions | null,
  targetPath: string
) {
  const ownedIds = new Set<string>();
  const readOnlyIds = new Set<string>();
  collectFromWorkspace(ws, ownedIds, readOnlyIds);
  if (listed?.ok) collectFromRelayList(listed, targetPath, ownedIds, readOnlyIds);
  return { ownedIds, skippedReadOnly: readOnlyIds.size };
}

function formatSessionArchiveWarning(failedCount: number, skippedReadOnly: number): string | null {
  const notes: string[] = [];
  if (failedCount > 0) {
    notes.push(
      `Could not archive ${failedCount} Benri session${failedCount === 1 ? '' : 's'} on the relay.`
    );
  }
  if (skippedReadOnly > 0) {
    notes.push("Skipped another user's private Benri session.");
  }
  return notes.length > 0 ? notes.join(' ') : null;
}
