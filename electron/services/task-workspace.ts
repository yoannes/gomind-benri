import { isDeepStrictEqual } from 'node:util';
import { isSkillName, skillPrompt, validSkillArguments } from '../../src/shared/skills';
import type {
  BenriApi,
  OrcaAgentInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
  SkillRunResult,
  SkillSelection,
  TaskWorkspaceRequest,
  TaskWorkspaceResult,
  WorkflowConfig,
  WorkspaceCommitPage,
  WorkspaceSkillRequest,
} from '../../src/shared/types';
import {
  canCreateTaskWorkspace,
  matchTaskToWorkspace,
  workspaceProvider,
} from '../../src/shared/workflow';
import { createGitWorktree, inspectGitRepository } from './git-worktrees';
import type { GomindTasksService } from './gomind-tasks';
import type { FactoryMonitor } from './monitor';
import {
  createOrcaWorkspaceAgent,
  createOrcaWorktree,
  installedOrcaAgents,
  listOrcaRepos,
  listRepoWorktrees,
  orcaAgentUnavailable,
} from './orca';
import type { RelayManager } from './relay-manager';
import { accountEnvironment, installedCliAgents, isCliAgent, launchCliAgent } from './skill-agents';
import { copySkillIntoWorkspace, listProjectSkills, resolveProjectRoot } from './skills';
import { readWorkspaceGit } from './workspace-git';

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateSkill(config: WorkflowConfig, skill: SkillSelection) {
  if (!config.workspaceCreate.skill.enabled)
    throw new Error('Skills are disabled in the current workflow.');
  if (
    !skill ||
    !isSkillName(skill.name) ||
    !isSkillName(skill.agent) ||
    !validSkillArguments(skill.arguments) ||
    (skill.accountId !== undefined &&
      (typeof skill.accountId !== 'string' || !skill.accountId.trim())) ||
    (skill.runtime !== undefined && skill.runtime !== 'benri' && skill.runtime !== 'orca')
  ) {
    throw new Error('Check the skill name, agent and arguments.');
  }
}

async function registeredRepo(project: ProjectConfig, target: { id: string } | { root: string }) {
  const { repos, error } = await listOrcaRepos(project);
  if (error) {
    throw new Error(
      'root' in target
        ? `This repository requires Orca. Check the Orca CLI and runtime on the server. ${error}`
        : error
    );
  }
  const matches = repos.filter(
    (repo) =>
      repo.kind === 'git' &&
      ('id' in target
        ? repo.id === target.id
        : [target.root, project.repositoryPath?.replace(/\/+$/, '')].includes(
            repo.path.replace(/\/+$/, '')
          ))
  );
  if (matches.length !== 1) {
    throw new Error(
      'root' in target
        ? 'This repository requires Orca. Register its path in Orca or select the exact Orca project in Settings → Workspaces.'
        : 'Select a Git repository in Settings → Workspaces.'
    );
  }
  return matches[0];
}

async function selectedRepository(project: ProjectConfig, repoId?: string) {
  // Resolve paths from saved settings or the host's registry, never from the renderer.
  if (
    project.repositoryPath
      ? repoId !== undefined
      : typeof repoId !== 'string' ||
        !repoId.trim() ||
        (project.orcaRepoId && project.orcaRepoId !== repoId)
  ) {
    throw new Error('Select the repository configured for this project.');
  }
  const selected = repoId ? await registeredRepo(project, { id: repoId }) : null;
  if (selected && project.orcaRepoPath && selected.path && selected.path !== project.orcaRepoPath) {
    throw new Error('The repository moved. Reselect it in Settings → Workspaces.');
  }
  return selected;
}

