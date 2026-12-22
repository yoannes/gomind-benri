import type { GomindTaskComment, GomindTaskInfo, WorkflowConfig } from '../../src/shared/types';
import {
  expandPattern,
  extractLocalizedText,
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
    if (id.toLowerCase() !== taskId.toLowerCase()) out.push(id);
  }
  return out;
}

function collectParentId(
  facts: RecalledFactRow[],
  taskId: string,
  config: WorkflowConfig
): string | undefined {
  const predicate = config.gomind.fields.parent?.predicate;
  if (!predicate) return undefined;
  let parentId: string | undefined;
  for (const fact of facts) {
    if (fact.predicate !== predicate) continue;
    const trimmed = fact.object.trim();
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

function taskFromFacts(
  taskId: string,
  subject: string,
  facts: RecalledFactRow[],
  config: WorkflowConfig,
  commentCache?: Map<string, GomindTaskComment>
): GomindTaskInfo {
  const fields = config.gomind.fields;
  let title = taskId;
  let description: string | undefined;
  let status: string | null = null;
  let assignee: string | null = null;
  let priority: string | null = null;
  const labelSet = new Set<string>();
  let prUrl: string | null = null;
  let updatedAt: string | null = null;
  const links = new Set<string>();

  for (const f of facts) {
    const value = f.object.trim() || null;
    switch (f.predicate) {
      case fields.title.predicate:
        title = extractLocalizedText(f.object, fields.title.locale) || title;
        break;
      case fields.description?.predicate:
        description = extractLocalizedText(f.object, fields.description?.locale) || undefined;
        break;
      case fields.status.predicate:
        status = value;
        break;
      case fields.assignee?.predicate:
        assignee = value;
        break;
      case fields.priority?.predicate:
        priority = value;
        break;
      case fields.labels?.predicate:
        for (const label of parseLabels(f.object.trim())
          .map((s) => s.trim())
          .filter(Boolean))
          labelSet.add(label);
        break;
      case fields.prUrl?.predicate:
        prUrl = value;
        break;
      case fields.updatedAt?.predicate:
        updatedAt = value;
        break;
      case fields.comments?.linkPredicate:
        if (value) links.add(value);
        break;
    }
  }
  const labels = [...labelSet];
  const parentId = collectParentId(facts, taskId, config);
  const dependsOn = collectDependsOn(facts, taskId, config);
  const commentSubjects = [...links];
  // Sync returns newest links first. The card shows the latest comment last.
  const sequence = commentSequence(fields.comments?.subjectPattern ?? null, taskId);
  commentSubjects.reverse();
  if (sequence) commentSubjects.sort(sequence.compare);
  const lastSubj = commentSubjects[commentSubjects.length - 1];
  const latestComment = commentCache?.get(lastSubj) ?? null;
  return {
    id: taskId,
    subject,
    title,
    description,
    status,
    lifecycle: getTaskLifecycleBucket(status, config),
    assignee,
    priority,
    labels,
    prUrl,
    updatedAt,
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
