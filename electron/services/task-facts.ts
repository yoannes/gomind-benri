import type { GomindTaskComment, GomindTaskInfo, WorkflowConfig } from '../../src/shared/types';
import {
  expandPattern,
  extractListFieldValues,
  extractLocalizedFieldText,
  extractScalarFieldText,
  extractTaskIdFromSubject,
  getTaskLifecycleBucket,
} from '../../src/shared/workflow';
export interface RecalledFactRow {
  ref: string;
  subject: string;
  predicate: string;
  object: string;
}

function normalizeFact(item: unknown): RecalledFactRow | null {
  if (!item || typeof item !== 'object') return null;
  const r = item as Record<string, unknown>;
  const subject = String(r.subject ?? '').trim();
  const predicate = String(r.predicate ?? '').trim();
  const object =
    r.object == null
      ? ''
      : typeof r.object === 'object'
        ? JSON.stringify(r.object)
        : String(r.object);
  const ref = String(r.ref ?? '').trim();
  if (!subject || !predicate) return null;
  return {
    ref,
    subject,
    predicate,
    object,
  };
}

export function normalizeRecalledFacts(parsed: unknown): RecalledFactRow[] {
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;
  const rawFacts = Array.isArray(obj.facts) ? obj.facts : [];
  const rows: RecalledFactRow[] = [];
  for (const item of rawFacts) {
    const row = normalizeFact(item);
    if (row) rows.push(row);
  }
  return rows;
}

export function commentSequence(pattern: string | null, taskId: string) {
  if (!pattern) return null;
  const [prefix, suffix] = pattern.split('{index}').map((part) => expandPattern(part, taskId));
  const index = (subject: string) => {
    if (!subject.startsWith(prefix) || !subject.endsWith(suffix)) return 0;
    const raw = subject.slice(prefix.length, subject.length - suffix.length);
    return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;
  };
  return {
    index,
    subject: (n: number) => prefix + n + suffix,
    compare: (a: string, b: string) => index(a) - index(b),
  };
}

function parseLabels(raw: string): string[] {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return raw.split(',');
  try {
    const list: unknown[] = JSON.parse(raw);
    return list.filter((value): value is string => typeof value === 'string');
  } catch {
    return [raw];
  }
}

export function extractDependencyIds(
  raw: string,
  taskId: string,
  config: WorkflowConfig
): string[] {
  const tokens = parseLabels(raw)
    .map((item) => item.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    const id = extractTaskIdFromSubject(token, config) ?? token;
    const lowerId = id.toLowerCase();
    if (lowerId !== 'none' && lowerId !== taskId.toLowerCase()) out.push(id);
  }
  return out;
}

function collectParentId(
  facts: RecalledFactRow[],
  taskId: string,
  config: WorkflowConfig
): string | undefined {
  const parent = config.gomind.fields.parent;
  if (!parent) return undefined;
  let parentId: string | undefined;
  for (const fact of facts) {
    if (fact.predicate !== parent.predicate) continue;
    const trimmed = extractScalarFieldText(fact.object, parent.jsonPath);
    if (!trimmed) continue;
    const id = extractTaskIdFromSubject(trimmed, config) ?? trimmed;
    if (id.toLowerCase() !== taskId.toLowerCase()) parentId = id;
  }
  return parentId;
}

function collectDependsOn(
  facts: RecalledFactRow[],
  taskId: string,
  config: WorkflowConfig
): string[] {
  const predicates = new Set(config.gomind.fields.dependsOn?.predicates ?? []);
  if (predicates.size === 0) return [];
  const deps = new Set<string>();
  for (const fact of facts) {
    if (!predicates.has(fact.predicate)) continue;
    const raw = fact.object.trim();
    if (!raw) continue;
    for (const id of extractDependencyIds(raw, taskId, config)) {
      deps.add(id);
    }
  }
  return [...deps];
}

interface MutableTaskFields {
  title: string;
  description: string | undefined;
  status: string | null;
  assignee: string | null;
  priority: string | null;
  labelSet: Set<string>;
  prUrl: string | null;
  updatedAt: string | null;
  links: Set<string>;
}