async function prepareWorkspace(project: ProjectConfig, config: WorkflowConfig, repoId?: string) {
  const selected = await selectedRepository(project, repoId);
  if (selected && config.workspaceCreate.provider === 'orca') {
    // A paired Orca environment can manage its own worktrees without Git access over SSH.
    const worktrees = await listRepoWorktrees(project, selected.id);
    return {
      provider: 'orca' as const,
      repoId: selected.id,
      root: selected.path,
      worktrees,
      orcaWorktrees: worktrees,
    };
  }

  const root = project.repositoryPath || selected?.path || project.orcaRepoPath;
  if (!root) throw new Error('Set a repository path in Settings → Workspaces.');
  const git = await inspectGitRepository(project, root, repoId);
  if (workspaceProvider(config, git.hasOrcaConfig) === 'git') {
    return { provider: 'git' as const, root: git.root, worktrees: git.workspaces };
  }
  const orca = selected ?? (await registeredRepo(project, { root: git.root }));
  const orcaWorktrees = await listRepoWorktrees(project, orca.id);
  return {
    provider: 'orca' as const,
    repoId: orca.id,
    root: git.root,
    worktrees: [...git.workspaces, ...orcaWorktrees],
    orcaWorktrees,
  };
}

type Target = Awaited<ReturnType<typeof prepareWorkspace>>;

function shouldUseOrca(
  target: Target,
  ws: OrcaWorkspaceInfo,
  skill: SkillSelection,
  relayReady: boolean,
  worktreeId?: string
) {
  const orca =
    target.provider === 'orca' &&
    !skill.accountId &&
    (skill.runtime === 'orca' || (skill.runtime === undefined && !relayReady));
  if (skill.runtime === 'orca' && !orca) {
    throw new Error('Orca runtime requires an Orca workspace without a private Benri account.');
  }
  if (orca && worktreeId !== `${target.repoId}::${ws.path}`) {
    throw new Error('Could not verify the Orca workspace ID.');
  }
  if (!orca && !isCliAgent(skill.agent))
    throw new Error('Choose a supported CLI agent (Claude, Codex, or Antigravity).');
  if (skill.runtime === 'benri' && !relayReady) {
    throw new Error('Server relay is not connected yet. Wait for Relay to connect and try again.');
  }
  if (
    !orca &&
    !relayReady &&
    ws.agents.some((agent) => agent.kind === 'cli' && agent.state === 'working')
  ) {
    throw new Error('An agent CLI is already running in this workspace.');
  }
  return orca;
}

export class TaskWorkspaceService {
  private readonly pending = new Map<string, Promise<TaskWorkspaceResult>>();
  private readonly launching = new Set<string>();

  private readonly getProject: (id: string) => ProjectConfig | undefined;
  private readonly tasks: Pick<
    GomindTasksService,
    'getSnapshot' | 'getWorkspaceTask' | 'updateTaskStatus'
  >;
  private readonly monitor: Pick<
    FactoryMonitor,
    'pollProject' | 'applyCliAgent' | 'observeOrcaRepo'
  > &
    Partial<Pick<FactoryMonitor, 'applyWorkspaceAgent' | 'applyWorkspaceTerminal'>>;
  private readonly relay?: Pick<RelayManager, 'listAccounts'> &
    Partial<
      Pick<RelayManager, 'isConnected' | 'startBenriAgent' | 'sharedEvent' | 'allowsOrcaAgent'>
    >;

  constructor(
    getProject: (id: string) => ProjectConfig | undefined,
    tasks: TaskWorkspaceService['tasks'],
    monitor: TaskWorkspaceService['monitor'],
    relay?: TaskWorkspaceService['relay']
  ) {
    this.getProject = getProject;
    this.tasks = tasks;
    this.monitor = monitor;
    this.relay = relay;
  }

  /** Project-level editing targets the saved checkout, independent of the task workflow. */
  async rulesCheckout(project: ProjectConfig, signal: AbortSignal) {
    const root = await resolveProjectRoot(project);
    if (!root || signal.aborted || this.getProject(project.id) !== project) return null;
    const git = await inspectGitRepository(project, root, project.orcaRepoId, signal);
    const checkout = git.workspaces.find((ws) => ws.path === git.root);
    if (!checkout || signal.aborted || this.getProject(project.id) !== project) return null;
    return { root: git.root, branch: checkout.branch };
  }

