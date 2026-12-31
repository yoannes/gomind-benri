import type {
  ProjectConfig,
  WorkspaceInfo,
  WorkspaceRemoveRequest,
  WorkspaceRemoveResult,
} from '../../src/shared/types';
import { inspectGitRepository, removeGitWorktree } from './git-worktrees';
import type { FactoryMonitor } from './monitor';
import { isBenriAgentId, isBenriTerminalHandle, type RelayManager } from './relay-manager';
import { loadWorkspaceScripts, runWorkspaceArchiveScript } from './workspace-scripts';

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
    !isOptionalBool(raw.runArchiveScript)
  ) {
    return { ok: false, code: 'invalid_request', error: 'Invalid workspace removal options.' };
  }
  return {
    projectId,
    workspaceId,
    force: raw.force,
    deleteBranch: raw.deleteBranch,
    runArchiveScript: raw.runArchiveScript,
  };
}

function isProtectedRoot(project: ProjectConfig, ws: WorkspaceInfo): boolean {
  if (ws.isMainWorktree) return true;
  const configuredRoot = normPath(project.repositoryPath);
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
    if (!ws?.path || ws.kind !== 'git-worktree') {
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
    return this.removeCheckedWorkspace(project, { ...ws, path: ws.path }, request);
  }

  private async removeCheckedWorkspace(
    project: ProjectConfig,
    ws: WorkspaceInfo & { path: string },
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
    const outcome = await this.removeGitWorkspace(project, ws, request);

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

  private async maybeRunArchiveScript(
    project: ProjectConfig,
    root: string,
    current: WorkspaceInfo & { path: string },
    request: WorkspaceRemoveRequest
  ): Promise<
    | { ok: true; warning?: string }
    | { ok: false; code: 'archive_failed' | 'settings_changed'; error: string }
  > {
    if (request.runArchiveScript === false) return { ok: true };
    const loaded = await loadWorkspaceScripts(project, root);
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    if (!loaded.ok) {
      return request.force
        ? { ok: true, warning: `Skipped archive script: ${loaded.error}` }
        : { ok: false, code: 'archive_failed', error: loaded.error };
    }
    if (!loaded.scripts.archive) return { ok: true };
    const res = await runWorkspaceArchiveScript(
      project,
      {
        rootPath: root,
        worktreePath: current.path,
        worktreeName: current.name,
        branch: current.branch,
      },
      loaded.scripts.archive
    );
    if (this.settingsChanged(project)) {
      return {
        ok: false,
        code: 'settings_changed',
        error: 'Project settings changed. Refresh and try again.',
      };
    }
    if (!res.ok) {
      return request.force
        ? { ok: true, warning: `${res.error} Continued with force remove.` }
        : { ok: false, code: 'archive_failed', error: res.error };
    }
    return { ok: true };
  }

  private async removeGitWorkspace(
    project: ProjectConfig,
    ws: WorkspaceInfo,
    request: WorkspaceRemoveRequest
  ): Promise<WorkspaceRemoveResult> {
    const root = project.repositoryPath;
    if (!root) {
      return {
        ok: false,
        code: 'provider_unavailable',
        error: 'Set a repository path in Settings → Workspaces to remove Git worktrees.',
      };
    }
    const git = await inspectGitRepository(project, root);
    const current = git.workspaces.find((item) => normPath(item.path) === normPath(ws.path));
    if (!current?.path) {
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
    const archive = await this.maybeRunArchiveScript(
      project,
      git.root,
      { ...current, path: current.path },
      request
    );
    if (!archive.ok) return archive;
    const removed = await removeGitWorktree(project, git.root, current.path, {
      force: request.force,
      deleteBranch: request.deleteBranch,
      branch: current.branch,
    });
    if (!removed.ok) return removed;
    const warning = joinWarnings(archive.warning, removed.warning);
    return warning ? { ...removed, warning } : removed;
  }

  private async reconcileOutcome(
    project: ProjectConfig,
    ws: WorkspaceInfo,
    outcome: WorkspaceRemoveResult
  ): Promise<WorkspaceRemoveResult> {
    if (outcome.ok || outcome.code !== 'unconfirmed') return outcome;
    const verified = await this.monitor.pollProject(project, true).catch(() => null);
    if (!verified?.connected) return outcome;
    if (verified.gitWorktrees?.error !== null) return outcome;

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
    ws: WorkspaceInfo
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

  private async hasRunningAutopilot(project: ProjectConfig, ws: WorkspaceInfo): Promise<boolean> {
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
    ws: WorkspaceInfo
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
  terminals: WorkspaceInfo['terminals'];
  agents: WorkspaceInfo['agents'];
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

function collectFromWorkspace(ws: WorkspaceInfo, ownedIds: Set<string>, readOnlyIds: Set<string>) {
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
  ws: WorkspaceInfo,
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
