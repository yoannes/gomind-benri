import {
  type ActiveAutopilotStep,
  type AutopilotActionResult,
  type AutopilotAgentConfig,
  type AutopilotCatalogResult,
  type AutopilotConfig,
  AutopilotConfigError,
  type AutopilotConfigSnapshot,
  type AutopilotConfigSource,
  type AutopilotDependencyLookupResult,
  type AutopilotDependencyTarget,
  type AutopilotEnvSaveRequest,
  type AutopilotEnvSnapshot,
  type AutopilotEvaluatorConfig,
  type AutopilotResumeRequest,
  type AutopilotRunInfo,
  type AutopilotSaveRequest,
  type AutopilotSaveResult,
  type AutopilotStartRequest,
  type AutopilotStartResult,
  type AutopilotStep,
  autopilotProviders,
  effectiveEvaluator,
  expandAutopilotArguments,
  hasTaskPlaceholders,
  parseAutopilotYaml,
  selectActiveAutopilotSteps,
  updateAutopilotInYaml,
  validateAutopilotConfig,
  validateAutopilotEnvEntries,
} from '../../src/shared/autopilot';
import { hasModelSettings, modelSettings } from '../../src/shared/autopilot-model';
import { validSkillArguments } from '../../src/shared/skills';
import { unresolvedDependencyNote } from '../../src/shared/task-status';
import type {
  GomindTaskInfo,
  ProjectConfig,
  ProjectInput,
  ProjectSnapshot,
  ProviderKind,
  WorkflowConfig,
} from '../../src/shared/types';
import { chooseWorkflowYaml, matchTaskToWorkspace } from '../../src/shared/workflow';
import { resolveAutopilotAccounts } from './autopilot-accounts';
import {
  type PlanStep,
  type RecoveryPlan,
  type ReviewScope,
  reviewScope,
} from './autopilot-review';
import type { GomindTasksService } from './gomind-tasks';
import type { FactoryMonitor } from './monitor';
import type { RelayManager } from './relay-manager';
import { normPath } from './session-merge';
import { installedCliAgents, isCliAgent } from './skill-agents';
import { listProjectSkills } from './skills';
import { hashWorkflowYaml, readRepoWorkflow, writeRepoWorkflow } from './workflow-file';

const MAX_CONTEXT_LENGTH = 8192;

function selectStepsForStart(
  flowSteps: AutopilotConfig['flows'][number]['steps'],
  request: AutopilotStartRequest
):
  | {
      ok: true;
      activeSteps: ActiveAutopilotStep[];
      activeFlowSteps: AutopilotStep[];
      hasWorkSteps: boolean;
    }
  | { ok: false; error: string } {
  const parsedSkipped = parseSkipStepIndices(request.skipStepIndices, flowSteps.length);
  if (!parsedSkipped.ok) return parsedSkipped;
  const activeSteps = selectActiveAutopilotSteps(flowSteps, parsedSkipped.skipped);
  const activeFlowSteps = activeSteps.map((entry) => entry.step);
  if (activeFlowSteps.length === 0 && !request.waitForWorkspaceIds?.length) {
    return { ok: false, error: 'Select at least one step to run.' };
  }
  return {
    ok: true,
    activeSteps,
    activeFlowSteps,
    hasWorkSteps: flowSteps.some((step) => step.type !== 'depend_on'),
  };
}

function buildRecoveryPlan(evaluator: AutopilotEvaluatorConfig): RecoveryPlan | undefined {
  const maxAttempts = evaluator.recoveryAttempts ?? 0;
  if (maxAttempts <= 0) return undefined;
  return {
    harness: evaluator.harness,
    ...(hasModelSettings(evaluator) ? { settings: modelSettings(evaluator) } : {}),
    maxAttempts,
  };
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseSkipStepIndices(
  raw: unknown,
  stepCount: number
): { ok: true; skipped: Set<number> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, skipped: new Set() };
  if (!Array.isArray(raw) || raw.length > stepCount) {
    return { ok: false, error: 'Invalid skipped step selection.' };
  }
  const skipped = new Set<number>();
  for (const value of raw) {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= stepCount ||
      skipped.has(value)
    ) {
      return { ok: false, error: 'Invalid skipped step selection.' };
    }
    skipped.add(value);
  }
  return { ok: true, skipped };
}

function projectToInput(project: ProjectConfig, workflowYaml: string): ProjectInput {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = project;
  return { ...rest, workflowYaml };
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
    } else {
      notes.push(unresolvedDependencyNote(depId, depTask, config));
    }
  }
  return { matchedWorkspaceIds, notes };
}

