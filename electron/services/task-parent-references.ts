import type { GomindTaskInfo, WorkflowConfig } from '../../src/shared/types';
import { extractTaskIdFromSubject } from '../../src/shared/workflow';
import { buildTasksFromFactRows, type RecalledFactRow } from './task-facts';

interface ParentLookup {
  query: string;
  subject?: string;
}

function parentSubjects(rows: RecalledFactRow[], config: WorkflowConfig) {
  const predicate = config.gomind.fields.parent?.predicate;
  const subjects = new Map<string, string>();
  // A workflow can capture an ID from a longer subject. Keep the original link.
  for (const row of rows) {
    if (row.predicate !== predicate) continue;
    const subject = row.object.trim();
    const id = extractTaskIdFromSubject(subject, config);
    if (id && subject !== id) subjects.set(id.toLowerCase(), subject);
  }
  return subjects;
}

function needsParentDetails(
  parent: GomindTaskInfo | undefined,
  config: WorkflowConfig,
  capped: boolean
) {
  if (!parent?.status || parent.title === parent.id) return true;
  if (!capped) return false;
  const fields = config.gomind.fields;
  return Boolean(
    (fields.assignee && !parent.assignee) ||
      (fields.priority && !parent.priority) ||
      (fields.labels && !parent.labels.length)
  );
}

function parentQueries(
  tasks: GomindTaskInfo[],
  rows: RecalledFactRow[],
  config: WorkflowConfig,
  capped: boolean
) {
  const subjects = parentSubjects(rows, config);
  const byId = new Map(tasks.map((task) => [task.id.toLowerCase(), task]));
  const queries = new Map<string, ParentLookup>();
  for (const { parentId } of tasks) {
    if (!parentId) continue;
    const key = parentId.toLowerCase();
    const parent = byId.get(key);
    if (queries.has(key) || !needsParentDetails(parent, config, capped)) continue;
    const subject = parent?.subject ?? subjects.get(key);
    const candidate = `${config.gomind.entityType}:${parentId}`;
    // For a bare ID only use the conventional subject if the workflow agrees.
    const query = extractTaskIdFromSubject(candidate, config) === parentId ? candidate : parentId;
    queries.set(key, { query: subject ?? query, subject });
  }
  return queries;
}

function matchingFacts(
  facts: RecalledFactRow[],
  subject: string | undefined,
  key: string,
  config: WorkflowConfig
) {
  if (subject) return facts.filter((fact) => fact.subject === subject);
  // A search by bare ID may also return related entities. Reject ambiguous matches.
  const matches = facts.filter(
    (fact) => extractTaskIdFromSubject(fact.subject, config)?.toLowerCase() === key
  );
  return new Set(matches.map((fact) => fact.subject)).size === 1 ? matches : [];
}

export async function recallParentReferences(
  tasks: GomindTaskInfo[],
  rows: RecalledFactRow[],
  config: WorkflowConfig,
  capped: boolean,
  recall: (query: string) => Promise<RecalledFactRow[]>
) {
  if (!config.gomind.fields.parent) return [];
  const queries = [...parentQueries(tasks, rows, config, capped)];
  const recovered: RecalledFactRow[] = [];
  // Limit simultaneous reads even when many children have different parents.
  const batchSize = 4;
  for (let i = 0; i < queries.length; i += batchSize) {
    const results = await Promise.all(
      queries.slice(i, i + batchSize).map(async ([key, { query, subject }]) => {
        // A missing or inaccessible reference must not discard the synced tasks.
        const facts = await recall(query).catch(() => []);
        return matchingFacts(facts, subject, key, config);
      })
    );
    recovered.push(...results.flat());
  }
  if (!recovered.length) return [];
  // A parent can have a partial record on either side of the pagination limit.
  const subjects = new Set(recovered.map((row) => row.subject));
  const known = rows.filter(
    (row) =>
      subjects.has(row.subject) && row.predicate !== config.gomind.fields.comments?.linkPredicate
  );
  return buildTasksFromFactRows([...known, ...recovered], config);
}