  async workspaceGit(
    project: ProjectConfig,
    workspace: OrcaWorkspaceInfo,
    current: () => boolean,
    signal?: AbortSignal,
    page?: WorkspaceCommitPage
  ) {
    if (workspace.kind === 'folder' || !workspace.path) return null;
    const saved =
      project.orcaRepoId && project.orcaRepoId === workspace.repoId && project.orcaRepoPath;
    const root =
      saved ||
      project.repositoryPath ||
      (await selectedRepository(project, workspace.repoId ?? undefined))?.path;
    if (!root || !current()) return null;
    const git = await inspectGitRepository(project, root, undefined, signal);
    const target = git.workspaces.find((ws) => ws.path === workspace.path);
    if (!target || target.branch !== workspace.branch || !current()) return null;
    const summary = await readWorkspaceGit(project, git.root, target.path, signal, page);
    return current() && summary?.branch === target.branch ? summary : null;
  }

  async chatCheckout(
    project: ProjectConfig,
    workspace: OrcaWorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal
  ) {
    if (workspace.kind !== 'folder') {
      const git = await this.workspaceGit(project, workspace, current, signal);
      return git && { git };
    }
    // A folder has no Git worktree list. Require an exact match in the host registry.
    if (project.repositoryPath || !workspace.path.startsWith('/') || workspace.branch) return null;
    const { repos, error } = await listOrcaRepos(project);
    if (error || !current()) return null;
    const folder = repos.find(
      (repo) =>
        repo.kind === 'folder' &&
        repo.id === (workspace.repoId ?? workspace.id) &&
        repo.path === workspace.path
    );
    if (
      !folder ||
      (project.orcaRepoId && project.orcaRepoId !== folder.id) ||
      (project.orcaRepoPath && project.orcaRepoPath !== folder.path)
    )
      return null;
    return { git: null };
  }

  async listSkills(projectId: string, repoId?: string): ReturnType<BenriApi['listProjectSkills']> {
    try {
      const project = this.getProject(projectId);
      if (!project) throw new Error('Project not found.');
      const { config } = this.tasks.getSnapshot(project);
      if (!config?.workspaceCreate.skill.enabled)
        throw new Error('Check the skill settings in the task workflow.');
      const target = await prepareWorkspace(project, config, repoId ?? project.orcaRepoId);
      const { provider, root } = target;
      const [skills, agents] = await Promise.all([
        listProjectSkills(project, root),
        provider === 'orca' && !project.sharedRelay
          ? installedOrcaAgents(project, root)
          : installedCliAgents(project),
      ]);
      return { ok: true, provider, root, skills, agents: agents.filter(isSkillName), error: null };
    } catch (err) {
      return { ok: false, root: null, skills: [], error: message(err) };
    }
  }

