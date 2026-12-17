import {
  type BenriApi,
  PROVIDER_KINDS,
  type ProjectConfig,
  type SkillSelection,
  type TaskWorkspaceResult,
} from '../shared/types';

type Catalog = Awaited<ReturnType<BenriApi['listProjectSkills']>>;
type SkillChoice = Omit<SkillSelection, 'arguments'>;

function projectPrefix(kind: 'skillChoice', projectId: string) {
  return `benri:${kind}:v1:${JSON.stringify(projectId)}:`;
}

export function skillChoiceKey(project: ProjectConfig, collection: string, userId?: string) {
  return (
    projectPrefix('skillChoice', project.id) +
    JSON.stringify([project.createdAt, collection, userId])
  );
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

// A late success must not replace a newer choice or restore a deleted project's settings.
let nextSubmission = 0;
const lastSuccess = new Map<string, number>();

async function rememberChoice<T>(
  key: string,
  choice: SkillChoice,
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

export function forgetWorkspaceChoices(projectId: string) {
  const skill = projectPrefix('skillChoice', projectId);
  const belongsToProject = (key: string) => key.startsWith(skill);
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