function applyTextFields(
  fact: RecalledFactRow,
  fields: WorkflowConfig['gomind']['fields'],
  state: MutableTaskFields
): void {
  if (fact.predicate === fields.title.predicate) {
    const next = extractLocalizedFieldText(fact.object, fields.title.jsonPath, fields.title.locale);
    if (next) state.title = next;
  }
  if (fields.description && fact.predicate === fields.description.predicate) {
    const next = extractLocalizedFieldText(
      fact.object,
      fields.description.jsonPath,
      fields.description.locale
    );
    if (next) state.description = next;
  }
  if (fact.predicate === fields.status.predicate) {
    const next = extractScalarFieldText(fact.object, fields.status.jsonPath);
    if (next) state.status = next;
  }
  if (fields.assignee && fact.predicate === fields.assignee.predicate) {
    const next = extractScalarFieldText(fact.object, fields.assignee.jsonPath);
    if (next) state.assignee = next;
  }
}

function readMappedScalar(
  fact: RecalledFactRow,
  mapping: { predicate: string; jsonPath?: string } | null
): string | null {
  if (!mapping || fact.predicate !== mapping.predicate) return null;
  return extractScalarFieldText(fact.object, mapping.jsonPath);
}

function applyMetaFields(
  fact: RecalledFactRow,
  fields: WorkflowConfig['gomind']['fields'],
  state: MutableTaskFields
): void {
  state.priority = readMappedScalar(fact, fields.priority) ?? state.priority;
  state.prUrl = readMappedScalar(fact, fields.prUrl) ?? state.prUrl;
  state.updatedAt = readMappedScalar(fact, fields.updatedAt) ?? state.updatedAt;
  if (fields.labels && fact.predicate === fields.labels.predicate) {
    for (const label of extractListFieldValues(fact.object, fields.labels.jsonPath)) {
      state.labelSet.add(label);
    }
  }
  if (fields.comments && fact.predicate === fields.comments.linkPredicate) {
    const link = fact.object.trim();
    if (link) state.links.add(link);
  }
}

function taskFromFacts(
  taskId: string,
  subject: string,
  facts: RecalledFactRow[],
  config: WorkflowConfig,
  commentCache?: Map<string, GomindTaskComment>
): GomindTaskInfo {
  const fields = config.gomind.fields;
  const state: MutableTaskFields = {
    title: taskId,
    description: undefined,
    status: null,
    assignee: null,
    priority: null,
    labelSet: new Set<string>(),
    prUrl: null,
    updatedAt: null,
    links: new Set<string>(),
  };

  for (const f of facts) {
    applyTextFields(f, fields, state);
    applyMetaFields(f, fields, state);
  }
  const labels = [...state.labelSet];
  const parentId = collectParentId(facts, taskId, config);
  const dependsOn = collectDependsOn(facts, taskId, config);
  const commentSubjects = [...state.links];
  // Sync returns newest links first. The card shows the latest comment last.
  const sequence = commentSequence(fields.comments?.subjectPattern ?? null, taskId);
  commentSubjects.reverse();
  if (sequence) commentSubjects.sort(sequence.compare);
  const lastSubj = commentSubjects[commentSubjects.length - 1];
  const latestComment = commentCache?.get(lastSubj) ?? null;
  return {
    id: taskId,
    subject,
    title: state.title,
    description: state.description,
    status: state.status,
    lifecycle: getTaskLifecycleBucket(state.status, config),
    assignee: state.assignee,
    priority: state.priority,
    labels,
    prUrl: state.prUrl,
    updatedAt: state.updatedAt,
    parentId,
    dependsOn,
    commentSubjects,
    latestComment,
  };
}

export function buildTasksFromFactRows(
  rows: RecalledFactRow[],
  config: WorkflowConfig,
  commentCache?: Map<string, GomindTaskComment>
): GomindTaskInfo[] {
  const bySubject = new Map<string, RecalledFactRow[]>();
  for (const row of rows) {
    const list = bySubject.get(row.subject);
    if (list) list.push(row);
    else bySubject.set(row.subject, [row]);
  }

  const tasks: GomindTaskInfo[] = [];

  for (const [subject, facts] of bySubject.entries()) {
    const taskId = extractTaskIdFromSubject(subject, config);
    if (!taskId) continue;
    tasks.push(taskFromFacts(taskId, subject, facts, config, commentCache));
  }

  const byId = new Intl.Collator(undefined, { numeric: true });
  tasks.sort((a, b) => byId.compare(b.id, a.id));

  return tasks;
}
