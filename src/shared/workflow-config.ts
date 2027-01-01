import YAML from 'yaml';
import { AutopilotConfigError, parseAutopilotSection } from './autopilot';
import { hasControlCharacters } from './control-characters';
import { isSkillName, validSkillArguments } from './skills';
import type {
  WorkflowConfig,
  WorkflowDependsOnMapping,
  WorkflowFieldMapping,
  WorkspaceGroupBy,
} from './types';
import { parseWorkspaceCreateScripts, WorkspaceScriptsError } from './workspace-scripts';

const DEFAULT_DEPENDS_ON_PREDICATES = ['depends_on', 'blocked_by'];

interface ParsedWorkflowResult {
  ok: true;
  config: WorkflowConfig;
}

interface ParsedWorkflowError {
  ok: false;
  error: string;
}

type WorkflowParseResult = ParsedWorkflowResult | ParsedWorkflowError;

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val.trim() : fallback;
}

function asStringList(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return fallback;
  return val.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
}

const UNSAFE_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseJsonPath(raw: unknown, fieldPath: string): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') {
    throw new WorkflowError(`${fieldPath} must be a dot-separated JSON key path.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split('.');
  if (hasControlCharacters(trimmed) || parts.some((part) => !part || UNSAFE_JSON_KEYS.has(part))) {
    throw new WorkflowError(`${fieldPath} must be a valid dot-separated JSON key path.`);
  }
  return trimmed;
}

function parseFieldMapping(
  raw: unknown,
  defaultPredicate: string,
  fieldPath: string
): WorkflowFieldMapping {
  if (typeof raw === 'string' && raw.trim()) {
    return { predicate: raw.trim() };
  }
  const obj = asRecord(raw);
  const predicate = asString(obj.predicate, defaultPredicate) || defaultPredicate;
  const jsonPath = parseJsonPath(obj.jsonPath, `${fieldPath}.jsonPath`);
  const locale = asString(obj.locale) || undefined;
  const out: WorkflowFieldMapping = { predicate };
  if (jsonPath) out.jsonPath = jsonPath;
  if (locale) out.locale = locale;
  return out;
}

function optionalPredicate(raw: unknown, fallback: string): string | null {
  return raw === false || raw === null ? null : asString(raw, fallback) || null;
}

class WorkflowError extends Error {}

function optionsMap(raw: unknown, key: string) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new WorkflowError(`${key} must be a YAML object.`);
  }
  return asRecord(raw);
}

function checkFlags(options: Record<string, unknown>, section: string, keys: string[]) {
  for (const key of keys) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      throw new WorkflowError(`${section}.${key} must be true or false.`);
    }
  }
}

function optionalJsonPath(
  predicate: string | null,
  raw: unknown,
  fieldPath: string
): string | undefined {
  return predicate ? parseJsonPath(raw, fieldPath) : undefined;
}

function parseCommentFields(
  fields: Record<string, unknown>,
  legacyFields: boolean
): WorkflowConfig['gomind']['fields']['comments'] {
  if (
    fields.comments != null &&
    fields.comments !== false &&
    (typeof fields.comments !== 'object' || Array.isArray(fields.comments))
  ) {
    throw new WorkflowError('gomind.fields.comments must be a mapping or false.');
  }
  const comments = asRecord(fields.comments);
  const hasComments =
    legacyFields ||
    (Boolean(fields.comments) &&
      comments.linkPredicate !== null &&
      comments.bodyPredicate !== null);
  const subjectPattern =
    comments.subjectPattern === undefined ? 'comment:{id}-{index}' : comments.subjectPattern;
  if (
    subjectPattern !== null &&
    (typeof subjectPattern !== 'string' ||
      !/\{id(_lower|_upper)?\}/.test(subjectPattern) ||
      subjectPattern.split('{index}').length !== 2 ||
      hasControlCharacters(subjectPattern))
  ) {
    throw new WorkflowError(
      'comments.subjectPattern needs an ID placeholder and one {index}, or null for read-only comments.'
    );
  }
  const bilingualLocales = asStringList(comments.bilingualLocales, []);
  if (!hasComments) return null;
  const authorPredicate = optionalPredicate(comments.authorPredicate, 'author');
  const createdAtPredicate = optionalPredicate(comments.createdAtPredicate, 'created_on');
  return {
    linkPredicate: asString(comments.linkPredicate, 'comment') || 'comment',
    backlinkPredicate: optionalPredicate(comments.backlinkPredicate, 'task'),
    subjectPattern,
    bodyPredicate: asString(comments.bodyPredicate, 'body') || 'body',
    bodyJsonPath: parseJsonPath(comments.bodyJsonPath, 'gomind.fields.comments.bodyJsonPath'),
    bodyLocale: asString(comments.bodyLocale) || undefined,
    bilingualLocales: bilingualLocales.length > 0 ? bilingualLocales : undefined,
    authorPredicate,
    authorJsonPath: optionalJsonPath(
      authorPredicate,
      comments.authorJsonPath,
      'gomind.fields.comments.authorJsonPath'
    ),
    createdAtPredicate,
    createdAtJsonPath: optionalJsonPath(
      createdAtPredicate,
      comments.createdAtJsonPath,
      'gomind.fields.comments.createdAtJsonPath'
    ),
  };
}

function uniqueStrings(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseDependsOnList(raw: unknown[], errorMsg: string): WorkflowDependsOnMapping | null {
  if (raw.some((item) => typeof item !== 'string')) {
    throw new WorkflowError(errorMsg);
  }
  const predicates = uniqueStrings(raw as string[]);
  return predicates.length > 0 ? { predicates } : null;
}

function parseDependsOnObject(obj: Record<string, unknown>): WorkflowDependsOnMapping | null {
  if (obj.predicates !== undefined) {
    if (obj.predicates === null || obj.predicates === false) return null;
    if (!Array.isArray(obj.predicates)) {
      throw new WorkflowError('gomind.fields.dependsOn.predicates must be a list of strings.');
    }
    return parseDependsOnList(
      obj.predicates,
      'gomind.fields.dependsOn.predicates must be a list of strings.'
    );
  }
  if (obj.predicate === null || obj.predicate === false) return null;
  const single = asString(obj.predicate);
  return single ? { predicates: [single] } : null;
}

function parseDependsOnField(raw: unknown): WorkflowDependsOnMapping | null {
  if (raw === undefined) return { predicates: [...DEFAULT_DEPENDS_ON_PREDICATES] };
  if (raw === false || raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { predicates: [trimmed] } : null;
  }
  if (Array.isArray(raw)) {
    return parseDependsOnList(raw, 'gomind.fields.dependsOn must be a list of predicate names.');
  }
  if (typeof raw !== 'object') {
    throw new WorkflowError('gomind.fields.dependsOn must be a predicate, list, mapping or false.');
  }
  return parseDependsOnObject(asRecord(raw));
}

function displayLabel(raw: unknown, path: string): string {
  if (raw == null) return '';
  if (typeof raw !== 'string' || hasControlCharacters(raw.trim())) {
    throw new WorkflowError(`${path} must be a single line of text.`);
  }
  return raw.trim();
}

function parseFields(gomind: Record<string, unknown>): WorkflowConfig['gomind']['fields'] {
  const fields = asRecord(gomind.fields);
  const legacyFields = gomind.fields === undefined;
  const optionalField = (key: string, fallback = key) => {
    const raw = fields[key];
    if (legacyFields) return { predicate: fallback };
    if (!raw || asRecord(raw).predicate === null) return null;
    return parseFieldMapping(raw, fallback, `gomind.fields.${key}`);
  };
  const mappings: WorkflowConfig['gomind']['fields'] = {
    title: parseFieldMapping(fields.title, 'title', 'gomind.fields.title'),
    description: optionalField('description'),
    status: parseFieldMapping(fields.status, 'status', 'gomind.fields.status'),
    assignee: optionalField('assignee'),
    priority: optionalField('priority'),
    labels: optionalField('labels'),
    prUrl: optionalField('prUrl', 'pr_url'),
    updatedAt: optionalField('updatedAt', 'updated_on'),
    parent: optionalField('parent'),
    dependsOn: parseDependsOnField(fields.dependsOn),
    comments: parseCommentFields(fields, legacyFields),
  };
  // Apply display names only to enabled mappings, including comments and dependencies.
  for (const [key, mapping] of Object.entries(mappings)) {
    if (!mapping) continue;
    const label = displayLabel(asRecord(fields[key]).label, `gomind.fields.${key}.label`);
    if (label) mapping.label = label;
  }
  return mappings;
}

function parseStatuses(gomind: Record<string, unknown>): WorkflowConfig['gomind']['statuses'] {
  const statuses = asRecord(gomind.statuses);
  return {
    queued: asStringList(statuses.queued, []),
    active: asStringList(statuses.active, []),
    review: asStringList(statuses.review, []),
    done: asStringList(statuses.done, []),
  };
}

function parseStatusLabels(raw: unknown): Record<string, string> {
  const labels = new Map<string, string>();
  for (const [name, value] of Object.entries(optionsMap(raw ?? {}, 'gomind.statusLabels'))) {
    const key = name.trim().toLowerCase();
    if (!key || hasControlCharacters(key)) {
      throw new WorkflowError(
        'gomind.statusLabels keys must be non-empty status names on one line.'
      );
    }
    const label = displayLabel(value, `gomind.statusLabels.${name}`);
    if (!label) continue;
    if (labels.has(key)) {
      throw new WorkflowError('gomind.statusLabels names must be unique ignoring case.');
    }
    labels.set(key, label);
  }
  return Object.fromEntries(labels);
}

function parseTaskMapping(
  gomind: Record<string, unknown>,
  fallbackCollection?: string
): WorkflowConfig['gomind'] {
  const collection = asString(gomind.collection, fallbackCollection?.trim() ?? '');
  if (!collection) {
    throw new WorkflowError('Missing required field: gomind.collection.');
  }

  const indexSubject =
    asString(gomind.indexSubject, `index:${collection}`) || `index:${collection}`;
  const entityType = asString(gomind.entityType, 'task') || 'task';
  const escapedType = entityType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const taskIdPattern = asString(gomind.taskIdPattern) || `^${escapedType}:(.+)$`;

  try {
    new RegExp(taskIdPattern, 'i');
  } catch (err) {
    throw new WorkflowError(
      `Invalid gomind.taskIdPattern regex: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const legacyFields = gomind.fields === undefined;
  const writes = asRecord(gomind.writes);
  const changeStatusPredicate =
    optionalPredicate(writes.changeStatusPredicate, legacyFields ? 'change_status' : '') ??
    undefined;
  const defaultAuthor = asString(writes.defaultAuthor) || undefined;

  const assignees = asStringList(gomind.assignees, []);
  return {
    collection,
    indexSubject,
    entityType,
    taskIdPattern,
    fields: parseFields(gomind),
    statuses: parseStatuses(gomind),
    statusLabels: parseStatusLabels(gomind.statusLabels),
    writes: {
      changeStatusPredicate,
      defaultAuthor,
    },
    assignees,
  };
}

