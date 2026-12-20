import {
  type AutopilotActionResult,
  type AutopilotCatalogResult,
  type AutopilotConfig,
  AutopilotConfigError,
  type AutopilotConfigSnapshot,
  type AutopilotConfigSource,
  type AutopilotDependencyLookupResult,
  type AutopilotDependencyTarget,
  type AutopilotResumeRequest,
  type AutopilotRunInfo,
  type AutopilotSaveRequest,
  type AutopilotSaveResult,
  type AutopilotStartRequest,
  type AutopilotStartResult,
  type AutopilotStep,
  autopilotConfigsEqual,
  effectiveEvaluatorHarness,
  expandAutopilotArguments,
  hasTaskPlaceholders,
  parseAutopilotYaml,
  updateAutopilotInYaml,
  validateAutopilotConfig,
} from '../../src/shared/autopilot';
import { validSkillArguments } from '../../src/shared/skills';
import type {
  GomindTaskInfo,
  ProjectConfig,
  ProjectInput,
  ProjectSnapshot,
  ProviderKind,
  WorkflowConfig,
} from '../../src/shared/types';
import { matchTaskToWorkspace } from '../../src/shared/workflow';
import type { GomindTasksService } from './gomind-tasks';
import type { FactoryMonitor } from './monitor';
import type { RelayManager } from './relay-manager';
import { accountEnvironment, installedCliAgents, isCliAgent } from './skill-agents';
import { listProjectSkills, resolveProjectRoot } from './skills';
import { hashWorkflowYaml, readRepoWorkflow, writeRepoWorkflow } from './workflow-file';

const MAX_CONTEXT_LENGTH = 8192;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function projectToInput(project: ProjectConfig, workflowYaml: string): ProjectInput {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = project;
  return { ...rest, workflowYaml };
}

function resolveSource(hasBenri: boolean, hasRepo: boolean): AutopilotConfigSource {
  if (hasBenri && hasRepo) return 'both';
  if (hasBenri) return 'benri';
  if (hasRepo) return 'repo';
  return 'none';
}

function matchDependencyTaskIds(
  dependsOn: string[],
  tasks: GomindTaskInfo[],
  otherWorkspaces: ProjectSnapshot['workspaces'],
  config: WorkflowConfig | null
): { matchedWorkspaceIds: string[]; notes: string[] } {
  const matchedWorkspaceIds: string[] = [];
  const notes: string[] = [];
  for (const depId of dependsOn) {
    const depTask = tasks.find((t) => t.id.toLowerCase() === depId.toLowerCase());
    const needle = depId.toLowerCase();
    const matched = config
      ? otherWorkspaces.find((ws) => matchTaskToWorkspace({ id: depTask?.id ?? depId }, ws, config))
      : otherWorkspaces.find(
          (ws) =>
            ws.name.toLowerCase().includes(needle) ||
            (ws.branch?.toLowerCase().includes(needle) ?? false)
        );
    if (matched) {
      if (!matchedWorkspaceIds.includes(matched.id)) matchedWorkspaceIds.push(matched.id);
    } else if (depTask?.lifecycle === 'done') {
      notes.push(`${depTask.id} is already ${depTask.status ?? 'done'} (no active workspace).`);
    } else {
      const suffix = depTask?.status ? ` (${depTask.status})` : '';
      notes.push(`${depId}${suffix} has no active workspace yet.`);
    }
  }
  return { matchedWorkspaceIds, notes };
}

