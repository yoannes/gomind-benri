import { taskStatusLabel } from './task-status';
import type {
  ContainerInfo,
  GomindTaskInfo,
  GomindUserInfo,
  TaskLifecycleBucket,
  WorkflowConfig,
  WorkspaceAttentionKind,
  WorkspaceInfo,
} from './types';

export { parseWorkflowYaml } from './workflow-config';

type WorkflowYamlSource = 'project' | 'repository';

export interface ChosenWorkflowYaml {
  yaml: string;
  source: WorkflowYamlSource;
}

/** Prefer a non-empty benri.yaml from the repository root. Fall back to the copy saved in Benri. */
export function chooseWorkflowYaml(
  saved: string | null | undefined,
  repo: string | null | undefined
): ChosenWorkflowYaml | null {
  const repoTrim = repo?.trim() ?? '';
  if (repoTrim) return { yaml: repoTrim, source: 'repository' };
  const savedTrim = saved?.trim() ?? '';
  if (savedTrim) return { yaml: savedTrim, source: 'project' };
  return null;
}

/** Editable example. The draft agent gets the field structure without these sample values. */
export function buildDefaultWorkflowYaml(collection = 'tasks'): string {
  const col = collection.trim() || 'tasks';
  return `version: 1

gomind:
  collection: ${JSON.stringify(col)}
  indexSubject: ${JSON.stringify(`index:${col}`)}
  entityType: task
  taskIdPattern: '^task:(.+)$'

  # Add an optional label to any field to change its display name in Benri.
  fields:
    title:
      predicate: title
      locale: en
    description:
      predicate: description
      locale: en
    status:
      predicate: status
      label: null # For example, "Stage"
    assignee:
      predicate: assignee
    priority:
      predicate: priority
    labels:
      predicate: labels
    prUrl:
      predicate: pr_url
    updatedAt:
      predicate: updated_on
    parent:
      predicate: parent
    dependsOn:
      predicates: [depends_on, blocked_by]
    comments:
      linkPredicate: comment
      backlinkPredicate: task
      subjectPattern: "comment:{id}-{index}"
      bodyPredicate: body
      bodyLocale: en
      bilingualLocales: [en, pt]
      authorPredicate: author
      createdAtPredicate: created_on

  # Map exact status names from this collection. Unmapped names still appear in filters.
  statuses:
    queued: []
    active: []
    review: []
    done: []

  # Optional display names keyed by the original GoMind status.
  statusLabels: {}

  writes:
    changeStatusPredicate: change_status
    defaultAuthor: ""

  assignees: []

workspaceLink:
  branchPattern: "{id_lower}"
  namePattern: "{id}"

workspaceCreate:
  enabled: true
  worktreeRoot: ../worktrees
  allowedStatuses: [] # Automatic status changes and skill launches only. Omit for queued and active.
  baseBranch: null
  statusAfterCreate: null
  skill:
    enabled: true
    default: null
    arguments: "{id_lower}"
    agent: claude
    autoRun: false

attention:
  idleAfterMinutes: 15
  staleStackStatuses: [] # Omit this line to use all mapped terminal statuses.
  hideUnlinkedStatuses: []
  defaultGroupBy: attention
`;
}

export function extractTaskIdFromSubject(subject: string, config: WorkflowConfig): string | null {
  try {
    const re = new RegExp(config.gomind.taskIdPattern, 'i');
    const match = subject.match(re);
    if (!match) return null;
    const captured = (match[1] ?? match[0]).trim();
    return captured || null;
  } catch {
    return null;
  }
}

export function extractLocalizedText(raw: string, locale?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return trimmed;
    const localized = locale && parsed[locale];
    if (typeof localized === 'string' && localized) return localized.trim();
    if (typeof parsed.en === 'string' && parsed.en) return parsed.en.trim();
    const first = Object.values(parsed).find(
      (value): value is string => typeof value === 'string' && !!value.trim()
    );
    return first?.trim() ?? trimmed;
  } catch {
    return trimmed;
  }
}

export function formatLocalizedText(text: string, bilingualLocales?: string[]): string {
  const cleaned = text.trim();
  if (!bilingualLocales || bilingualLocales.length === 0) {
    return cleaned;
  }
  const obj: Record<string, string> = {};
  for (const loc of bilingualLocales) {
    obj[loc] = cleaned;
  }
  return JSON.stringify(obj);
}