function parseSkillOptions(raw: unknown): WorkflowConfig['workspaceCreate']['skill'] {
  const skill = optionsMap(raw, 'workspaceCreate.skill');
  checkFlags(skill, 'workspaceCreate.skill', ['enabled', 'autoRun']);
  const skillName = asString(skill.default) || null;
  const agent = asString(skill.agent, skill.agent === undefined ? 'claude' : '');
  const args = skill.arguments === undefined ? '{id_lower}' : skill.arguments;
  if (skill.default != null && (!skillName || !isSkillName(skillName))) {
    throw new WorkflowError(
      'workspaceCreate.skill.default must be a skill directory name or null.'
    );
  }
  if (!isSkillName(agent)) {
    throw new WorkflowError('workspaceCreate.skill.agent must be an agent ID.');
  }
  if (!validSkillArguments(args)) {
    throw new WorkflowError(
      'workspaceCreate.skill.arguments must be a single line of up to 4096 characters.'
    );
  }
  if (skill.autoRun && (!skillName || skill.enabled === false)) {
    throw new WorkflowError(
      'workspaceCreate.skill.autoRun requires an enabled skill with a default name.'
    );
  }
  return {
    enabled: skill.enabled !== false,
    default: skillName,
    arguments: args,
    agent,
    autoRun: skill.autoRun === true,
  };
}