function evaluateSourceYamls(
  benriYaml: string | null,
  repoYaml: string | null,
  repoReadError: string | null
) {
  const benriParsed = benriYaml
    ? parseAutopilotYaml(benriYaml)
    : { ok: true as const, config: null };
  const repoParsed = repoYaml ? parseAutopilotYaml(repoYaml) : { ok: true as const, config: null };
  const parseError = !benriParsed.ok
    ? `Benri saved benri.yaml: ${benriParsed.error}`
    : !repoParsed.ok
      ? `Repository benri.yaml: ${repoParsed.error}`
      : null;

  const benriConfig = benriParsed.ok ? benriParsed.config : null;
  const repoConfig = repoParsed.ok ? repoParsed.config : null;
  const source = resolveSource(Boolean(benriYaml), Boolean(repoYaml));
  const drift =
    source === 'both' &&
    benriParsed.ok &&
    repoParsed.ok &&
    !autopilotConfigsEqual(benriConfig, repoConfig);
  const config = source === 'both' || source === 'benri' ? benriConfig : repoConfig;
  const error = parseError ?? (!benriYaml ? repoReadError : null);
  return { ok: !error, source, config, drift, benriConfig, repoConfig, error };
}

function prepareYamlUpdates(
  current: RawConfigState,
  config: AutopilotConfig,
  targets: { writeBenri: boolean; writeRepo: boolean }
):
  | { ok: true; nextBenriYaml: string | null; nextRepoYaml: string | null }
  | { ok: false; error: string } {
  try {
    return {
      ok: true,
      nextBenriYaml: targets.writeBenri ? updateAutopilotInYaml(current.benriYaml, config) : null,
      nextRepoYaml: targets.writeRepo ? updateAutopilotInYaml(current.repoYaml, config) : null,
    };
  } catch (err) {
    return { ok: false, error: errMessage(err) };
  }
}

interface RawConfigState {
  benriYaml: string | null;
  repoYaml: string | null;
  repoRoot: string | null;
  repoPath: string | null;
  repoReadError: string | null;
  snapshot: AutopilotConfigSnapshot;
}

export class AutopilotService {
  private readonly getProject: (id: string) => ProjectConfig | undefined;
  private readonly updateProject: (id: string, input: ProjectInput) => ProjectConfig;
  private readonly onProjectUpdated: (project: ProjectConfig) => void;
  private readonly monitor: Pick<
    FactoryMonitor,
    'getAllSnapshots' | 'pollProject' | 'applyWorkspaceAutopilot'
  >;
  private readonly relay: Pick<
    RelayManager,
    | 'isConnected'
    | 'listAccounts'
    | 'listAutopilotRuns'
    | 'startAutopilot'
    | 'stopAutopilot'
    | 'resumeAutopilot'
    | 'archiveAutopilotRun'
  >;
  private readonly tasks: Pick<GomindTasksService, 'getSnapshot'> &
    Partial<Pick<GomindTasksService, 'lookupTaskDependencies'>>;

  constructor(deps: {
    getProject: (id: string) => ProjectConfig | undefined;
    updateProject: (id: string, input: ProjectInput) => ProjectConfig;
    onProjectUpdated: (project: ProjectConfig) => void;
    monitor: AutopilotService['monitor'];
    relay: AutopilotService['relay'];
    tasks: AutopilotService['tasks'];
  }) {
    this.getProject = deps.getProject;
    this.updateProject = deps.updateProject;
    this.onProjectUpdated = deps.onProjectUpdated;
    this.monitor = deps.monitor;
    this.relay = deps.relay;
    this.tasks = deps.tasks;
  }

  private async inspectBothSources(project: ProjectConfig): Promise<RawConfigState> {
    const benriYaml = project.workflowYaml?.trim() ? project.workflowYaml : null;
    const repoFile = await readRepoWorkflow(project);
    const repoYaml = repoFile.ok && repoFile.yaml?.trim() ? repoFile.yaml : null;
    const repoReadError = repoFile.ok ? null : repoFile.error;
    const evaluated = evaluateSourceYamls(benriYaml, repoYaml, repoReadError);

    return {
      benriYaml,
      repoYaml,
      repoRoot: repoFile.root,
      repoPath: repoFile.path,
      repoReadError,
      snapshot: {
        ...evaluated,
        repoRoot: repoFile.root,
        repoPath: repoFile.path,
        benriHash: hashWorkflowYaml(benriYaml),
        repoHash: hashWorkflowYaml(repoYaml),
      },
    };
  }