  /** Recheck the selected card against both the task and a live worktree list. */
  async runSkill(request: WorkspaceSkillRequest): Promise<SkillRunResult> {
    const { projectId, workspaceId, taskId, skill } = request;
    const project = this.getProject(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const key = JSON.stringify([projectId, taskId]);
    if (this.pending.has(key) || this.launching.has(key)) {
      return { ok: false, error: 'A workspace or agent is already starting for this task.' };
    }
    this.launching.add(key);
    try {
      const { task, config } = await this.tasks.getWorkspaceTask(project, taskId);
      validateSkill(config, skill);
      const snapshot = await this.monitor.pollProject(project, true);
      const ws = snapshot.workspaces.find((item) => item.id === workspaceId);
      if (!ws || ws.kind === 'folder' || !matchTaskToWorkspace(task, ws, config)) {
        throw new Error('The workspace is no longer linked to this task. Refresh and try again.');
      }
      const target = await prepareWorkspace(project, config, ws.repoId ?? undefined);
      const active =
        target.provider === 'orca' && !skill.accountId ? target.orcaWorktrees : target.worktrees;
      const current = active.find((item) => item.path === ws.path && item.branch === ws.branch);
      if (!current)
        throw new Error('The selected workspace is unavailable on the configured provider.');
      return await this.launch(project, target, ws, skill, current.id);
    } catch (err) {
      return { ok: false, error: message(err) };
    } finally {
      this.launching.delete(key);
    }
  }

  private async launchOrcaSkill(
    project: ProjectConfig,
    ws: OrcaWorkspaceInfo,
    skill: SkillSelection,
    repoId: string,
    worktreeId: string
  ): Promise<SkillRunResult> {
    // Orca's verified worktree ID can differ from the dashboard's Git workspace ID.
    const result = await createOrcaWorkspaceAgent(
      project,
      { ...ws, kind: 'worktree', id: worktreeId },
      skill.agent,
      skillPrompt(skill)
    );
    this.monitor.observeOrcaRepo(project, repoId);
    const session = result.ok
      ? {
          ...(result.surface === 'chat' ? result.agent : result.terminal),
          worktreeId: ws.id,
          title: skill.name,
        }
      : undefined;
    if (session) {
      if ('handle' in session) this.monitor.applyWorkspaceTerminal?.(project, session);
      else this.monitor.applyWorkspaceAgent?.(project, session);
    }
    void this.monitor.pollProject(project, true).catch(() => {});
    return result.ok ? { ok: true, session } : result;
  }

  private async launch(
    project: ProjectConfig,
    target: Target,
    ws: OrcaWorkspaceInfo,
    skill: SkillSelection,
    worktreeId?: string
  ): Promise<SkillRunResult> {
    const checkProject = () => {
      if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
        throw new Error('Project settings changed. Check the workspace and try again.');
      }
    };
    checkProject();
    const relayReady = Boolean(
      this.relay?.isConnected?.(project.id) && this.relay?.startBenriAgent
    );
    if (project.sharedRelay && (!relayReady || !skill.accountId || skill.runtime === 'orca')) {
      throw new Error(
        'Shared mode requires a connected Benri relay and your selected AI provider account.'
      );
    }
    const orca = shouldUseOrca(target, ws, skill, relayReady, worktreeId);
    if (orca && !this.relay?.allowsOrcaAgent?.(project.id)) throw new Error(orcaAgentUnavailable);
    const environment = await accountEnvironment(project, skill, this.relay);
    checkProject();
    await copySkillIntoWorkspace(project, target.root, ws.path, ws.branch, skill.name);
    checkProject();
    if (orca && target.provider === 'orca' && worktreeId) {
      if (!this.relay?.allowsOrcaAgent?.(project.id)) throw new Error(orcaAgentUnavailable);
      return this.launchOrcaSkill(project, ws, skill, target.repoId, worktreeId);
    }
    if (relayReady && this.relay?.startBenriAgent && isCliAgent(skill.agent)) {
      const prompt = skillPrompt(skill);
      const started = await this.relay.startBenriAgent({
        projectId: project.id,
        provider: skill.agent,
        worktreePath: ws.path,
        title: skill.name,
        prompt,
        accountId: skill.accountId,
      });
      if (started.ok) {
        const nowSecs = Date.now() / 1000;
        const session: OrcaAgentInfo = {
          sessionId: started.sessionId,
          source: 'benri',
          kind: 'chat',
          agentType: skill.agent,
          state: 'working',
          title: skill.name,
          worktreeId: ws.id,
          worktreePath: ws.path,
          terminalHandle: null,
          paneKey: null,
          lastPrompt: prompt,
          lastReply: null,
          createdAt: nowSecs,
          updatedAt: nowSecs,
        };
        this.monitor.applyWorkspaceAgent?.(project, session);
        void this.monitor.pollProject(project, true).catch(() => {});
        return { ...started, session };
      }
      return started;
    }
    return launchCliAgent(project, target.root, ws, skill, environment, (agent) =>
      this.monitor.applyCliAgent(project, agent)
    );
  }