function parseCreationStatuses(
  create: Record<string, unknown>,
  statuses: WorkflowConfig['gomind']['statuses']
) {
  const allowed = create.allowedStatuses;
  if (
    allowed !== undefined &&
    (!Array.isArray(allowed) ||
      allowed.some((status) => typeof status !== 'string' || !status.trim()))
  ) {
    throw new WorkflowError('workspaceCreate.allowedStatuses must be a list of status names.');
  }
  for (const key of ['baseBranch', 'statusAfterCreate']) {
    if (create[key] != null && !asString(create[key])) {
      throw new WorkflowError(`workspaceCreate.${key} must be a non-empty string or null.`);
    }
  }
  const statusAfterCreate = asString(create.statusAfterCreate) || null;
  if (statusAfterCreate && !Object.values(statuses).flat().includes(statusAfterCreate)) {
    throw new WorkflowError(
      'workspaceCreate.statusAfterCreate must be a status in gomind.statuses.'
    );
  }
  const defaultAllowed = uniqueStrings([...statuses.queued, ...statuses.active]);
  return {
    statusAfterCreate,
    allowedStatuses: asStringList(allowed, defaultAllowed),
  };
}

function parseWorkspaceCreation(
  raw: unknown,
  statuses: WorkflowConfig['gomind']['statuses']
): WorkflowConfig['workspaceCreate'] {
  const create = optionsMap(raw, 'workspaceCreate');
  // Older workflows included a provider and setup hook flag. Worktrees now use Git.
  if (
    create.provider !== undefined &&
    create.provider !== 'auto' &&
    create.provider !== 'git' &&
    create.provider !== 'orca'
  ) {
    throw new WorkflowError('Remove the unsupported workspaceCreate.provider setting.');
  }
  const worktreeRoot =
    create.worktreeRoot === undefined ? '../worktrees' : asString(create.worktreeRoot);
  if (!worktreeRoot || hasControlCharacters(worktreeRoot) || worktreeRoot.startsWith('~')) {
    throw new WorkflowError(
      'workspaceCreate.worktreeRoot must be an absolute or repository-relative path.'
    );
  }
  checkFlags(create, 'workspaceCreate', ['enabled', 'runSetup']);
  return {
    enabled: create.enabled !== false,
    worktreeRoot,
    baseBranch: asString(create.baseBranch) || null,
    runSetup: create.runSetup !== false,
    ...parseWorkspaceCreateScripts(create),
    ...parseCreationStatuses(create, statuses),
    skill: parseSkillOptions(create.skill),
  };
}