  async getConfig(projectId: string): Promise<AutopilotConfigSnapshot> {
    const project = this.getProject(projectId);
    if (!project) {
      return {
        ok: false,
        source: 'none',
        config: null,
        repoRoot: null,
        repoPath: null,
        benriHash: null,
        repoHash: null,
        drift: false,
        benriConfig: null,
        repoConfig: null,
        error: 'Project not found.',
      };
    }
    return (await this.inspectBothSources(project)).snapshot;
  }

  async saveConfig(request: AutopilotSaveRequest): Promise<AutopilotSaveResult> {
    const project = this.getProject(request.projectId);
    if (!project) return { ok: false, code: 'failed', error: 'Project not found.' };

    let validated: AutopilotConfig;
    try {
      validated = validateAutopilotConfig(request.config);
    } catch (err) {
      return {
        ok: false,
        code: 'invalid',
        error: err instanceof AutopilotConfigError ? err.message : errMessage(err),
      };
    }

    const current = await this.inspectBothSources(project);
    const guard = this.checkSavePreconditions(current, request);
    if (guard) return guard;

    return this.commitSave(project, current, validated, request);
  }

  private checkSavePreconditions(
    current: RawConfigState,
    request: AutopilotSaveRequest
  ): AutopilotSaveResult | null {
    const { snapshot } = current;
    if (snapshot.benriHash !== request.expectedBenriHash) {
      return {
        ok: false,
        code: 'conflict',
        error: 'Benri saved benri.yaml changed externally. Reload and try again.',
        snapshot,
      };
    }
    if (snapshot.repoHash !== request.expectedRepoHash) {
      return {
        ok: false,
        code: 'conflict',
        error: 'Repository benri.yaml changed externally. Reload and try again.',
        snapshot,
      };
    }
    if (snapshot.drift && !request.allowDriftOverwrite) {
      return {
        ok: false,
        code: 'drift',
        error:
          'Benri saved benri.yaml and repository benri.yaml have different Autopilot flows. Resolve drift before saving.',
        snapshot,
      };
    }
    return null;
  }

  private resolveWriteTargets(
    current: RawConfigState,
    request: AutopilotSaveRequest
  ): { writeBenri: boolean; writeRepo: boolean } {
    switch (current.snapshot.source) {
      case 'benri':
        return { writeBenri: true, writeRepo: false };
      case 'repo':
        return { writeBenri: false, writeRepo: true };
      case 'both':
        return { writeBenri: true, writeRepo: true };
      case 'none': {
        const target = request.target ?? 'auto';
        if (target === 'benri') return { writeBenri: true, writeRepo: false };
        if (target === 'repo') return { writeBenri: false, writeRepo: true };
        return current.repoRoot && !current.repoReadError
          ? { writeBenri: false, writeRepo: true }
          : { writeBenri: true, writeRepo: false };
      }
    }
  }

  private persistBenriCopy(
    project: ProjectConfig,
    nextBenriYaml: string,
    updatedRepo: boolean
  ):
    | { ok: true; project: ProjectConfig; warning?: string }
    | { ok: false; result: AutopilotSaveResult } {
    try {
      const latestProject = this.updateProject(project.id, projectToInput(project, nextBenriYaml));
      this.onProjectUpdated(latestProject);
      return { ok: true, project: latestProject };
    } catch (err) {
      if (updatedRepo) {
        return {
          ok: true,
          project,
          warning: `Updated repository benri.yaml, but could not save Benri's local copy: ${errMessage(err)}`,
        };
      }
      return { ok: false, result: { ok: false, code: 'failed', error: errMessage(err) } };
    }
  }

