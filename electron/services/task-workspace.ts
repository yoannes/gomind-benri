import { isDeepStrictEqual } from 'node:util';
import { isReasoningEffort } from '../../src/shared/autopilot-model';
import { isSkillName, skillPrompt, validSkillArguments } from '../../src/shared/skills';
import type {
  AgentInfo,
  BenriApi,
  GomindTaskInfo,
  ProjectConfig,
  SkillRunResult,
  SkillSelection,
  TaskWorkspaceRequest,
  TaskWorkspaceResult,
  WorkflowConfig,
  WorkspaceCommitPage,
  WorkspaceInfo,
  WorkspaceSetupResult,
  WorkspaceSkillRequest,
} from '../../src/shared/types';
import {
  canCreateTaskWorkspace,
  matchTaskToWorkspace,
  workspaceCreationDefaults,
} from '../../src/shared/workflow';
import { isWorkspaceFilePath, isWorkspaceTreeEdit } from '../../src/shared/workspace-files';
import { createGitWorktree, inspectGitRepository } from './git-worktrees';
import type { GomindTasksService } from './gomind-tasks';
import type { FactoryMonitor } from './monitor';
import type { RelayManager } from './relay-manager';
import { accountEnvironment, installedCliAgents, isCliAgent, launchCliAgent } from './skill-agents';
import { copySkillIntoWorkspace, listProjectSkills } from './skills';
import {
  editWorkspaceTree,
  isWorkspaceFileEdit,
  listWorkspaceFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
} from './workspace-files';
import { readWorkspaceGit } from './workspace-git';
import { loadWorkspaceScripts, runWorkspaceSetupScript } from './workspace-scripts';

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
    (skill.runtime !== undefined && skill.runtime !== 'benri')
  ) {
    throw new Error('Check the skill name, agent and arguments.');
  }
  if (
    skill.reasoningEffort !== undefined &&
    (!isCliAgent(skill.agent) || !isReasoningEffort(skill.agent, skill.reasoningEffort))
  )
    throw new Error('Invalid reasoning effort for this agent.');
}

async function prepareWorkspace(project: ProjectConfig) {
  if (!project.repositoryPath) throw new Error('Set a repository path in Settings → Workspaces.');
  return inspectGitRepository(project, project.repositoryPath);
}

type Target = Awaited<ReturnType<typeof prepareWorkspace>>;

function validateLaunch(ws: WorkspaceInfo, skill: SkillSelection, relayReady: boolean) {
  if (!isCliAgent(skill.agent))
    throw new Error('Choose a supported CLI agent (Claude, Codex, or Antigravity).');
  if (skill.runtime === 'benri' && !relayReady) {
    throw new Error('Server relay is not connected yet. Wait for Relay to connect and try again.');
  }
  if (!relayReady && ws.agents.some((agent) => agent.kind === 'cli' && agent.state === 'working')) {
    throw new Error('An agent CLI is already running in this workspace.');
  }
}

export class TaskWorkspaceService {
  private readonly pending = new Map<string, Promise<TaskWorkspaceResult>>();
  private readonly launching = new Set<string>();

  private readonly getProject: (id: string) => ProjectConfig | undefined;
  private readonly tasks: Pick<
    GomindTasksService,
    'getSnapshot' | 'getWorkspaceTask' | 'updateTaskStatus'
  >;
  private readonly monitor: Pick<FactoryMonitor, 'pollProject' | 'applyCliAgent'> &
    Partial<Pick<FactoryMonitor, 'applyWorkspaceAgent' | 'applyWorkspaceTerminal'>>;
  private readonly relay?: Pick<RelayManager, 'listAccounts'> &
    Partial<
      Pick<RelayManager, 'isConnected' | 'startBenriAgent' | 'createBenriTerminal' | 'sharedEvent'>
    >;
  private readonly prepareGomindMcp?: (
    project: ProjectConfig
  ) => Promise<{ url: string; token: string } | null>;

  constructor(
    getProject: (id: string) => ProjectConfig | undefined,
    tasks: TaskWorkspaceService['tasks'],
    monitor: TaskWorkspaceService['monitor'],
    relay?: TaskWorkspaceService['relay'],
    prepareGomindMcp?: TaskWorkspaceService['prepareGomindMcp']
  ) {
    this.getProject = getProject;
    this.tasks = tasks;
    this.monitor = monitor;
    this.relay = relay;
    this.prepareGomindMcp = prepareGomindMcp;
  }

