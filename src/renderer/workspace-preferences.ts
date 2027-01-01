import { type AutopilotSaveResult, isAutopilotHarness } from '../shared/autopilot';
import { projectTarget } from '../shared/project-target';
import {
  type BenriApi,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
  type RelayAccountInfo,
  type SkillSelection,
  type TaskWorkspaceResult,
  type WorkspaceAgentCreateResult,
  type WorkspaceRemoveRequest,
  type WorkspaceRemoveResult,
} from '../shared/types';

type Catalog = Awaited<ReturnType<BenriApi['listProjectSkills']>>;
type SkillChoice = Omit<SkillSelection, 'arguments'>;
type AutopilotChoice = { harness: ProviderKind; evaluator: 'default' | ProviderKind };
type AgentChoice = { agent: ProviderKind; accountId?: string };

const choiceKinds = [
  'skillChoice',
  'workspaceRemoval',
  'autopilotChoice',
  'agentChoice',
  'agentEffort',
  'noWorkspaceStatuses',
  'sidebarCollapsed',
] as const;

function projectPrefix(kind: (typeof choiceKinds)[number], projectId: string) {
  return `benri:${kind}:v1:${JSON.stringify(projectId)}:`;
}

export function skillChoiceKey(project: ProjectConfig, collection: string, userId?: string) {
  return (
    projectPrefix('skillChoice', project.id) +
    JSON.stringify([project.createdAt, collection, userId])
  );
}

export function taskStatusFilterKey(project: ProjectConfig, collection: string, userId?: string) {
  return (
    projectPrefix('noWorkspaceStatuses', project.id) +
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

export function agentChoiceKey(project: ProjectConfig, userId?: string) {
  return projectPrefix('agentChoice', project.id) + JSON.stringify([project.createdAt, userId]);
}

export function agentEffortKey(project: ProjectConfig, owner: string | null) {
  return projectPrefix('agentEffort', project.id) + JSON.stringify([project.createdAt, owner]);
}

// Compare targets in memory to avoid copying host and path details into local storage.
export function projectTargetChanged(before: ProjectConfig, after: ProjectConfig) {
  return projectTarget(before) !== projectTarget(after);
}

function isAllowedSkillAccount(
  accountId: unknown,
  provider: ProviderKind,
  project: ProjectConfig,
  accounts?: readonly RelayAccountInfo[]
): accountId is string {
  if (typeof accountId !== 'string' || !accountId) return false;
  if (!accounts) return accountId === project[`${provider}AccountId`];
  return accounts.some(
    (account) => account.id === accountId && account.provider === provider && account.loggedIn
  );
}

export function parseSkillChoice(
  saved: unknown,
  project: ProjectConfig,
  catalog: Catalog,
  accounts?: readonly RelayAccountInfo[]
): SkillChoice | null {
  if (!saved || typeof saved !== 'object' || !('name' in saved) || !('agent' in saved)) {
    return null;
  }
  const name = catalog.skills.find((item) => item.name === saved.name)?.name;
  const agent = catalog.agents?.find((item) => item === saved.agent);
  if (!name || !agent || !('runtime' in saved)) return null;
  const { runtime } = saved;
  const accountId = 'accountId' in saved ? saved.accountId : undefined;
  const provider = PROVIDER_KINDS.find((kind) => kind === agent);
  if (runtime !== 'benri' || !provider) return null;
  if (accountId === undefined) return { name, agent, runtime };
  if (!isAllowedSkillAccount(accountId, provider, project, accounts)) return null;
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

function sidebarCollapsedKey(project: ProjectConfig) {
  return projectPrefix('sidebarCollapsed', project.id) + JSON.stringify(project.createdAt);
}

export function readSidebarCollapsed(project: ProjectConfig) {
  return readChoice(sidebarCollapsedKey(project)) === true;
}

export function saveSidebarCollapsed(project: ProjectConfig, collapsed: boolean) {
  const key = sidebarCollapsedKey(project);
  try {
    if (collapsed) window.localStorage.setItem(key, 'true');
    else window.localStorage.removeItem(key);
  } catch {
    // The sidebar still toggles for this session when storage is unavailable.
  }
}

export function readTaskStatusFilter(key: string): string[] {
  const saved = readChoice(key);
  return Array.isArray(saved) && saved.every((value) => typeof value === 'string') ? saved : [];
}

export function saveTaskStatusFilter(key: string, statuses: string[]) {
  try {
    if (statuses.length) window.localStorage.setItem(key, JSON.stringify(statuses));
    else window.localStorage.removeItem(key);
  } catch {
    // The current filter still works when storage is unavailable.
  }
}

export function readSkillChoice(
  key: string,
  project: ProjectConfig,
  catalog: Catalog,
  accounts?: readonly RelayAccountInfo[]
) {
  return parseSkillChoice(readChoice(key), project, catalog, accounts);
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

export function readAgentChoice(key: string): AgentChoice | null {
  const saved = readChoice(key);
  if (!saved || typeof saved !== 'object' || !('agent' in saved)) return null;
  const agent = PROVIDER_KINDS.find((kind) => kind === saved.agent);
  if (!agent) return null;
  const rawAccount = 'accountId' in saved ? saved.accountId : undefined;
  if (rawAccount === undefined) return { agent };
  return typeof rawAccount === 'string' && rawAccount ? { agent, accountId: rawAccount } : null;
}

export type RemovalChoice = Required<Pick<WorkspaceRemoveRequest, 'deleteBranch' | 'force'>>;

export function readRemovalChoice(key: string): RemovalChoice {
  const saved = readChoice(key);
  if (
    saved &&
    typeof saved === 'object' &&
    'deleteBranch' in saved &&
    typeof saved.deleteBranch === 'boolean' &&
    'force' in saved &&
    typeof saved.force === 'boolean'
  ) {
    return { deleteBranch: saved.deleteBranch, force: saved.force };
  }
  return { deleteBranch: false, force: false };
}

// A late success must not replace a newer choice or restore a deleted project's settings.
let nextSubmission = 0;
const lastSuccess = new Map<string, number>();

async function rememberChoice<T>(
  key: string,
  choice: SkillChoice | RemovalChoice | AutopilotChoice | AgentChoice,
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
  { deleteBranch, force }: RemovalChoice,
  removal: Promise<WorkspaceRemoveResult>
) {
  return rememberChoice(key, { deleteBranch, force }, removal, (result) => result.ok);
}

export function rememberAutopilotChoice(
  key: string,
  { harness, evaluator }: AutopilotChoice,
  save: Promise<AutopilotSaveResult>
) {
  return rememberChoice(key, { harness, evaluator }, save, (result) => result.ok);
}

export function rememberAgentChoice(
  key: string,
  { agent, accountId }: AgentChoice,
  launch: Promise<WorkspaceAgentCreateResult>
) {
  return rememberChoice(
    key,
    accountId ? { agent, accountId } : { agent },
    launch,
    (result) => result.ok
  );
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