  private async commitSave(
    project: ProjectConfig,
    current: RawConfigState,
    config: AutopilotConfig,
    request: AutopilotSaveRequest
  ): Promise<AutopilotSaveResult> {
    const targets = this.resolveWriteTargets(current, request);
    if (targets.writeRepo && current.repoReadError) {
      return {
        ok: false,
        code: 'failed',
        error: `Cannot update repository benri.yaml: ${current.repoReadError}`,
        snapshot: current.snapshot,
      };
    }

    const prepared = prepareYamlUpdates(current, config, targets);
    if (!prepared.ok) {
      return { ok: false, code: 'invalid', error: prepared.error, snapshot: current.snapshot };
    }

    const updated: Array<'benri' | 'repo'> = [];
    if (prepared.nextRepoYaml !== null) {
      const repoRes = await writeRepoWorkflow(
        project,
        prepared.nextRepoYaml,
        current.snapshot.repoHash
      );
      if (!repoRes.ok) {
        return {
          ok: false,
          code: repoRes.code,
          error: repoRes.error,
          snapshot: (await this.inspectBothSources(project)).snapshot,
        };
      }
      updated.push('repo');
    }

    let warning: string | undefined;
    let latestProject = project;
    if (prepared.nextBenriYaml !== null) {
      const benriRes = this.persistBenriCopy(
        project,
        prepared.nextBenriYaml,
        updated.includes('repo')
      );
      if (!benriRes.ok) return benriRes.result;
      latestProject = benriRes.project;
      warning = benriRes.warning;
      if (!warning) updated.push('benri');
    }

    const fresh = await this.inspectBothSources(latestProject);
    return { ok: true, updated, snapshot: fresh.snapshot, ...(warning ? { warning } : {}) };
  }

  async listCatalog(projectId: string): Promise<AutopilotCatalogResult> {
    const project = this.getProject(projectId);
    if (!project) {
      return { ok: false, root: null, skills: [], harnesses: [], error: 'Project not found.' };
    }
    try {
      const root = await resolveProjectRoot(project);
      if (!root) {
        return {
          ok: false,
          root: null,
          skills: [],
          harnesses: [],
          error: 'Set a repository path or Orca project in Settings → Workspaces first.',
        };
      }
      const [skills, agents] = await Promise.all([
        listProjectSkills(project, root),
        installedCliAgents(project),
      ]);
      const harnesses = agents.filter(isCliAgent);
      return { ok: true, root, skills, harnesses, error: null };
    } catch (err) {
      return { ok: false, root: null, skills: [], harnesses: [], error: errMessage(err) };
    }
  }

  async listRuns(projectId: string): Promise<{
    ok: boolean;
    runs: AutopilotRunInfo[];
    error: string | null;
  }> {
    if (!this.getProject(projectId)) {
      return { ok: false, runs: [], error: 'Project not found.' };
    }
    return this.relay.listAutopilotRuns(projectId);
  }

  async resolveDependencies(
    projectId: string,
    workspaceId: string
  ): Promise<AutopilotDependencyLookupResult> {
    const project = this.getProject(projectId);
    const snapshot = project ? this.monitor.getAllSnapshots()[project.id] : undefined;
    const workspaces = snapshot?.workspaces ?? [];
    const workspace = workspaces.find((ws) => ws.id === workspaceId);
    if (!project || !workspace?.path) {
      return {
        ok: false,
        checkedGomind: false,
        taskId: null,
        predicates: [],
        dependsOnTaskIds: [],
        matchedWorkspaceIds: [],
        notes: [],
        error: 'Workspace not found in the selected project.',
      };
    }

    try {
      const looked = this.tasks.lookupTaskDependencies
        ? await this.tasks.lookupTaskDependencies(project, workspace)
        : this.fallbackCachedDependencies(project, workspace);
      const otherWorkspaces = workspaces.filter((ws) => ws.id !== workspace.id && Boolean(ws.path));
      const { matchedWorkspaceIds, notes } = matchDependencyTaskIds(
        looked.dependsOn,
        looked.tasks,
        otherWorkspaces,
        looked.config
      );
      return {
        ok: true,
        checkedGomind: looked.checkedGomind,
        taskId: looked.taskId,
        predicates: looked.predicates,
        dependsOnTaskIds: looked.dependsOn,
        matchedWorkspaceIds,
        notes,
        error: looked.error,
      };
    } catch (err) {
      return {
        ok: false,
        checkedGomind: false,
        taskId: null,
        predicates: [],
        dependsOnTaskIds: [],
        matchedWorkspaceIds: [],
        notes: [],
        error: errMessage(err),
      };
    }
  }