const UNSAFE_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readJsonPath(raw: string, jsonPath: string): unknown {
  let curr: unknown = parseJsonObject(raw);
  if (!curr) return undefined;
  for (const key of jsonPath.split('.')) {
    if (!key || UNSAFE_JSON_KEYS.has(key)) return undefined;
    if (!curr || typeof curr !== 'object' || Array.isArray(curr)) return undefined;
    if (!Object.hasOwn(curr, key)) return undefined;
    curr = (curr as Record<string, unknown>)[key];
  }
  return curr;
}

export function extractLocalizedFieldText(raw: string, jsonPath?: string, locale?: string): string {
  if (!jsonPath) return extractLocalizedText(raw, locale);
  const value = readJsonPath(raw, jsonPath);
  if (typeof value === 'string') return extractLocalizedText(value, locale);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return extractLocalizedText(JSON.stringify(value), locale);
  }
  return '';
}

export function extractScalarFieldText(raw: string, jsonPath?: string): string | null {
  if (!jsonPath) return raw.trim() || null;
  const value = readJsonPath(raw, jsonPath);
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function splitLabelString(raw: string): string[] {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return raw.split(',');
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list)
      ? list.filter((value): value is string => typeof value === 'string')
      : [raw];
  } catch {
    return [raw];
  }
}

export function extractListFieldValues(raw: string, jsonPath?: string): string[] {
  const source = jsonPath ? readJsonPath(raw, jsonPath) : splitLabelString(raw.trim());
  const list = Array.isArray(source)
    ? source.filter((item): item is string => typeof item === 'string')
    : typeof source === 'string'
      ? splitLabelString(source.trim())
      : [];
  return list.map((item) => item.trim()).filter(Boolean);
}

export function setJsonPath(
  target: Record<string, unknown>,
  jsonPath: string,
  value: unknown
): boolean {
  const parts = jsonPath.split('.');
  if (parts.some((part) => !part || UNSAFE_JSON_KEYS.has(part))) return false;
  let curr = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const existing = Object.hasOwn(curr, key) ? curr[key] : undefined;
    if (existing == null) {
      const next: Record<string, unknown> = {};
      curr[key] = next;
      curr = next;
    } else if (typeof existing === 'object' && !Array.isArray(existing)) {
      curr = existing as Record<string, unknown>;
    } else {
      return false;
    }
  }
  curr[parts[parts.length - 1]] = value;
  return true;
}

export function updateJsonObjectField(
  raw: string,
  jsonPath: string,
  value: unknown
): string | null {
  const obj = parseJsonObject(raw);
  if (!obj || !setJsonPath(obj, jsonPath, value)) return null;
  return JSON.stringify(obj);
}

export function formatLocalizedJsonValue(
  text: string,
  bilingualLocales?: string[]
): string | Record<string, string> {
  const cleaned = text.trim();
  if (!bilingualLocales || bilingualLocales.length === 0) return cleaned;
  const obj: Record<string, string> = {};
  for (const loc of bilingualLocales) {
    obj[loc] = cleaned;
  }
  return obj;
}

export function getTaskLifecycleBucket(
  status: string | null,
  config: WorkflowConfig
): TaskLifecycleBucket {
  if (!status) return 'unknown';
  const low = status.trim().toLowerCase();
  if (config.gomind.statuses.active.some((s) => s.toLowerCase() === low)) return 'active';
  if (config.gomind.statuses.review.some((s) => s.toLowerCase() === low)) return 'review';
  if (config.gomind.statuses.done.some((s) => s.toLowerCase() === low)) return 'done';
  if (config.gomind.statuses.queued.some((s) => s.toLowerCase() === low)) return 'queued';
  return 'unknown';
}

export function allConfiguredStatuses(config: WorkflowConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [
    config.gomind.statuses.queued,
    config.gomind.statuses.active,
    config.gomind.statuses.review,
    config.gomind.statuses.done,
  ]) {
    for (const s of list) {
      const low = s.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        out.push(s);
      }
    }
  }
  return out;
}