function parseAttention(
  root: Record<string, unknown>,
  done: string[]
): WorkflowConfig['attention'] {
  const attention = asRecord(root.attention);
  const rawIdle = Number(attention.idleAfterMinutes);
  const idleAfterMinutes =
    Number.isFinite(rawIdle) && rawIdle >= 1 ? Math.min(24 * 60, Math.round(rawIdle)) : 15;
  const staleStackStatuses = asStringList(attention.staleStackStatuses, [...done]);
  const hideUnlinkedStatuses = asStringList(attention.hideUnlinkedStatuses, []);
  const rawGroupBy = asString(attention.defaultGroupBy, 'attention');
  const defaultGroupBy: WorkspaceGroupBy =
    rawGroupBy === 'attention' ||
    rawGroupBy === 'assignee' ||
    rawGroupBy === 'status' ||
    rawGroupBy === 'none'
      ? rawGroupBy
      : 'attention';
  return {
    idleAfterMinutes,
    staleStackStatuses,
    hideUnlinkedStatuses,
    defaultGroupBy,
  };
}

function parseDocument(root: Record<string, unknown>, fallbackCollection?: string): WorkflowConfig {
  const version = root.version === undefined ? 1 : Number(root.version);
  if (version !== 1) {
    throw new WorkflowError(`Unsupported workflow version: ${String(root.version)} (expected 1).`);
  }

  const gomind = asRecord(root.gomind);
  const mapping = parseTaskMapping(gomind, fallbackCollection);
  const workspaceLink = asRecord(root.workspaceLink);
  const branchPattern = asString(workspaceLink.branchPattern, '{id_lower}') || '{id_lower}';
  const namePattern = asString(workspaceLink.namePattern, '{id}') || '{id}';
  return {
    version: 1,
    gomind: mapping,
    workspaceLink: { branchPattern, namePattern },
    workspaceCreate: parseWorkspaceCreation(root.workspaceCreate, mapping.statuses),
    attention: parseAttention(root, mapping.statuses.done),
    autopilot: parseAutopilotSection(root.autopilot),
  };
}

export function parseWorkflowYaml(
  rawYaml: string,
  fallbackCollection?: string
): WorkflowParseResult {
  const trimmed = rawYaml.trim();
  if (!trimmed) {
    return { ok: false, error: 'Workflow YAML is empty.' };
  }

  let doc: unknown;
  try {
    doc = YAML.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid YAML syntax: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: 'Workflow YAML must be a YAML object.' };
  }

  try {
    return { ok: true, config: parseDocument(asRecord(doc), fallbackCollection) };
  } catch (err) {
    if (
      err instanceof WorkflowError ||
      err instanceof AutopilotConfigError ||
      err instanceof WorkspaceScriptsError
    ) {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}