  /** Project-level editing targets the saved checkout, independent of the task workflow. */
  async rulesCheckout(project: ProjectConfig, signal: AbortSignal) {
    const root = project.repositoryPath?.trim();
    if (!root || signal.aborted || this.getProject(project.id) !== project) return null;
    const git = await inspectGitRepository(project, root, signal);
    const checkout = git.workspaces.find((ws) => ws.path === git.root);
    if (!checkout || signal.aborted || this.getProject(project.id) !== project) return null;
    return { root: git.root, branch: checkout.branch };
  }

  private async verifiedCheckout(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal?: AbortSignal
  ) {
    if (!workspace.path) return null;
    const root = project.repositoryPath;
    if (!root || !current()) return null;
    const git = await inspectGitRepository(project, root, signal);
    const target = git.workspaces.find((ws) => ws.path === workspace.path);
    if (!target || target.branch !== workspace.branch || !current()) return null;
    return { root: git.root, path: target.path, branch: target.branch };
  }

  async workspaceGit(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal?: AbortSignal,
    page?: WorkspaceCommitPage
  ) {
    const target = await this.verifiedCheckout(project, workspace, current, signal);
    if (!target) return null;
    const summary = await readWorkspaceGit(project, target.root, target.path, signal, page);
    return current() && summary?.branch === target.branch ? summary : null;
  }

  async workspaceFiles(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal
  ) {
    const target = await this.verifiedCheckout(project, workspace, current, signal);
    if (!target) return null;
    const result = await listWorkspaceFiles(project, target, signal);
    return current() ? result : null;
  }

  async workspaceFile(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal,
    path: unknown
  ) {
    if (!isWorkspaceFilePath(path)) return null;
    const target = await this.verifiedCheckout(project, workspace, current, signal);
    if (!target) return null;
    const result = await readWorkspaceFile(project, target, path, signal);
    return current() ? result : null;
  }

  async saveWorkspaceFile(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal,
    edit: unknown
  ): ReturnType<BenriApi['saveWorkspaceFile']> {
    if (!isWorkspaceFileEdit(edit)) return { kind: 'invalid' };
    const target = await this.verifiedCheckout(project, workspace, current, signal);
    if (!target || !current() || signal.aborted) return { kind: 'unavailable' };
    const result = await writeWorkspaceFile(project, target, edit, signal);
    return current() ? result : { kind: 'unconfirmed' };
  }

  async editWorkspaceTree(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal,
    edit: unknown
  ): ReturnType<BenriApi['editWorkspaceTree']> {
    if (!isWorkspaceTreeEdit(edit)) return { kind: 'invalid' };
    const target = await this.verifiedCheckout(project, workspace, current, signal);
    if (!target || !current() || signal.aborted) return { kind: 'unavailable' };
    const result = await editWorkspaceTree(project, target, edit, signal);
    return current() ? result : { kind: 'unconfirmed' };
  }

  async chatCheckout(
    project: ProjectConfig,
    workspace: WorkspaceInfo,
    current: () => boolean,
    signal: AbortSignal,
    unlinked?: { task: GomindTaskInfo; config: WorkflowConfig }
  ) {
    if (unlinked) {
      if (!project.repositoryPath || !current()) return null;
      const git = await inspectGitRepository(project, project.repositoryPath, signal);
      const root = git.workspaces.find((ws) => ws.path === git.root);
      if (!root || root.path !== workspace.path || root.branch !== workspace.branch || !current())
        return null;
      if (git.workspaces.some((ws) => matchTaskToWorkspace(unlinked.task, ws, unlinked.config)))
        return null;
      return { git: null };
    }
    const git = await this.workspaceGit(project, workspace, current, signal);
    return git && { git };
  }