  async create(request: TaskWorkspaceRequest): Promise<TaskWorkspaceResult> {
    const project = this.getProject(request.projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const { taskId, repoId } = request;
    if (project.orcaMode === 'local-environment' && !project.orcaEnvironment?.trim()) {
      return { ok: false, error: 'Select a paired Orca environment in project settings.' };
    }
    const key = JSON.stringify([project.id, taskId]);
    if (this.launching.has(key))
      return { ok: false, error: 'An agent is already starting for this task.' };
    const pending = this.pending.get(key);
    if (pending) return pending;

    const operation = this.run(project, taskId, repoId, request.skill)
      .catch(
        (err: unknown): TaskWorkspaceResult => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      )
      .finally(() => this.pending.delete(key));
    this.pending.set(key, operation);
    return operation;
  }

  private async validateCreationSkill(
    project: ProjectConfig,
    config: WorkflowConfig,
    skill?: SkillSelection
  ) {
    if (skill !== undefined) {
      validateSkill(config, skill);
      if (project.sharedRelay) await accountEnvironment(project, skill, this.relay);
    }
  }

  private async run(
    project: ProjectConfig,
    taskId: string,
    repoId?: string,
    skill?: SkillSelection
  ): Promise<TaskWorkspaceResult> {
    const { task, config } = await this.tasks.getWorkspaceTask(project, taskId);
    if (!canCreateTaskWorkspace(task, config)) {
      return { ok: false, error: 'The current workflow does not allow creation for this task.' };
    }
    await this.validateCreationSkill(project, config, skill);
    const target = await prepareWorkspace(project, config, repoId);
    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      return { ok: false, error: 'Project settings changed. Check the repository and try again.' };
    }
    if (target.worktrees.some((ws) => matchTaskToWorkspace(task, ws, config))) {
      await this.monitor.pollProject(project, true);
      return { ok: false, error: 'This task already has a workspace.' };
    }

    const created =
      target.provider === 'orca'
        ? await createOrcaWorktree(project, target.repoId, taskId, config)
        : await createGitWorktree(project, target.root, taskId, config);
    // A lost CLI response can still mean a checkout exists. Never repeat a create here.
    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      const message =
        'Project settings changed during creation. Check the worktree list and the task status.';
      return created.ok ? { ok: true, warning: message } : { ok: false, error: message };
    }
    const snapshot = await this.monitor.pollProject(project, true).catch(() => null);
    const linked = snapshot?.workspaces.find((ws) => {
      if (ws.repoId !== (repoId ?? null) || !matchTaskToWorkspace(task, ws, config)) return false;
      if (!created.ok) return true;
      if ('path' in created) return ws.path === created.path;
      // Direct Git discovery sees the checkout path even when Orca performed the creation.
      return (
        target.provider === 'orca' &&
        created.worktreeId === (project.repositoryPath ? `${target.repoId}::${ws.path}` : ws.id)
      );
    });
    if (!created.ok) {
      return linked
        ? {
            ok: true,
            warning:
              'A workspace appeared, but creation was not confirmed. Check the checkout and task status.',
          }
        : { ok: false, error: created.error };
    }
    if (!linked) {
      return {
        ok: true,
        warning:
          'Benri could not verify the new workspace. Check the worktree list before trying again.',
      };
    }

    if (project.sharedRelay) await this.relay?.sharedEvent?.(project, linked.path, 'created');
    return this.finishCreation(
      project,
      taskId,
      { task, config },
      target,
      linked,
      skill,
      'worktreeId' in created ? created.worktreeId : undefined
    );
  }
  private async finishCreation(
    project: ProjectConfig,
    taskId: string,
    { task, config }: Awaited<ReturnType<GomindTasksService['getWorkspaceTask']>>,
    target: Target,
    linked: OrcaWorkspaceInfo,
    skill?: SkillSelection,
    worktreeId?: string
  ): Promise<TaskWorkspaceResult> {
    const newStatus = config.workspaceCreate.statusAfterCreate;
    if (newStatus && newStatus !== task.status) {
      if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
        return { ok: true, warning: 'Settings changed. The task status was left unchanged.' };
      }
      const updated = await this.tasks.updateTaskStatus(
        project,
        { projectId: project.id, taskId, newStatus },
        { task, config }
      );
      if (!updated.ok) {
        return { ok: true, warning: updated.error || 'Could not update the Gomind task status.' };
      }
    }
    if (!skill) return { ok: true };
    // Creation has committed. A failed launch is retried on the existing card,
    // never by repeating the checkout or a configured status transition.
    try {
      const fresh = await this.tasks.getWorkspaceTask(project, taskId);
      if (
        fresh.task.subject !== task.subject ||
        fresh.task.status !== (newStatus || task.status) ||
        !isDeepStrictEqual(fresh.config, config)
      ) {
        throw new Error(
          'The task or workflow changed during creation. Check it before starting the skill.'
        );
      }
      validateSkill(fresh.config, skill);
      const result = await this.launch(project, target, linked, skill, worktreeId);
      return { ok: true, workspaceId: linked.id, skill: result };
    } catch (err) {
      return { ok: true, workspaceId: linked.id, skill: { ok: false, error: message(err) } };
    }
  }
}