  private fallbackCachedDependencies(
    project: ProjectConfig,
    workspace: ProjectSnapshot['workspaces'][number]
  ) {
    const snap = this.tasks.getSnapshot(project);
    const config = snap.config;
    const predicates = config?.gomind.fields.dependsOn?.predicates ?? [];
    const matched = config
      ? snap.tasks.find((t) => matchTaskToWorkspace(t, workspace, config))
      : undefined;
    return {
      checkedGomind: false,
      taskId: matched?.id ?? null,
      predicates,
      dependsOn: matched?.dependsOn ?? [],
      config,
      tasks: snap.tasks,
      error: null,
    };
  }

  private async resolveStepAccounts(
    project: ProjectConfig,
    harnesses: ProviderKind[]
  ): Promise<Partial<Record<ProviderKind, string>>> {
    const accounts: Partial<Record<ProviderKind, string>> = {};
    const seen = new Set<ProviderKind>();
    for (const harness of harnesses) {
      if (seen.has(harness)) continue;
      seen.add(harness);
      const accountId = project[`${harness}AccountId`]?.trim();
      if (!accountId && !project.sharedRelay) continue;
      await accountEnvironment(
        project,
        { name: 'autopilot', arguments: '', agent: harness, accountId },
        this.relay
      );
      if (accountId) accounts[harness] = accountId;
    }
    return accounts;
  }

  private linkedTaskId(
    project: ProjectConfig,
    workspace: { name: string; branch: string | null; path: string; issueRef: string | null }
  ): string | null {
    const snap = this.tasks.getSnapshot(project);
    const config = snap.config;
    if (!config) return null;
    const match = snap.tasks.find((task) => matchTaskToWorkspace(task, workspace, config));
    return match?.id ?? null;
  }

