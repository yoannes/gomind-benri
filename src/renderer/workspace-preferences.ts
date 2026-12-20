import { type AutopilotSaveResult, isAutopilotHarness } from '../shared/autopilot';
import {
  type BenriApi,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
  type SkillSelection,
  type TaskWorkspaceResult,
  type WorkspaceRemoveRequest,
  type WorkspaceRemoveResult,
} from '../shared/types';

type Catalog = Awaited<ReturnType<BenriApi['listProjectSkills']>>;
type SkillChoice = Omit<SkillSelection, 'arguments'>;
type AutopilotChoice = { harness: ProviderKind; evaluator: 'default' | ProviderKind };

const choiceKinds = ['skillChoice', 'workspaceRemoval', 'autopilotChoice'] as const;

function projectPrefix(kind: (typeof choiceKinds)[number], projectId: string) {
  return `benri:${kind}:v1:${JSON.stringify(projectId)}:`;
}

export function skillChoiceKey(project: ProjectConfig, collection: string, userId?: string) {
  return (
    projectPrefix('skillChoice', project.id) +
    JSON.stringify([project.createdAt, collection, userId])
  );
}

export function removalChoiceKey(project: ProjectConfig, userId?: string) {
  return (
    projectPrefix('workspaceRemoval', project.id) + JSON.stringify([project.createdAt, userId])
  );
}

export function autopilotChoiceKey(project: ProjectConfig, userId?: string) {
  return projectPrefix('autopilotChoice', project.id) + JSON.stringify([project.createdAt, userId]);
}

// Compare targets in memory to avoid copying host and path details into local storage.
export function projectTargetChanged(before: ProjectConfig, after: ProjectConfig) {
  const fields = [
    'connectionType',
    'serverAddress',
    'sshUser',
    'sshPort',
    'sshIdentityFile',
    'useTailscaleSsh',
    'repositoryPath',
    'orcaMode',
    'orcaEnvironment',
    'orcaRepoId',
    'orcaRepoPath',
    'orcaBinaryPath',
  ] as const;
  return (
    Boolean(before.sharedRelay) !== Boolean(after.sharedRelay) ||
    before.gomind?.mcpUrl !== after.gomind?.mcpUrl ||
    fields.some((field) => before[field] !== after[field])
  );
}

export function parseSkillChoice(
  saved: unknown,
  project: ProjectConfig,
  catalog: Catalog
): SkillChoice | null {
  if (!saved || typeof saved !== 'object' || !('name' in saved) || !('agent' in saved)) {
    return null;
  }
  const name = catalog.skills.find((item) => item.name === saved.name)?.name;
  const agent = catalog.agents?.find((item) => item === saved.agent);
  if (!name || !agent || !('runtime' in saved)) return null;
  const { runtime } = saved;
  const accountId = 'accountId' in saved ? saved.accountId : undefined;
  if (runtime === 'orca') {
    return catalog.provider === 'orca' && accountId === undefined ? { name, agent, runtime } : null;
  }
  const provider = PROVIDER_KINDS.find((kind) => kind === agent);
  if (runtime !== 'benri' || !provider) return null;
  if (accountId === undefined) return { name, agent, runtime };
  if (
    typeof accountId !== 'string' ||
    !accountId ||
    accountId !== project[`${provider}AccountId`]
  ) {
    return null;
  }
  return { name, agent, runtime, accountId };
}

function readChoice(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw || raw.length > 4096) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function readSkillChoice(key: string, project: ProjectConfig, catalog: Catalog) {
  return parseSkillChoice(readChoice(key), project, catalog);
}

export function readAutopilotChoice(key: string): AutopilotChoice | null {
  const saved = readChoice(key);
  if (!saved || typeof saved !== 'object' || !('harness' in saved)) return null;
  if (!isAutopilotHarness(saved.harness)) return null;
  const evaluator = 'evaluator' in saved ? saved.evaluator : null;
  return {
    harness: saved.harness,
    evaluator: isAutopilotHarness(evaluator) ? evaluator : 'default',
  };
}

type RemovalChoice = Required<Pick<WorkspaceRemoveRequest, 'runHooks' | 'deleteBranch' | 'force'>>;

export function readRemovalChoice(key: string): RemovalChoice {
  const saved = readChoice(key);
  if (
    saved &&
    typeof saved === 'object' &&
    'runHooks' in saved &&
    typeof saved.runHooks === 'boolean' &&
    'deleteBranch' in saved &&
    typeof saved.deleteBranch === 'boolean' &&
    'force' in saved &&
    typeof saved.force === 'boolean'
  ) {
    return { runHooks: saved.runHooks, deleteBranch: saved.deleteBranch, force: saved.force };
  }
  return { runHooks: true, deleteBranch: false, force: false };
}

// A late success must not replace a newer choice or restore a deleted project's settings.
let nextSubmission = 0;
const lastSuccess = new Map<string, number>();

async function rememberChoice<T>(
  key: string,
  choice: SkillChoice | RemovalChoice | AutopilotChoice,
  operation: Promise<T>,
  succeeded: (result: T) => boolean
) {
  const id = ++nextSubmission;
  if (!lastSuccess.has(key)) lastSuccess.set(key, id);
  const result = await operation;
  const latest = lastSuccess.get(key);
  if (latest === undefined || latest > id || !succeeded(result)) return result;
  lastSuccess.set(key, id);
  try {
    window.localStorage.setItem(key, JSON.stringify(choice));
  } catch {
    // A preference write failure does not change the operation's result.
  }
  return result;
}

export function rememberSkillChoice(
  key: string,
  { name, agent, runtime, accountId }: SkillSelection,
  launch: Promise<TaskWorkspaceResult | undefined>
) {
  return rememberChoice(key, { name, agent, runtime, accountId }, launch, (result) =>
    Boolean(result?.ok && result.skill?.ok)
  );
}

export function rememberRemovalChoice(
  key: string,
  { runHooks, deleteBranch, force }: RemovalChoice,
  removal: Promise<WorkspaceRemoveResult>
) {
  return rememberChoice(key, { runHooks, deleteBranch, force }, removal, (result) => result.ok);
}

export function rememberAutopilotChoice(
  key: string,
  { harness, evaluator }: AutopilotChoice,
  save: Promise<AutopilotSaveResult>
) {
  return rememberChoice(key, { harness, evaluator }, save, (result) => result.ok);
}

export function forgetWorkspaceChoices(projectId: string) {
  const prefixes = choiceKinds.map((kind) => projectPrefix(kind, projectId));
  const belongsToProject = (key: string) => prefixes.some((prefix) => key.startsWith(prefix));
  for (const key of lastSuccess.keys()) {
    if (belongsToProject(key)) lastSuccess.delete(key);
  }
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (belongsToProject(key)) window.localStorage.removeItem(key);
    }
  } catch {
    // Storage may be unavailable.
  }
}