export function expandPattern(pattern: string, taskId: string): string {
  return pattern.replace(/\{id(_lower|_upper)?\}/g, (_, modifier) => {
    if (modifier === '_lower') return taskId.toLowerCase();
    if (modifier === '_upper') return taskId.toUpperCase();
    return taskId;
  });
}

export function taskWorkspaceNames(taskId: string, config: WorkflowConfig) {
  return {
    branch: expandPattern(config.workspaceLink.branchPattern, taskId.trim()),
    name: expandPattern(config.workspaceLink.namePattern, taskId.trim()),
  };
}

type WorkspaceLinkFields = Pick<WorkspaceInfo, 'name' | 'branch' | 'path' | 'issueRef'>;

export function matchTaskToWorkspace(
  task: Pick<GomindTaskInfo, 'id'>,
  workspace: WorkspaceLinkFields,
  config: WorkflowConfig
): boolean {
  const taskId = task.id.trim();
  if (!taskId) return false;

  const names = taskWorkspaceNames(taskId, config);
  const branchKey = (value: string) =>
    config.workspaceLink.branchPattern.includes('{id}') ? value : value.toLowerCase();
  const nameKey = (value: string) =>
    config.workspaceLink.namePattern.includes('{id}') ? value : value.toLowerCase();
  const expectedBranch = branchKey(names.branch);
  const expectedName = nameKey(names.name);

  const branch = branchKey((workspace.branch ?? '').replace(/^refs\/heads\//, '').trim());
  if (
    branch &&
    expectedBranch &&
    (branch === expectedBranch || branch.endsWith(`/${expectedBranch}`))
  ) {
    return true;
  }

  const issueRef = (workspace.issueRef ?? '').trim();
  if (issueRef === taskId) {
    return true;
  }

  const wsName = nameKey(workspace.name.trim());
  if (
    wsName &&
    expectedName &&
    (wsName === expectedName ||
      wsName.startsWith(`${expectedName} `) ||
      wsName.startsWith(`${expectedName}:`) ||
      (wsName.startsWith(`${expectedName}-`) &&
        !/^\d+(?:$|[^a-z])/i.test(wsName.slice(expectedName.length + 1))))
  ) {
    return true;
  }

  const pathBase = branchKey(workspace.path.replace(/\/+$/, '').split('/').pop() ?? '');
  if (pathBase && expectedBranch && pathBase === expectedBranch) {
    return true;
  }

  return false;
}

export function canCreateTaskWorkspace(task: GomindTaskInfo, config: WorkflowConfig): boolean {
  // The service verifies the synced status against GoMind before creating the worktree.
  return config.workspaceCreate?.enabled === true && !!task.status?.trim();
}

/** A manual checkout outside the workflow's start states must not reopen a task or start an agent. */
export function workspaceCreationDefaults(task: GomindTaskInfo, config: WorkflowConfig) {
  const { allowedStatuses, statusAfterCreate, skill } = config.workspaceCreate;
  const current = task.status?.trim().toLowerCase();
  const automate =
    canCreateTaskWorkspace(task, config) &&
    task.lifecycle !== 'done' &&
    task.lifecycle !== 'unknown' &&
    allowedStatuses.some((status) => status.toLowerCase() === current);
  return {
    statusAfterCreate: automate ? statusAfterCreate : null,
    autoRun: automate && skill.autoRun,
  };
}

export function hiddenUnlinkedStatuses(config: WorkflowConfig) {
  const hidden = [...config.gomind.statuses.done, ...config.attention.hideUnlinkedStatuses];
  return new Set(hidden.map((status) => status.toLowerCase()));
}

export function tasksWithoutWorkspace(
  tasks: GomindTaskInfo[],
  workspaces: WorkspaceLinkFields[],
  config: WorkflowConfig
) {
  const hidden = hiddenUnlinkedStatuses(config);
  const open: GomindTaskInfo[] = [];
  const searchable: GomindTaskInfo[] = [];
  for (const task of tasks) {
    const status = task.status?.trim().toLowerCase();
    if (!status) continue;
    const visible = !hidden.has(status) && task.lifecycle !== 'done';
    if (!visible && !canCreateTaskWorkspace(task, config)) continue;
    if (workspaces.some((workspace) => matchTaskToWorkspace(task, workspace, config))) continue;
    if (visible) open.push(task);
    searchable.push(task);
  }
  return { open, searchable };
}

export function getOpenTasksWithoutWorkspace(
  tasks: GomindTaskInfo[],
  workspaces: WorkspaceLinkFields[],
  config: WorkflowConfig
): GomindTaskInfo[] {
  return tasksWithoutWorkspace(tasks, workspaces, config).open;
}

const numericOrder = new Intl.Collator(undefined, { numeric: true });

export function findParentTask(
  task: Pick<GomindTaskInfo, 'parentId'>,
  tasks: readonly GomindTaskInfo[]
): GomindTaskInfo | null {
  const id = task.parentId?.trim().toLowerCase();
  if (!id) return null;
  return tasks.find((candidate) => candidate.id.toLowerCase() === id) ?? null;
}

export function findChildTasks(
  task: Pick<GomindTaskInfo, 'id'>,
  tasks: readonly GomindTaskInfo[]
): GomindTaskInfo[] {
  const id = task.id.trim().toLowerCase();
  if (!id) return [];
  return tasks
    .filter((candidate) => candidate.parentId?.trim().toLowerCase() === id)
    .sort((a, b) => numericOrder.compare(a.id, b.id));
}

export function formatIdleDuration(minutes: number): string {
  const safe = Math.max(0, Math.floor(minutes));
  if (safe < 60) return `${safe}m`;
  const hours = Math.floor(safe / 60);
  const remMins = safe % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export type WorkspaceAttentionInfo =
  | { kind: 'stale_stack'; idleMinutes: null; reason: string; runningContainers: number }
  | {
      kind: Exclude<WorkspaceAttentionKind, 'stale_stack'>;
      idleMinutes: number | null;
      reason: string | null;
    };

function autopilotFailureAttention(
  autopilot: WorkspaceInfo['autopilot']
): WorkspaceAttentionInfo | null {
  if (!autopilot || autopilot.archived) return null;
  if (autopilot.status === 'failed') {
    const failedStep = autopilot.steps.find((step) => step.state === 'failed');
    const stepName =
      failedStep?.stepType === 'depend_on'
        ? failedStep.skill || 'dependency wait'
        : (failedStep?.skill ?? '');
    return {
      kind: 'needs_input',
      idleMinutes: null,
      reason: failedStep
        ? `Autopilot failed at step ${failedStep.index + 1} (${stepName})`
        : 'Autopilot failed',
    };
  }
  if (autopilot.status === 'running') {
    const blockedWait = autopilot.steps.find((step) => step.state === 'waiting' && step.needsInput);
    if (blockedWait) {
      return {
        kind: 'needs_input',
        idleMinutes: null,
        reason: blockedWait.waitSummary ?? 'Upstream dependency needs input',
      };
    }
  }
  return null;
}

function countRunningContainers(
  linkedContainers: Pick<ContainerInfo, 'health' | 'state'>[]
): number {
  return linkedContainers.filter(
    (c) =>
      c.state === 'running' ||
      c.health === 'healthy' ||
      c.health === 'running' ||
      c.health === 'starting' ||
      c.health === 'unhealthy'
  ).length;
}

function taskStatusAttention(
  task: GomindTaskInfo | null,
  linkedContainers: Pick<ContainerInfo, 'health' | 'state'>[],
  config: WorkflowConfig | null,
  hasWorking: boolean
): WorkspaceAttentionInfo | null {
  if (!task) return null;
  const staleStatuses = new Set(
    (config?.attention.staleStackStatuses ?? []).map((s) => s.toLowerCase())
  );
  const statusLow = task.status?.trim().toLowerCase() ?? '';
  const isStaleStatus = statusLow !== '' && staleStatuses.has(statusLow);
  const runningContainers = countRunningContainers(linkedContainers);

  if (isStaleStatus && !hasWorking && (task.lifecycle === 'done' || runningContainers > 0)) {
    const label = taskStatusLabel(task.status, config);
    return {
      kind: 'stale_stack',
      idleMinutes: null,
      runningContainers,
      reason:
        runningContainers > 0
          ? `Task is ${label} with ${runningContainers} container${runningContainers === 1 ? '' : 's'} still running`
          : `Task is ${label}, but the workspace is still checked out`,
    };
  }
  if (task.lifecycle === 'review' && !isStaleStatus) {
    return {
      kind: 'in_review',
      idleMinutes: null,
      reason: `Task is ${taskStatusLabel(task.status, config) || 'in review'}`,
    };
  }
  return null;
}

export function classifyWorkspaceAttention(
  workspace: Pick<WorkspaceInfo, 'terminals' | 'agents' | 'lastActivityAt'> &
    Partial<Pick<WorkspaceInfo, 'autopilot'>>,
  task: GomindTaskInfo | null,
  linkedContainers: Pick<ContainerInfo, 'health' | 'state'>[],
  config: WorkflowConfig | null,
  nowMs = Date.now()
): WorkspaceAttentionInfo {
  const autopilotFailed = autopilotFailureAttention(workspace.autopilot);
  if (autopilotFailed) return autopilotFailed;
  const agentStates = [
    ...workspace.agents.map((a) => a.state),
    ...workspace.terminals.map((t) => t.agentState).filter(Boolean),
  ];

  const hasBlocked = agentStates.includes('blocked');
  if (hasBlocked || agentStates.includes('waiting')) {
    return {
      kind: 'needs_input',
      idleMinutes: null,
      reason: hasBlocked ? 'Agent is blocked' : 'Agent waiting for input',
    };
  }

  const hasWorking = agentStates.includes('working') || workspace.autopilot?.status === 'running';
  const taskAttention = taskStatusAttention(task, linkedContainers, config, hasWorking);
  if (taskAttention) return taskAttention;

  if (hasWorking) {
    return {
      kind: 'working',
      idleMinutes: null,
      reason: null,
    };
  }
  return idleAttention(workspace, task, config, nowMs);
}

function idleAttention(
  workspace: Pick<WorkspaceInfo, 'terminals' | 'agents' | 'lastActivityAt'>,
  task: GomindTaskInfo | null,
  config: WorkflowConfig | null,
  nowMs: number
): WorkspaceAttentionInfo {
  const idleThreshold = config?.attention.idleAfterMinutes ?? 15;
  const lastActivityMs = workspace.lastActivityAt ? Date.parse(workspace.lastActivityAt) : NaN;
  const idleMinutes = Number.isFinite(lastActivityMs)
    ? Math.max(0, Math.floor((nowMs - lastActivityMs) / 60_000))
    : null;

  const hasAnySession =
    workspace.agents.length > 0 || workspace.terminals.some((t) => t.status === 'running');
  const isActiveTask = task?.lifecycle === 'active';

  if (
    hasAnySession &&
    (isActiveTask || !task) &&
    idleMinutes !== null &&
    idleMinutes >= idleThreshold
  ) {
    return {
      kind: 'idle_forgotten',
      idleMinutes,
      reason: `Idle for ${formatIdleDuration(idleMinutes)}`,
    };
  }

  return {
    kind: 'quiet',
    idleMinutes,
    reason: null,
  };
}

/**
 * Matches a task assignee string (e.g. "Sam", "Samuel", "samuel@example.com")
 * against the signed-in Gomind user from GET /oauth/userinfo.
 */
export function matchesGomindUserAssignee(
  assignee: string | null | undefined,
  user: Pick<GomindUserInfo, 'name' | 'email'> | null | undefined
): boolean {
  const rawAssignee = (assignee ?? '').trim().toLowerCase();
  if (!rawAssignee || !user) return false;

  const name = (user.name ?? '').trim().toLowerCase();
  const email = (user.email ?? '').trim().toLowerCase();
  const firstName = name.split(/\s+/)[0];
  const emailLocal = email.includes('@') ? email.split('@')[0] : '';
  if ([name, email, firstName, emailLocal].includes(rawAssignee)) return true;
  const handle = /^[a-z]{2,}$/;
  if (
    handle.test(rawAssignee) &&
    (firstName.startsWith(rawAssignee) || emailLocal.startsWith(rawAssignee))
  )
    return true;
  return handle.test(firstName) && rawAssignee.startsWith(firstName);
}