  private resolveDependencyTargets(
    project: ProjectConfig,
    selfWorkspaceId: string,
    targetIds: string[] | undefined,
    workspaces: ProjectSnapshot['workspaces']
  ): { ok: true; targets: AutopilotDependencyTarget[] } | { ok: false; error: string } {
    if (!targetIds || targetIds.length === 0) return { ok: true, targets: [] };
    if (targetIds.length > 20) {
      return { ok: false, error: 'A depend_on step supports at most 20 workspaces.' };
    }
    const seen = new Set<string>();
    const targets: AutopilotDependencyTarget[] = [];
    for (const id of targetIds) {
      if (typeof id !== 'string' || !id.trim()) continue;
      if (id === selfWorkspaceId) {
        return { ok: false, error: 'A workspace cannot depend on itself.' };
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const ws = workspaces.find((item) => item.id === id);
      if (!ws?.path) {
        return { ok: false, error: 'Selected dependency workspace was not found in this project.' };
      }
      targets.push({
        worktreePath: ws.path,
        workspaceName: ws.name,
        branch: ws.branch ?? null,
        taskId: this.linkedTaskId(project, ws),
      });
    }
    return { ok: true, targets };
  }

  private resolveSkillPlanStep(
    step: Extract<AutopilotStep, { type: 'skill' }>,
    stepIndex: number,
    evaluatorHarness: ProviderKind,
    taskId: string | null,
    depBranch: string | null,
    override: string | undefined
  ):
    | {
        ok: true;
        step: {
          stepType: 'skill';
          harness: ProviderKind;
          skill: string;
          arguments: string;
          expectedOutput?: string;
          evaluatorHarness: ProviderKind;
        };
      }
    | { ok: false; error: string } {
    const rawArgs = override !== undefined ? override : (step.arguments ?? '');
    if (!validSkillArguments(rawArgs)) {
      return { ok: false, error: `Invalid arguments for step ${stepIndex + 1} (${step.skill}).` };
    }
    const expanded = expandAutopilotArguments(rawArgs, taskId, depBranch).trim();
    if (hasTaskPlaceholders(expanded)) {
      return {
        ok: false,
        error: `Step ${stepIndex + 1} (${step.skill}) uses a task ID placeholder, but this workspace is not linked to a task. Provide an argument override before starting.`,
      };
    }
    return {
      ok: true,
      step: {
        stepType: 'skill',
        harness: step.harness,
        skill: step.skill,
        arguments: expanded,
        expectedOutput: step.expectedOutput,
        evaluatorHarness,
      },
    };
  }

  private buildPreWaitStep(
    project: ProjectConfig,
    workspaceId: string,
    workspaces: ProjectSnapshot['workspaces'],
    waitForWorkspaceIds: string[] | undefined
  ):
    | {
        ok: true;
        step: {
          stepType: 'depend_on';
          skill: string;
          dependsOn: AutopilotDependencyTarget[];
        } | null;
        depBranch: string | null;
      }
    | { ok: false; error: string } {
    if (!waitForWorkspaceIds || waitForWorkspaceIds.length === 0) {
      return { ok: true, step: null, depBranch: null };
    }
    const preDeps = this.resolveDependencyTargets(
      project,
      workspaceId,
      waitForWorkspaceIds,
      workspaces
    );
    if (!preDeps.ok) return preDeps;
    return {
      ok: true,
      step: { stepType: 'depend_on', skill: 'Wait for workspace', dependsOn: preDeps.targets },
      depBranch: preDeps.targets.find((t) => t.branch)?.branch ?? null,
    };
  }

  private resolveDependOnPlanStep(
    project: ProjectConfig,
    workspaceId: string,
    workspaces: ProjectSnapshot['workspaces'],
    step: Extract<AutopilotStep, { type: 'depend_on' }>,
    targetIds: string[] | undefined,
    hasSkillSteps: boolean
  ):
    | {
        ok: true;
        step: {
          stepType: 'depend_on';
          skill: string;
          dependsOn: AutopilotDependencyTarget[];
        } | null;
        depBranch: string | null;
      }
    | { ok: false; error: string } {
    const depRes = this.resolveDependencyTargets(project, workspaceId, targetIds, workspaces);
    if (!depRes.ok) return depRes;
    if (depRes.targets.length === 0 && hasSkillSteps) {
      return { ok: true, step: null, depBranch: null };
    }
    return {
      ok: true,
      step: { stepType: 'depend_on', skill: step.label ?? '', dependsOn: depRes.targets },
      depBranch: depRes.targets.find((t) => t.branch)?.branch ?? null,
    };
  }

  private resolveSinglePlanStep(params: {
    project: ProjectConfig;
    workspaceId: string;
    workspaces: ProjectSnapshot['workspaces'];
    step: AutopilotStep;
    stepIndex: number;
    evaluatorHarness: ProviderKind;
    taskId: string | null;
    latestDepBranch: string | null;
    hasSkillSteps: boolean;
    request: AutopilotStartRequest;
  }):
    | {
        ok: true;
        step: {
          stepType: 'skill' | 'depend_on';
          harness?: ProviderKind;
          skill?: string;
          arguments?: string;
          expectedOutput?: string;
          evaluatorHarness?: ProviderKind;
          dependsOn?: AutopilotDependencyTarget[];
        } | null;
        nextDepBranch: string | null;
      }
    | { ok: false; error: string } {
    if (params.step.type === 'depend_on') {
      const dep = this.resolveDependOnPlanStep(
        params.project,
        params.workspaceId,
        params.workspaces,
        params.step,
        params.request.stepDependencies?.[params.stepIndex],
        params.hasSkillSteps
      );
      if (!dep.ok) return dep;
      return {
        ok: true,
        step: dep.step,
        nextDepBranch: dep.depBranch ?? params.latestDepBranch,
      };
    }
    const builtSkill = this.resolveSkillPlanStep(
      params.step,
      params.stepIndex,
      params.evaluatorHarness,
      params.taskId,
      params.latestDepBranch,
      params.request.argumentOverrides?.[params.stepIndex]
    );
    if (!builtSkill.ok) return builtSkill;
    return { ok: true, step: builtSkill.step, nextDepBranch: params.latestDepBranch };
  }

  private buildResolvedSteps(
    project: ProjectConfig,
    workspace: ProjectSnapshot['workspaces'][number],
    workspaces: ProjectSnapshot['workspaces'],
    steps: AutopilotConfig['flows'][number]['steps'],
    evaluatorHarness: ProviderKind,
    taskId: string | null,
    request: AutopilotStartRequest
  ):
    | {
        ok: true;
        steps: Array<{
          stepType: 'skill' | 'depend_on';
          harness?: ProviderKind;
          skill?: string;
          arguments?: string;
          expectedOutput?: string;
          evaluatorHarness?: ProviderKind;
          dependsOn?: AutopilotDependencyTarget[];
        }>;
      }
    | { ok: false; error: string } {
    const resolvedSteps: Array<{
      stepType: 'skill' | 'depend_on';
      harness?: ProviderKind;
      skill?: string;
      arguments?: string;
      expectedOutput?: string;
      evaluatorHarness?: ProviderKind;
      dependsOn?: AutopilotDependencyTarget[];
    }> = [];
    const preWait = this.buildPreWaitStep(
      project,
      workspace.id,
      workspaces,
      request.waitForWorkspaceIds
    );
    if (!preWait.ok) return preWait;
    let latestDepBranch = preWait.depBranch;
    if (preWait.step) resolvedSteps.push(preWait.step);

    const hasSkillSteps = steps.some((step) => step.type === 'skill');
    for (let i = 0; i < steps.length; i += 1) {
      const next = this.resolveSinglePlanStep({
        project,
        workspaceId: workspace.id,
        workspaces,
        step: steps[i],
        stepIndex: i,
        evaluatorHarness,
        taskId,
        latestDepBranch,
        hasSkillSteps,
        request,
      });
      if (!next.ok) return next;
      latestDepBranch = next.nextDepBranch;
      if (next.step) resolvedSteps.push(next.step);
    }
    return { ok: true, steps: resolvedSteps };
  }

  private validateStartTarget(request: AutopilotStartRequest):
    | {
        ok: true;
        project: ProjectConfig;
        workspace: NonNullable<ProjectSnapshot['workspaces'][number]>;
        workspaces: ProjectSnapshot['workspaces'];
        context: string;
      }
    | { ok: false; error: string } {
    const project = this.getProject(request.projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    if (!this.relay.isConnected(project.id)) {
      return { ok: false, error: 'Server relay must be connected to run Autopilot.' };
    }
    const context = request.context?.trim() ?? '';
    if (context.length > MAX_CONTEXT_LENGTH || context.includes('\0')) {
      return { ok: false, error: 'Workspace context is too long or contains invalid characters.' };
    }
    const snapshot = this.monitor.getAllSnapshots()[project.id];
    const workspaces = snapshot?.workspaces ?? [];
    const workspace = workspaces.find((ws) => ws.id === request.workspaceId);
    if (!workspace?.path) {
      return { ok: false, error: 'Workspace not found in the selected project.' };
    }
    if (workspace.autopilot?.status === 'running') {
      return { ok: false, error: 'An Autopilot run is already active in this workspace.' };
    }
    return { ok: true, project, workspace, workspaces, context };
  }

  async startRun(request: AutopilotStartRequest): Promise<AutopilotStartResult> {
    const target = this.validateStartTarget(request);
    if (!target.ok) return target;
    const { project, workspace, workspaces, context } = target;

    const configSnap = await this.getConfig(project.id);
    const flow = configSnap.ok
      ? configSnap.config?.flows.find((item) => item.id === request.flowId)
      : undefined;
    if (!configSnap.ok || !configSnap.config || !flow) {
      return {
        ok: false,
        error: configSnap.error ?? 'Selected Autopilot flow was not found in benri.yaml.',
      };
    }

    const repoRoot = await resolveProjectRoot(project);
    if (!repoRoot) {
      return { ok: false, error: 'This project has no root repository path configured.' };
    }

    const evaluatorHarness = effectiveEvaluatorHarness(configSnap.config, flow);
    const skillSteps = flow.steps.filter(
      (step): step is Extract<AutopilotStep, { type: 'skill' }> => step.type === 'skill'
    );
    const neededHarnesses =
      skillSteps.length > 0 ? [...skillSteps.map((s) => s.harness), evaluatorHarness] : [];
    let accounts: Partial<Record<ProviderKind, string>>;
    try {
      accounts = await this.resolveStepAccounts(project, neededHarnesses);
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }

    const taskId = this.linkedTaskId(project, workspace);
    const built = this.buildResolvedSteps(
      project,
      workspace,
      workspaces,
      flow.steps,
      evaluatorHarness,
      taskId,
      request
    );
    if (!built.ok) return built;

    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      return { ok: false, error: 'Project settings changed. Refresh and try again.' };
    }

    const started = await this.relay.startAutopilot({
      projectId: project.id,
      flowId: flow.id,
      flowName: flow.name,
      repoRoot,
      worktreePath: workspace.path,
      accounts,
      context: context || undefined,
      steps: built.steps,
    });
    if (!started.ok) return started;

    const linkedRun: AutopilotRunInfo = { ...started.run, worktreeId: workspace.id };
    this.monitor.applyWorkspaceAutopilot(project, linkedRun);
    void this.monitor.pollProject(project, true).catch(() => {});
    return { ok: true, run: linkedRun };
  }

  async stopRun(projectId: string, runId: string): Promise<AutopilotActionResult> {
    const project = this.getProject(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const result = await this.relay.stopAutopilot(projectId, runId);
    if (result.ok) {
      if (result.run) this.monitor.applyWorkspaceAutopilot(project, result.run);
      void this.monitor.pollProject(project, true).catch(() => {});
    }
    return result;
  }

  async resumeRun(request: AutopilotResumeRequest): Promise<AutopilotActionResult> {
    const project = this.getProject(request.projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    if (request.mode !== 'retry' && request.mode !== 'continue' && request.mode !== 'skip_wait') {
      return { ok: false, error: 'Invalid resume mode.' };
    }
    if (!Number.isInteger(request.stepIndex) || request.stepIndex < 0) {
      return { ok: false, error: 'Invalid step index.' };
    }
    const result = await this.relay.resumeAutopilot(request);
    if (result.ok) {
      if (result.run) this.monitor.applyWorkspaceAutopilot(project, result.run);
      void this.monitor.pollProject(project, true).catch(() => {});
    }
    return result;
  }

  async archiveRun(projectId: string, runId: string): Promise<AutopilotActionResult> {
    const project = this.getProject(projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    const result = await this.relay.archiveAutopilotRun(projectId, runId);
    if (result.ok) {
      if (result.run) this.monitor.applyWorkspaceAutopilot(project, result.run);
      void this.monitor.pollProject(project, true).catch(() => {});
    }
    return result;
  }
}