  async listSkills(projectId: string): ReturnType<BenriApi['listProjectSkills']> {
    try {
      const project = this.getProject(projectId);
      if (!project) throw new Error('Project not found.');
      const { config } = this.tasks.getSnapshot(project);
      if (!config?.workspaceCreate.skill.enabled)
        throw new Error('Check the skill settings in the task workflow.');
      const { root } = await prepareWorkspace(project);
      const [skills, agents] = await Promise.all([
        listProjectSkills(project, root),
        installedCliAgents(project),
      ]);
      return { ok: true, root, skills, agents: agents.filter(isSkillName), error: null };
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
      if (!ws || !matchTaskToWorkspace(task, ws, config)) {
        throw new Error('The workspace is no longer linked to this task. Refresh and try again.');
      }
      const target = await prepareWorkspace(project);
      const current = target.workspaces.find(
        (item) => item.path === ws.path && item.branch === ws.branch
      );
      if (!current)
        throw new Error('The selected workspace is unavailable in the configured repository.');
      return await this.launch(project, target, ws, skill);
    } catch (err) {
      return { ok: false, error: message(err) };
    } finally {
      this.launching.delete(key);
    }
  }

  private async launch(
    project: ProjectConfig,
    target: Target,
    ws: WorkspaceInfo,
    skill: SkillSelection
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
    if (project.sharedRelay && (!relayReady || !skill.accountId)) {
      throw new Error(
        'Shared mode requires a connected Benri relay and your selected AI provider account.'
      );
    }
    validateLaunch(ws, skill, relayReady);
    const environment = await accountEnvironment(project, skill, this.relay);
    checkProject();
    await copySkillIntoWorkspace(project, target.root, ws.path, ws.branch, skill.name);
    checkProject();
    if (relayReady && this.relay?.startBenriAgent && isCliAgent(skill.agent)) {
      const prompt = skillPrompt(skill);
      const gomindMcp = (await this.prepareGomindMcp?.(project).catch(() => null)) ?? null;
      const started = await this.relay.startBenriAgent({
        projectId: project.id,
        provider: skill.agent,
        reasoningEffort: skill.reasoningEffort,
        worktreePath: ws.path,
        title: skill.name,
        prompt,
        accountId: skill.accountId,
        ...(gomindMcp ? { gomindMcp } : {}),
      });
      if (started.ok) {
        const nowSecs = Date.now() / 1000;
        const session: AgentInfo = {
          sessionId: started.sessionId,
          source: 'benri',
          readOnly: false,
          owned: true,
          archived: false,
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
    // Never silently redirect an older request for a different repository.
    if ('repoId' in request && request.repoId !== undefined) {
      return { ok: false, error: 'Select the repository configured for this project.' };
    }
    const { taskId } = request;
    const key = JSON.stringify([project.id, taskId]);
    if (this.launching.has(key))
      return { ok: false, error: 'An agent is already starting for this task.' };
    const pending = this.pending.get(key);
    if (pending) return pending;

    const operation = this.run(project, taskId, request.skill)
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
    skill?: SkillSelection
  ): Promise<TaskWorkspaceResult> {
    const { task, config } = await this.tasks.getWorkspaceTask(project, taskId);
    if (!canCreateTaskWorkspace(task, config)) {
      return { ok: false, error: 'The current workflow does not allow creation for this task.' };
    }
    await this.validateCreationSkill(project, config, skill);
    const target = await prepareWorkspace(project);
    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      return { ok: false, error: 'Project settings changed. Check the repository and try again.' };
    }
    if (target.workspaces.some((ws) => matchTaskToWorkspace(task, ws, config))) {
      await this.monitor.pollProject(project, true);
      return { ok: false, error: 'This task already has a workspace.' };
    }

    const created = await createGitWorktree(project, target.root, taskId, config);
    // A lost CLI response can still mean a checkout exists. Never repeat a create here.
    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      const message =
        'Project settings changed during creation. Check the worktree list and the task status.';
      return created.ok ? { ok: true, warning: message } : { ok: false, error: message };
    }
    const snapshot = await this.monitor.pollProject(project, true).catch(() => null);
    const linked = snapshot?.workspaces.find((ws) => {
      if (!matchTaskToWorkspace(task, ws, config)) return false;
      return !created.ok || ws.path === created.path;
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
    return this.finishCreation(project, taskId, { task, config }, target, linked, skill);
  }
  async runSetup(projectId: string, workspaceId: string): Promise<WorkspaceSetupResult> {
    const project = this.getProject(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    try {
      const target = await prepareWorkspace(project);
      if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
        return { ok: false, error: 'Project settings changed. Refresh and try again.' };
      }
      const current = target.workspaces.find((ws) => ws.id === workspaceId);
      if (!current?.path) {
        return { ok: false, error: 'Workspace not found in the configured repository.' };
      }
      if (current.isMainWorktree || current.path === target.root) {
        return { ok: false, error: 'Setup scripts do not run on the main checkout.' };
      }
      const loaded = await loadWorkspaceScripts(project, target.root);
      if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
        return { ok: false, error: 'Project settings changed. Refresh and try again.' };
      }
      if (!loaded.ok) return { ok: false, error: loaded.error };
      if (!loaded.scripts.setup) {
        return { ok: false, error: 'No workspaceCreate.setup script is configured in benri.yaml.' };
      }
      return await runWorkspaceSetupScript(
        project,
        {
          rootPath: target.root,
          worktreePath: current.path,
          worktreeName: current.name,
          branch: current.branch,
        },
        loaded.scripts.setup,
        { relay: this.relay, monitor: this.monitor, workspaceId: current.id }
      );
    } catch (err) {
      return { ok: false, error: message(err) };
    }
  }

  private async maybeRunSetup(
    project: ProjectConfig,
    rootPath: string,
    linked: WorkspaceInfo,
    config: WorkflowConfig
  ): Promise<WorkspaceSetupResult | undefined> {
    const setupScript = config.workspaceCreate.runSetup ? config.workspaceCreate.setup : null;
    if (!setupScript || !linked.path || linked.isMainWorktree) return undefined;
    return runWorkspaceSetupScript(
      project,
      {
        rootPath,
        worktreePath: linked.path,
        worktreeName: linked.name,
        branch: linked.branch,
      },
      setupScript,
      { relay: this.relay, monitor: this.monitor, workspaceId: linked.id }
    );
  }

  private async applyStatusAfterCreate(
    project: ProjectConfig,
    taskId: string,
    task: GomindTaskInfo,
    config: WorkflowConfig,
    newStatus: string | null
  ): Promise<string | null> {
    if (!newStatus || newStatus === task.status) return null;
    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      return 'Settings changed. The task status was left unchanged.';
    }
    const updated = await this.tasks.updateTaskStatus(
      project,
      { projectId: project.id, taskId, newStatus },
      { task, config }
    );
    return updated.ok ? null : updated.error || 'Could not update the Gomind task status.';
  }

  private async launchCreatedSkill(
    project: ProjectConfig,
    taskId: string,
    expected: { task: GomindTaskInfo; config: WorkflowConfig; status: string | null },
    target: Target,
    linked: WorkspaceInfo,
    skill: SkillSelection
  ): Promise<SkillRunResult> {
    try {
      const fresh = await this.tasks.getWorkspaceTask(project, taskId);
      if (
        fresh.task.subject !== expected.task.subject ||
        fresh.task.status !== expected.status ||
        !isDeepStrictEqual(fresh.config, expected.config)
      ) {
        throw new Error(
          'The task or workflow changed during creation. Check it before starting the skill.'
        );
      }
      validateSkill(fresh.config, skill);
      return await this.launch(project, target, linked, skill);
    } catch (err) {
      return { ok: false, error: message(err) };
    }
  }

  private async finishCreation(
    project: ProjectConfig,
    taskId: string,
    { task, config }: Awaited<ReturnType<GomindTasksService['getWorkspaceTask']>>,
    target: Target,
    linked: WorkspaceInfo,
    skill?: SkillSelection
  ): Promise<TaskWorkspaceResult> {
    const { statusAfterCreate } = workspaceCreationDefaults(task, config);
    const statusWarning = await this.applyStatusAfterCreate(
      project,
      taskId,
      task,
      config,
      statusAfterCreate
    );
    if (statusWarning) return { ok: true, warning: statusWarning };

    const setup = await this.maybeRunSetup(project, target.root, linked, config);
    const setupWarning = setup ? (setup.ok ? setup.warning : setup.error) : undefined;
    if (!skill) {
      return {
        ok: true,
        ...(setupWarning ? { warning: setupWarning } : {}),
        ...(setup ? { workspaceId: linked.id, setup } : {}),
      };
    }
    // Creation has committed. A failed launch is retried on the existing card,
    // never by repeating the checkout or a configured status transition.
    const expectedStatus = statusAfterCreate || task.status;
    const skillResult = await this.launchCreatedSkill(
      project,
      taskId,
      { task, config, status: expectedStatus },
      target,
      linked,
      skill
    );
    return {
      ok: true,
      workspaceId: linked.id,
      skill: skillResult,
      ...(setupWarning ? { warning: setupWarning } : {}),
      ...(setup ? { setup } : {}),
    };
  }
}