function evaluateSourceYamls(
  benriYaml: string | null,
  repoYaml: string | null,
  repoReadError: string | null
) {
  const chosen = chooseWorkflowYaml(benriYaml, repoYaml);
  if (!chosen) {
    return {
      ok: !repoReadError,
      source: 'none' as const,
      config: null,
      error: repoReadError,
    };
  }
  const source: AutopilotConfigSource = chosen.source === 'repository' ? 'repo' : 'benri';
  const parsed = parseAutopilotYaml(chosen.yaml);
  if (!parsed.ok) {
    const label = source === 'repo' ? 'Repository benri.yaml' : 'Benri saved benri.yaml';
    return { ok: false, source, config: null, error: `${label}: ${parsed.error}` };
  }
  return { ok: true, source, config: parsed.config, error: null };
}

function prepareYamlUpdate(
  existingYaml: string | null,
  config: AutopilotConfig
): { ok: true; nextYaml: string } | { ok: false; error: string } {
  try {
    return { ok: true, nextYaml: updateAutopilotInYaml(existingYaml, config) };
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
    | 'getAutopilotEnv'
    | 'saveAutopilotEnv'
    | 'listAutopilotRuns'
    | 'startAutopilot'
    | 'stopAutopilot'
    | 'resumeAutopilot'
    | 'archiveAutopilotRun'
  >;
  private readonly tasks: Pick<GomindTasksService, 'getSnapshot'> &
    Partial<Pick<GomindTasksService, 'lookupTaskDependencies'>>;
  private readonly prepareGomindMcpUrl?: (project: ProjectConfig) => Promise<string | null>;

  constructor(deps: {
    getProject: (id: string) => ProjectConfig | undefined;
    updateProject: (id: string, input: ProjectInput) => ProjectConfig;
    onProjectUpdated: (project: ProjectConfig) => void;
    monitor: AutopilotService['monitor'];
    relay: AutopilotService['relay'];
    tasks: AutopilotService['tasks'];
    prepareGomindMcpUrl?: AutopilotService['prepareGomindMcpUrl'];
  }) {
    this.getProject = deps.getProject;
    this.updateProject = deps.updateProject;
    this.onProjectUpdated = deps.onProjectUpdated;
    this.monitor = deps.monitor;
    this.relay = deps.relay;
    this.tasks = deps.tasks;
    this.prepareGomindMcpUrl = deps.prepareGomindMcpUrl;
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
    if (snapshot.repoHash !== request.expectedRepoHash) {
      return {
        ok: false,
        code: 'conflict',
        error: 'Repository benri.yaml changed externally. Reload and try again.',
        snapshot,
      };
    }
    if (snapshot.source !== 'repo' && snapshot.benriHash !== request.expectedBenriHash) {
      return {
        ok: false,
        code: 'conflict',
        error: 'Benri saved benri.yaml changed externally. Reload and try again.',
        snapshot,
      };
    }
    return null;
  }

  private resolveWriteTarget(
    current: RawConfigState,
    request: AutopilotSaveRequest
  ): 'repo' | 'benri' {
    if (current.snapshot.source === 'repo') return 'repo';
    if (current.snapshot.source === 'benri') return 'benri';
    const target = request.target ?? 'auto';
    if (target === 'benri') return 'benri';
    if (target === 'repo') return 'repo';
    return current.repoRoot && !current.repoReadError ? 'repo' : 'benri';
  }

  private persistBenriCopy(
    project: ProjectConfig,
    nextBenriYaml: string
  ): { ok: true; project: ProjectConfig } | { ok: false; result: AutopilotSaveResult } {
    try {
      const latestProject = this.updateProject(project.id, projectToInput(project, nextBenriYaml));
      this.onProjectUpdated(latestProject);
      return { ok: true, project: latestProject };
    } catch (err) {
      return { ok: false, result: { ok: false, code: 'failed', error: errMessage(err) } };
    }
  }

  private async commitSave(
    project: ProjectConfig,
    current: RawConfigState,
    config: AutopilotConfig,
    request: AutopilotSaveRequest
  ): Promise<AutopilotSaveResult> {
    const target = this.resolveWriteTarget(current, request);
    if (target === 'repo' && current.repoReadError) {
      return {
        ok: false,
        code: 'failed',
        error: `Cannot update repository benri.yaml: ${current.repoReadError}`,
        snapshot: current.snapshot,
      };
    }

    const existingYaml = target === 'repo' ? current.repoYaml : current.benriYaml;
    const prepared = prepareYamlUpdate(existingYaml, config);
    if (!prepared.ok) {
      return { ok: false, code: 'invalid', error: prepared.error, snapshot: current.snapshot };
    }

    if (target === 'repo') {
      const repoRes = await writeRepoWorkflow(
        project,
        prepared.nextYaml,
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
      const fresh = await this.inspectBothSources(project);
      return { ok: true, updated: ['repo'], snapshot: fresh.snapshot };
    }

    const benriRes = this.persistBenriCopy(project, prepared.nextYaml);
    if (!benriRes.ok) return benriRes.result;
    const fresh = await this.inspectBothSources(benriRes.project);
    return { ok: true, updated: ['benri'], snapshot: fresh.snapshot };
  }

  async listCatalog(projectId: string): Promise<AutopilotCatalogResult> {
    const project = this.getProject(projectId);
    if (!project) {
      return { ok: false, root: null, skills: [], harnesses: [], error: 'Project not found.' };
    }
    try {
      const root = project.repositoryPath?.trim();
      if (!root) {
        return {
          ok: false,
          root: null,
          skills: [],
          harnesses: [],
          error: 'Set a repository path in Settings → Workspaces first.',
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

  async getEnv(projectId: string): Promise<AutopilotEnvSnapshot> {
    const project = this.getProject(projectId);
    if (!project) {
      return { ok: false, canEdit: false, entries: [], error: 'Project not found.' };
    }
    const repoRoot = project.repositoryPath?.trim();
    if (!repoRoot) {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: 'Set a repository path in Settings → Workspaces first.',
      };
    }
    return this.relay.getAutopilotEnv(project.id, repoRoot);
  }

  async saveEnv(request: AutopilotEnvSaveRequest): Promise<AutopilotEnvSnapshot> {
    const project = this.getProject(request.projectId);
    if (!project) {
      return { ok: false, canEdit: false, entries: [], error: 'Project not found.' };
    }
    const repoRoot = project.repositoryPath?.trim();
    if (!repoRoot) {
      return {
        ok: false,
        canEdit: false,
        entries: [],
        error: 'Set a repository path in Settings → Workspaces first.',
      };
    }
    const validationErr = validateAutopilotEnvEntries(request.entries);
    if (validationErr) {
      return { ok: false, canEdit: true, entries: [], error: validationErr };
    }
    const cleaned = request.entries.map((entry) => ({
      name: entry.name.trim(),
      secret: entry.secret,
      ...(entry.keepExisting ? { keepExisting: true } : { value: entry.value ?? '' }),
    }));
    return this.relay.saveAutopilotEnv(project.id, repoRoot, cleaned);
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
    evaluator: AutopilotAgentConfig,
    taskId: string | null,
    depBranch: string | null,
    override: string | undefined
  ):
    | {
        ok: true;
        step: Extract<PlanStep, { stepType: 'skill' }>;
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
        ...modelSettings(step),
        skill: step.skill,
        arguments: expanded,
        expectedOutput: step.expectedOutput,
        evaluatorHarness: evaluator.harness,
        ...(hasModelSettings(evaluator) && { evaluatorSettings: modelSettings(evaluator) }),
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
    hasWorkSteps: boolean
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
    if (depRes.targets.length === 0 && hasWorkSteps) {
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
    evaluator: AutopilotAgentConfig;
    taskId: string | null;
    latestDepBranch: string | null;
    hasWorkSteps: boolean;
    request: AutopilotStartRequest;
  }):
    | {
        ok: true;
        step: PlanStep | null;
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
        params.hasWorkSteps
      );
      if (!dep.ok) return dep;
      return {
        ok: true,
        step: dep.step,
        nextDepBranch: dep.depBranch ?? params.latestDepBranch,
      };
    }
    if (params.step.type === 'code_review') {
      const { type, ...settings } = params.step;
      return {
        ok: true,
        step: { stepType: type, ...settings },
        nextDepBranch: params.latestDepBranch,
      };
    }
    const builtSkill = this.resolveSkillPlanStep(
      params.step,
      params.stepIndex,
      params.evaluator,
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
    activeSteps: ActiveAutopilotStep[],
    hasWorkSteps: boolean,
    evaluator: AutopilotAgentConfig,
    taskId: string | null,
    request: AutopilotStartRequest
  ):
    | {
        ok: true;
        steps: Array<PlanStep>;
      }
    | { ok: false; error: string } {
    const resolvedSteps: Array<PlanStep> = [];
    const preWait = this.buildPreWaitStep(
      project,
      workspace.id,
      workspaces,
      request.waitForWorkspaceIds
    );
    if (!preWait.ok) return preWait;
    let latestDepBranch = preWait.depBranch;
    if (preWait.step) resolvedSteps.push(preWait.step);

    for (const entry of activeSteps) {
      const next = this.resolveSinglePlanStep({
        project,
        workspaceId: workspace.id,
        workspaces,
        step: entry.step,
        stepIndex: entry.stepIndex,
        evaluator,
        taskId,
        latestDepBranch,
        hasWorkSteps,
        request,
      });
      if (!next.ok) return next;
      latestDepBranch = next.nextDepBranch;
      if (next.step) resolvedSteps.push(next.step);
    }
    if (resolvedSteps.length === 0) {
      return { ok: false, error: 'Select at least one step to run.' };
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

  private async resolveGomindMcpUrl(project: ProjectConfig): Promise<string | undefined> {
    if (!this.prepareGomindMcpUrl) return undefined;
    try {
      return (await this.prepareGomindMcpUrl(project)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async prepareStartResources(params: {
    project: ProjectConfig;
    repoRoot: string;
    workspace: ProjectSnapshot['workspaces'][number];
    workflowYaml: string | null;
    flow: AutopilotConfig['flows'][number];
    activeFlowSteps: AutopilotStep[];
    evaluatorHarness: ProviderKind;
    recoveryAttempts: number;
    serverDefaultProviders: ProviderKind[] | undefined;
  }): Promise<
    | { ok: true; accounts: Partial<Record<ProviderKind, string>>; review?: ReviewScope }
    | { ok: false; error: string }
  > {
    try {
      const review = params.activeFlowSteps.some((step) => step.type === 'code_review')
        ? await reviewScope(params.project, params.repoRoot, params.workspace, params.workflowYaml)
        : undefined;
      const accounts = await resolveAutopilotAccounts(
        params.project,
        autopilotProviders(
          { ...params.flow, steps: params.activeFlowSteps },
          params.evaluatorHarness,
          params.recoveryAttempts
        ),
        this.relay,
        params.serverDefaultProviders
      );
      return { ok: true, accounts, review };
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
  }

  private async loadStartFlow(
    project: ProjectConfig,
    flowId: string
  ): Promise<
    | {
        ok: true;
        config: AutopilotConfig;
        flow: AutopilotConfig['flows'][number];
        workflowYaml: string | null;
      }
    | { ok: false; error: string }
  > {
    const { snapshot: configSnap, benriYaml, repoYaml } = await this.inspectBothSources(project);
    const flow = configSnap.ok
      ? configSnap.config?.flows.find((item) => item.id === flowId)
      : undefined;
    if (!configSnap.ok || !configSnap.config || !flow) {
      return {
        ok: false,
        error: configSnap.error ?? 'Selected Autopilot flow was not found in benri.yaml.',
      };
    }
    return {
      ok: true,
      config: configSnap.config,
      flow,
      workflowYaml: chooseWorkflowYaml(benriYaml, repoYaml)?.yaml ?? null,
    };
  }

  async startRun(request: AutopilotStartRequest): Promise<AutopilotStartResult> {
    const target = this.validateStartTarget(request);
    if (!target.ok) return target;
    const { project, workspace, workspaces, context } = target;

    const loaded = await this.loadStartFlow(project, request.flowId);
    if (!loaded.ok) return loaded;
    const { config, flow, workflowYaml } = loaded;

    const repoRoot = project.repositoryPath?.trim();
    if (!repoRoot) {
      return { ok: false, error: 'This project has no root repository path configured.' };
    }

    const selected = selectStepsForStart(flow.steps, request);
    if (!selected.ok) return selected;
    const { activeSteps, activeFlowSteps, hasWorkSteps } = selected;

    const evaluator = effectiveEvaluator(config, flow);
    const recovery = buildRecoveryPlan(evaluator);
    const resources = await this.prepareStartResources({
      project,
      repoRoot,
      workspace,
      workflowYaml,
      flow,
      activeFlowSteps,
      evaluatorHarness: evaluator.harness,
      recoveryAttempts: recovery?.maxAttempts ?? 0,
      serverDefaultProviders: request.serverDefaultProviders,
    });
    if (!resources.ok) return resources;
    const { accounts, review } = resources;

    const taskId = this.linkedTaskId(project, workspace);
    const built = this.buildResolvedSteps(
      project,
      workspace,
      workspaces,
      activeSteps,
      hasWorkSteps,
      evaluator,
      taskId,
      request
    );
    if (!built.ok) return built;

    if (this.getProject(project.id)?.updatedAt !== project.updatedAt) {
      return { ok: false, error: 'Project settings changed. Refresh and try again.' };
    }

    const gomindMcpUrl = await this.resolveGomindMcpUrl(project);

    const started = await this.relay.startAutopilot({
      projectId: project.id,
      flowId: flow.id,
      flowName: flow.name,
      repoRoot,
      worktreePath: workspace.path,
      accounts,
      context: context || undefined,
      steps: built.steps,
      baselineFailures: config.baselineFailures,
      testAttempts: evaluator.recoveryAttempts ?? 2,
      ...(review && { review: { ...review, taskId: taskId ?? undefined } }),
      ...(recovery && { recovery }),
      ...(taskId && { taskId }),
      gomindMcpUrl,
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

  private findCachedRun(
    projectId: string,
    runId: string
  ): { run: AutopilotRunInfo; workspace?: ProjectSnapshot['workspaces'][number] } | null {
    const snapshot = this.monitor.getAllSnapshots()[projectId];
    if (!snapshot) return null;
    const run =
      snapshot.autopilotRuns?.find((item) => item.runId === runId) ??
      snapshot.workspaces.map((ws) => ws.autopilot).find((item) => item?.runId === runId);
    if (!run) return null;
    const workspace = snapshot.workspaces.find(
      (ws) => normPath(ws.path) === normPath(run.worktreePath)
    );
    return { run, workspace };
  }

  private async resolveResumePlanUpdate(
    project: ProjectConfig,
    runId: string
  ): Promise<
    { recovery?: RecoveryPlan | null; recoveryAccountId?: string; taskId?: string } | undefined
  > {
    const cached = this.findCachedRun(project.id, runId);
    if (!cached) return undefined;
    const taskId = cached.workspace
      ? (this.linkedTaskId(project, cached.workspace) ?? undefined)
      : undefined;
    try {
      const { snapshot: configSnap } = await this.inspectBothSources(project);
      if (!configSnap.ok || !configSnap.config) {
        return taskId ? { taskId } : undefined;
      }
      const flow = configSnap.config.flows.find((item) => item.id === cached.run.flowId);
      if (!flow) return taskId ? { taskId } : undefined;
      const evaluator = effectiveEvaluator(configSnap.config, flow);
      const recovery = buildRecoveryPlan(evaluator) ?? null;
      let recoveryAccountId: string | undefined;
      if (recovery) {
        const accounts = await resolveAutopilotAccounts(
          project,
          [recovery.harness],
          this.relay
        ).catch(() => ({}) as Partial<Record<ProviderKind, string>>);
        recoveryAccountId = accounts[recovery.harness];
      }
      return { recovery, recoveryAccountId, taskId };
    } catch {
      return taskId ? { taskId } : undefined;
    }
  }

  private repairTargetChanged(project: ProjectConfig, request: AutopilotResumeRequest): boolean {
    if (request.mode !== 'repair_review') return false;
    const cached = this.findCachedRun(project.id, request.runId);
    return (
      this.getProject(project.id)?.updatedAt !== project.updatedAt ||
      !cached?.workspace?.path ||
      cached.run.readOnly ||
      cached.run.archived
    );
  }

  async resumeRun(request: AutopilotResumeRequest): Promise<AutopilotActionResult> {
    const project = this.getProject(request.projectId);
    if (!project) return { ok: false, error: 'Project not found.' };
    if (!['retry', 'continue', 'skip_wait', 'recheck', 'repair_review'].includes(request.mode)) {
      return { ok: false, error: 'Invalid resume mode.' };
    }
    if (!Number.isSafeInteger(request.stepIndex) || request.stepIndex < 0) {
      return { ok: false, error: 'Invalid step index.' };
    }
    if (
      (request.mode === 'recheck' || request.mode === 'repair_review') &&
      (!Number.isSafeInteger(request.expectedAttempt) || request.expectedAttempt < 1)
    ) {
      return { ok: false, error: 'Invalid Autopilot verdict. Refresh the run and try again.' };
    }
    const refreshError = 'Refresh this workspace before retrying the review.';
    if (this.repairTargetChanged(project, request)) return { ok: false, error: refreshError };
    const gomindMcpUrl =
      request.mode === 'skip_wait' ? undefined : await this.resolveGomindMcpUrl(project);
    const resumePlan =
      request.mode === 'skip_wait'
        ? undefined
        : await this.resolveResumePlanUpdate(project, request.runId);
    if (this.repairTargetChanged(project, request)) return { ok: false, error: refreshError };
    const result = await this.relay.resumeAutopilot(request, gomindMcpUrl, resumePlan);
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
