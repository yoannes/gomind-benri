import type { GomindTaskInfo, WorkflowConfig, WorkspaceInfo } from '../../src/shared/types';
import { extractTaskIdFromSubject, matchTaskToWorkspace } from '../../src/shared/workflow';
import type { RecalledFactRow } from './task-facts';

export type WorkspaceTaskTarget = Pick<WorkspaceInfo, 'name' | 'branch' | 'path' | 'issueRef'>;

interface CandidateId {
  raw: string;
  prefer: 'upper' | 'lower' | 'exact';
}

const MAX_HYDRATE_SUBJECTS = 24;
const MAX_HYDRATE_WORKSPACES = 16;
const HYDRATE_BATCH_SIZE = 4;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFromPattern(value: string, pattern: string): CandidateId | null {
  const cleaned = value.trim();
  if (!cleaned) return null;
  const placeholder = /\{id(_lower|_upper)?\}/.exec(pattern);
  if (!placeholder) return null;
  const prefix = pattern.slice(0, placeholder.index);
  const suffix = pattern.slice(placeholder.index + placeholder[0].length);
  if (/\{id(?:_lower|_upper)?\}/.test(suffix)) return null;
  const modifier = placeholder[1];
  const re = new RegExp(
    `^${escapeRegExp(prefix)}(.+)${escapeRegExp(suffix)}$`,
    modifier ? 'i' : ''
  );
  const match = cleaned.match(re);
  const captured = match?.[1]?.trim();
  if (!captured) return null;
  const prefer = modifier === '_lower' ? 'upper' : modifier === '_upper' ? 'lower' : 'exact';
  return { raw: captured, prefer };
}

function addBranchCandidates(
  branch: string,
  pattern: string,
  add: (candidate: CandidateId | null) => void
): void {
  add(extractFromPattern(branch, pattern));
  for (let idx = branch.indexOf('/'); idx !== -1; idx = branch.indexOf('/', idx + 1)) {
    add(extractFromPattern(branch.slice(idx + 1), pattern));
  }
}

function addNameCandidates(
  wsName: string,
  pattern: string,
  add: (candidate: CandidateId | null) => void
): void {
  add(extractFromPattern(wsName, pattern));
  const head = wsName.split(/[\s:]/, 1)[0] ?? '';
  if (head && head !== wsName) {
    add(extractFromPattern(head, pattern));
  }
}

function workspaceCandidateIds(
  workspace: WorkspaceTaskTarget,
  config: WorkflowConfig
): CandidateId[] {
  const out: CandidateId[] = [];
  const seen = new Set<string>();
  const add = (candidate: CandidateId | null) => {
    if (!candidate) return;
    const key = `${candidate.prefer}:${candidate.raw.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };

  const issueRef = workspace.issueRef?.trim();
  if (issueRef) add({ raw: issueRef, prefer: 'exact' });

  const branch = (workspace.branch ?? '').replace(/^refs\/heads\//, '').trim();
  if (branch) addBranchCandidates(branch, config.workspaceLink.branchPattern, add);

  const wsName = workspace.name.trim();
  if (wsName) addNameCandidates(wsName, config.workspaceLink.namePattern, add);

  const pathBase = workspace.path.replace(/\/+$/, '').split('/').pop() ?? '';
  if (pathBase) add(extractFromPattern(pathBase, config.workspaceLink.branchPattern));

  return out;
}

function caseVariants({ raw, prefer }: CandidateId): string[] {
  if (prefer === 'exact') return [raw];
  const primary = prefer === 'upper' ? raw.toUpperCase() : raw.toLowerCase();
  return primary === raw ? [raw] : [primary, raw];
}

function usesDirectEntitySubject(config: WorkflowConfig): boolean {
  const escaped = escapeRegExp(config.gomind.entityType);
  const pattern = config.gomind.taskIdPattern.trim();
  return new RegExp(`^\\^${escapeRegExp(escaped)}:\\((?!\\?).*\\)\\$$`, 'i').test(pattern);
}

function candidateQueries(
  workspace: WorkspaceTaskTarget,
  config: WorkflowConfig
): Array<{ query: string; exactSubject?: string }> {
  const directSubject = usesDirectEntitySubject(config);
  const queries: Array<{ query: string; exactSubject?: string }> = [];
  const seen = new Set<string>();
  const add = (query: string, exactSubject?: string) => {
    if (!query || seen.has(query)) return;
    seen.add(query);
    queries.push({ query, exactSubject });
  };

  for (const candidate of workspaceCandidateIds(workspace, config)) {
    for (const variant of caseVariants(candidate)) {
      const subject = `${config.gomind.entityType}:${variant}`;
      const parsedId = extractTaskIdFromSubject(subject, config);
      if (parsedId && matchTaskToWorkspace({ id: parsedId }, workspace, config)) {
        add(subject, subject);
      } else if (!directSubject) {
        add(variant);
      }
    }
  }
  return queries;
}

function filterMatchedFacts(
  facts: RecalledFactRow[],
  workspace: WorkspaceTaskTarget,
  config: WorkflowConfig,
  exactSubject?: string
): RecalledFactRow[] {
  if (exactSubject) {
    return facts.filter((fact) => fact.subject === exactSubject);
  }
  const matching = facts.filter((fact) => {
    const id = extractTaskIdFromSubject(fact.subject, config);
    return Boolean(id && matchTaskToWorkspace({ id }, workspace, config));
  });
  return new Set(matching.map((fact) => fact.subject)).size === 1 ? matching : [];
}

function needsTaskHydration(
  task: GomindTaskInfo,
  config: WorkflowConfig,
  matchedWorkspace: boolean
): boolean {
  if (!task.status || task.title === task.id) return true;
  if (!matchedWorkspace) return false;
  const fields = config.gomind.fields;
  return Boolean((fields.description && !task.description) || (fields.assignee && !task.assignee));
}

async function runBatched<T, R>(
  items: readonly T[],
  batchSize: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = await Promise.all(items.slice(i, i + batchSize).map(worker));
    results.push(...batch);
  }
  return results;
}

async function fetchWorkspaceTaskById(
  workspace: WorkspaceTaskTarget,
  config: WorkflowConfig,
  recall: (query: string) => Promise<RecalledFactRow[]>
): Promise<RecalledFactRow[]> {
  for (const { query, exactSubject } of candidateQueries(workspace, config)) {
    const facts = await recall(query).catch(() => []);
    const matched = filterMatchedFacts(facts, workspace, config, exactSubject);
    if (matched.length > 0) return matched;
  }
  return [];
}

function dedupeBatchesBySubject(batches: RecalledFactRow[][]): RecalledFactRow[] {
  const seenSubjects = new Set<string>();
  const out: RecalledFactRow[] = [];
  for (const rows of batches) {
    if (rows.length === 0) continue;
    const subjects = new Set(rows.map((row) => row.subject));
    let anyNew = false;
    for (const row of rows) {
      if (seenSubjects.has(row.subject)) continue;
      out.push(row);
      anyNew = true;
    }
    if (anyNew) {
      for (const subject of subjects) seenSubjects.add(subject);
    }
  }
  return out;
}

export function mergeHydratedFactRows(
  rows: RecalledFactRow[],
  recovered: RecalledFactRow[]
): RecalledFactRow[] {
  if (recovered.length === 0) return rows;
  const recoveredSubjects = new Set(recovered.map((row) => row.subject));
  return [...rows.filter((row) => !recoveredSubjects.has(row.subject)), ...recovered];
}

/**
 * When a collection recall hits its pagination cap, recover full facts by exact
 * subject for truncated tasks and for active workspaces whose task fell past the cutoff.
 */
export async function hydrateCappedTasks(
  tasks: readonly GomindTaskInfo[],
  workspaces: readonly WorkspaceTaskTarget[],
  config: WorkflowConfig,
  capped: boolean,
  recall: (query: string) => Promise<RecalledFactRow[]>
): Promise<RecalledFactRow[]> {
  if (!capped) return [];

  const matchedTaskSubjects = new Set<string>();
  const unmatchedWorkspaces: WorkspaceTaskTarget[] = [];
  for (const workspace of workspaces) {
    const matched = tasks.find((task) => matchTaskToWorkspace(task, workspace, config));
    if (matched) matchedTaskSubjects.add(matched.subject);
    else unmatchedWorkspaces.push(workspace);
  }

  const workspaceSubjects: string[] = [];
  const otherSubjects: string[] = [];
  for (const task of tasks) {
    const matched = matchedTaskSubjects.has(task.subject);
    if (!needsTaskHydration(task, config, matched)) continue;
    (matched ? workspaceSubjects : otherSubjects).push(task.subject);
  }
  const subjectsToHydrate = [...workspaceSubjects, ...otherSubjects].slice(0, MAX_HYDRATE_SUBJECTS);

  const partialResults = await runBatched(subjectsToHydrate, HYDRATE_BATCH_SIZE, async (subject) =>
    (await recall(subject).catch(() => [])).filter((fact) => fact.subject === subject)
  );

  const workspaceResults = await runBatched(
    unmatchedWorkspaces.slice(0, MAX_HYDRATE_WORKSPACES),
    HYDRATE_BATCH_SIZE,
    (workspace) => fetchWorkspaceTaskById(workspace, config, recall)
  );

  return dedupeBatchesBySubject([...partialResults, ...workspaceResults]);
}
