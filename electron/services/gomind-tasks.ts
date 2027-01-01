import { isDeepStrictEqual } from 'node:util';
import type {
  GomindCollectionInfo,
  GomindTaskComment,
  GomindTaskInfo,
  ProjectConfig,
  ProjectTasksSnapshot,
  TaskCommentAddRequest,
  TaskStatusUpdateRequest,
  WorkflowCommentsConfig,
  WorkflowConfig,
} from '../../src/shared/types';
import {
  chooseWorkflowYaml,
  extractLocalizedFieldText,
  extractScalarFieldText,
  formatLocalizedJsonValue,
  formatLocalizedText,
  getTaskLifecycleBucket,
  matchTaskToWorkspace,
  parseWorkflowYaml,
  setJsonPath,
  updateJsonObjectField,
} from '../../src/shared/workflow';
import { type GomindAuthService, normalizeMcpUrl } from './gomind-auth';
import type { SnapshotCache } from './snapshot-cache';
import {
  buildTasksFromFactRows,
  commentSequence,
  extractDependencyIds,
  normalizeRecalledFacts,
  type RecalledFactRow,
} from './task-facts';
import {
  hydrateCappedTasks,
  mergeHydratedFactRows,
  type WorkspaceTaskTarget,
} from './task-hydration';
import { recallParentReferences } from './task-parent-references';
import { readRepoWorkflow } from './workflow-file';

export { buildTasksFromFactRows } from './task-facts';

function parseCommentFacts(
  facts: RecalledFactRow[],
  cCfg: WorkflowCommentsConfig
): { body: string; author: string | null; createdAt: string | null } {
  let body = '';
  let author: string | null = null;
  let createdAt: string | null = null;
  for (const f of facts) {
    body =
      (f.predicate === cCfg.bodyPredicate &&
        extractLocalizedFieldText(f.object, cCfg.bodyJsonPath, cCfg.bodyLocale)) ||
      body;
    author =
      (cCfg.authorPredicate &&
        f.predicate === cCfg.authorPredicate &&
        extractScalarFieldText(f.object, cCfg.authorJsonPath)) ||
      author;
    createdAt =
      (cCfg.createdAtPredicate &&
        f.predicate === cCfg.createdAtPredicate &&
        extractScalarFieldText(f.object, cCfg.createdAtJsonPath)) ||
      createdAt;
  }
  return { body, author, createdAt };
}

function buildCommentFactsToWrite(
  cCfg: WorkflowCommentsConfig,
  text: string,
  author: string,
  today: string,
  taskSubject: string
): Array<{ predicate: string; object: string }> {
  const jsonPayloads = new Map<string, Record<string, unknown>>();
  const plainFacts: Array<{ predicate: string; object: string }> = [];
  const addField = (predicate: string | null, jsonPath: string | undefined, value: unknown) => {
    if (!predicate) return;
    if (jsonPath) {
      const obj = jsonPayloads.get(predicate) ?? {};
      setJsonPath(obj, jsonPath, value);
      jsonPayloads.set(predicate, obj);
    } else {
      plainFacts.push({ predicate, object: String(value) });
    }
  };
  addField(
    cCfg.bodyPredicate,
    cCfg.bodyJsonPath,
    cCfg.bodyJsonPath
      ? formatLocalizedJsonValue(text, cCfg.bilingualLocales)
      : formatLocalizedText(text, cCfg.bilingualLocales)
  );
  addField(cCfg.authorPredicate, cCfg.authorJsonPath, author);
  addField(cCfg.createdAtPredicate, cCfg.createdAtJsonPath, today);
  if (cCfg.backlinkPredicate) {
    plainFacts.push({ predicate: cCfg.backlinkPredicate, object: taskSubject });
  }
  for (const [predicate, obj] of jsonPayloads) {
    plainFacts.push({ predicate, object: JSON.stringify(obj) });
  }
  return plainFacts;
}

function todayYyyyMmDd(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export interface DiscoveryBundle {
  collection: string;
  schema: unknown;
  indexSubject: string | null;
  indexFacts: Array<{ predicate: string; object: string }>;
  sampleEntities: Array<{ subject: string; facts: Array<{ predicate: string; object: string }> }>;
}

async function recentFacts(
  recall: (args: Record<string, unknown>) => Promise<RecalledFactRow[]>,
  indexSubject: string | null
) {
  // Discover entity types from the selected collection. Their roles are for the
  // drafter to infer from the schema, index and relationships, including on a first draft.
  const bySubject = new Map<string, RecalledFactRow[]>();
  try {
    const recent = await recall({ limit: 60, sort_by: 'created_at', sort_order: 'desc' });
    for (const row of recent) {
      if (row.subject === indexSubject) continue;
      const facts = bySubject.get(row.subject) ?? [];
      facts.push(row);
      bySubject.set(row.subject, facts);
    }
  } catch {
    // Some collections allow only scoped lookups. Use exact index links below.
  }
  return bySubject;
}

const AUTO_SYNC_INTERVAL_MS = 60_000;

interface RepoWorkflowCacheEntry {
  yaml: string | null;
  error: string | null;
}

interface TaskScope {
  key: string;
  comments: Map<string, Map<string, GomindTaskComment>>;
}

function commentsFor(scope: TaskScope, { gomind }: WorkflowConfig) {
  const key = JSON.stringify([gomind.collection, gomind.fields.comments]);
  let comments = scope.comments.get(key);
  if (!comments) {
    comments = new Map();
    scope.comments.set(key, comments);
  }
  return comments;
}

export class GomindTasksService {
  private readonly snapshots = new Map<string, ProjectTasksSnapshot>();
  private readonly inflight = new Map<string, Promise<ProjectTasksSnapshot>>();
  private readonly scopes = new Map<string, TaskScope>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Repository benri.yaml, read before falling back to any copy saved in Benri. */
  private readonly repoWorkflow = new Map<string, RepoWorkflowCacheEntry>();
  private readonly repoWorkflowLoads = new Map<string, Promise<void>>();
  private autoRefresh = true;

  private readonly getProjects: () => ProjectConfig[];
  private readonly gomindAuth: GomindAuthService;
  private readonly onUpdate: (snapshot: ProjectTasksSnapshot) => void;
  private readonly cache?: SnapshotCache;
  private readonly getWorkspaces?: (projectId: string) => readonly WorkspaceTaskTarget[];

  constructor(
    getProjects: () => ProjectConfig[],
    gomindAuth: GomindAuthService,
    onUpdate: (snapshot: ProjectTasksSnapshot) => void,
    cache?: SnapshotCache,
    getWorkspaces?: (projectId: string) => readonly WorkspaceTaskTarget[]
  ) {
    this.getProjects = getProjects;
    this.gomindAuth = gomindAuth;
    this.onUpdate = onUpdate;
    this.cache = cache;
    this.getWorkspaces = getWorkspaces;
  }

  hydrateFromCache(): void {
    if (!this.cache) return;
    for (const project of this.getProjects()) {
      const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);
      if (!auth.connected || this.snapshots.has(project.id)) continue;
      const scope = this.scopeFor(project);
      const cached = this.cache.loadTasksSnapshot(project.id, scope.key);
      if (cached) this.snapshots.set(project.id, cached);
    }
  }

  private clearScope(id: string) {
    this.cancelTimer(id);
    this.scopes.delete(id);
    this.snapshots.delete(id);
    this.inflight.delete(id);
    this.repoWorkflow.delete(id);
    this.repoWorkflowLoads.delete(id);
    this.cache?.deleteTasksSnapshot(id);
  }

  // A project ID survives edits, sign-out and sign-in as a different user.
  // Keep the object identity too, so a late read cannot outlive a switch back.
  private scopeFor(project: ProjectConfig): TaskScope {
    const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);
    const key = JSON.stringify([
      project.updatedAt,
      project.gomind,
      auth.connected,
      auth.mcpUrl,
      auth.clientId,
      auth.user?.id,
    ]);
    const previous = this.scopes.get(project.id);
    if (previous?.key === key) return previous;
    if (previous) this.clearScope(project.id);
    const scope = { key, comments: new Map<string, Map<string, GomindTaskComment>>() };
    this.scopes.set(project.id, scope);
    if (previous) this.onUpdate(this.emptySnapshot(project));
    return scope;
  }

  private resolveConfig(project: ProjectConfig): {
    config: WorkflowConfig | null;
    error: string | null;
  } {
    const saved = project.workflowYaml;
    const repo = this.repoWorkflow.get(project.id);
    const chosen = chooseWorkflowYaml(saved, repo?.yaml);
    if (!chosen) {
      return { config: null, error: repo?.error ?? null };
    }
    const parsed = parseWorkflowYaml(chosen.yaml, project.gomind?.collection);
    if (!parsed.ok) return { config: null, error: parsed.error };
    return { config: parsed.config, error: null };
  }

  private async readRepoIntoCache(project: ProjectConfig): Promise<void> {
    const scope = this.scopes.get(project.id);
    let entry: RepoWorkflowCacheEntry;
    try {
      const res = await readRepoWorkflow(project);
      entry = {
        yaml: res.yaml,
        error: res.ok ? null : (res.error ?? 'Could not read benri.yaml.'),
      };
    } catch (err) {
      entry = { yaml: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (this.scopes.get(project.id) !== scope || !this.getProjects().includes(project)) return;
    const previous = this.repoWorkflow.get(project.id);
    // Keep a previously loaded repository workflow across transient read failures.
    if (entry.error && previous?.yaml) {
      this.repoWorkflow.set(project.id, { yaml: previous.yaml, error: entry.error });
      return;
    }
    this.repoWorkflow.set(project.id, entry);
  }

  /** Read the repository file once. Later callers share the same read. */
  private refreshRepoWorkflow(project: ProjectConfig): Promise<void> {
    const existing = this.repoWorkflowLoads.get(project.id);
    if (existing) return existing;
    const load = this.readRepoIntoCache(project).finally(() => {
      if (this.repoWorkflowLoads.get(project.id) === load) {
        this.repoWorkflowLoads.delete(project.id);
      }
    });
    this.repoWorkflowLoads.set(project.id, load);
    return load;
  }

  private kickRepoWorkflow(project: ProjectConfig): void {
    if (this.repoWorkflow.has(project.id) || this.repoWorkflowLoads.has(project.id)) return;
    void this.refreshRepoWorkflow(project).finally(() => {
      this.syncSchedules();
    });
  }

  getSnapshot(project: ProjectConfig): ProjectTasksSnapshot {
    this.scopeFor(project);
    const existing = this.snapshots.get(project.id);
    if (existing) return existing;
    this.kickRepoWorkflow(project);
    return this.emptySnapshot(project);
  }

  private emptySnapshot(project: ProjectConfig): ProjectTasksSnapshot {
    const { config, error } = this.resolveConfig(project);
    return {
      projectId: project.id,
      collection: config?.gomind.collection ?? project.gomind?.collection ?? null,
      configured: Boolean(config),
      config,
      tasks: [],
      fetchedAt: null,
      syncing: false,
      error,
    };
  }

  /** Recheck just this task before creating a checkout, without paging through the collection. */
  async getWorkspaceTask(project: ProjectConfig, taskId: string) {
    const snap = this.snapshots.get(project.id);
    const task = snap?.tasks.find((item) => item.id === taskId);
    if (!snap?.config || !snap.fetchedAt || !task) {
      throw new Error('Sync Gomind tasks before continuing.');
    }
    await this.refreshRepoWorkflow(project);
    const { config, error } = this.resolveConfig(project);
    if (
      !config ||
      !isDeepStrictEqual(config, snap.config) ||
      config.gomind.collection !== snap.collection
    ) {
      throw new Error(error || 'The workflow changed. Sync tasks and try again.');
    }
    const predicate = config.gomind.fields.status.predicate;
    const { parsed } = await this.gomindAuth.callTool(
      project.id,
      'recall',
      {
        query: task.subject,
        predicates: [predicate],
        depth: 0,
        limit: 20,
        collection: snap.collection,
      },
      project.gomind?.mcpUrl
    );
    const statusRow = normalizeRecalledFacts(parsed).find(
      (fact) => fact.subject === task.subject && fact.predicate === predicate
    );
    const status = statusRow
      ? extractScalarFieldText(statusRow.object, config.gomind.fields.status.jsonPath)
      : null;
    if (!status || status !== task.status) {
      throw new Error(
        'The task status changed or could not be verified. Sync tasks and try again.'
      );
    }
    return { task, config };
  }

  private async recallTaskDependsOnIds(
    project: ProjectConfig,
    task: GomindTaskInfo,
    config: WorkflowConfig,
    predicates: string[]
  ): Promise<string[]> {
    const { parsed } = await this.gomindAuth.callTool(
      project.id,
      'recall',
      {
        query: task.subject,
        predicates,
        depth: 0,
        limit: 50,
        collection: config.gomind.collection,
      },
      project.gomind?.mcpUrl
    );
    const predSet = new Set(predicates);
    const depSet = new Set<string>();
    const subjectLow = task.subject.toLowerCase();
    for (const fact of normalizeRecalledFacts(parsed)) {
      if (fact.subject.toLowerCase() !== subjectLow || !predSet.has(fact.predicate)) continue;
      const raw = fact.object.trim();
      if (!raw) continue;
      for (const depId of extractDependencyIds(raw, task.id, config)) {
        depSet.add(depId);
      }
    }
    return [...depSet];
  }

  /** Live single-task dependency lookup on GoMind for a workspace's linked task. */
  async lookupTaskDependencies(
    project: ProjectConfig,
    workspace: { name: string; branch: string | null; path: string; issueRef: string | null }
  ): Promise<{
    checkedGomind: boolean;
    taskId: string | null;
    predicates: string[];
    dependsOn: string[];
    config: WorkflowConfig | null;
    tasks: GomindTaskInfo[];
    error: string | null;
  }> {
    const scope = this.scopeFor(project);
    if (!this.repoWorkflow.has(project.id)) {
      await this.refreshRepoWorkflow(project);
    }
    let snap = this.getSnapshot(project);
    const activeConfig = this.resolveConfig(project).config ?? snap.config;
    const predicates = activeConfig?.gomind.fields.dependsOn?.predicates ?? [];
    if (!activeConfig || predicates.length === 0) {
      return {
        checkedGomind: false,
        taskId: null,
        predicates,
        dependsOn: [],
        config: activeConfig,
        tasks: snap.tasks,
        error: null,
      };
    }

    const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);
    if (!auth.connected) {
      const cached = snap.tasks.find((t) => matchTaskToWorkspace(t, workspace, activeConfig));
      return {
        checkedGomind: false,
        taskId: cached?.id ?? null,
        predicates,
        dependsOn: cached?.dependsOn ?? [],
        config: activeConfig,
        tasks: snap.tasks,
        error: null,
      };
    }

    if (!snap.fetchedAt) snap = await this.syncProject(project);
    const task = snap.tasks.find((t) => matchTaskToWorkspace(t, workspace, activeConfig));
    if (!task) {
      return {
        checkedGomind: true,
        taskId: null,
        predicates,
        dependsOn: [],
        config: activeConfig,
        tasks: snap.tasks,
        error: null,
      };
    }

    const dependsOn = await this.recallTaskDependsOnIds(project, task, activeConfig, predicates);
    let tasks = snap.tasks;
    if (!isDeepStrictEqual(task.dependsOn, dependsOn)) {
      tasks = snap.tasks.map((item) =>
        item.subject === task.subject ? { ...item, dependsOn } : item
      );
      if (this.scopes.get(project.id) === scope && this.snapshots.get(project.id) === snap)
        this.publishSnapshot({ ...snap, tasks });
    }
    return {
      checkedGomind: true,
      taskId: task.id,
      predicates,
      dependsOn,
      config: activeConfig,
      tasks,
      error: null,
    };
  }

  setAutoRefresh(enabled: boolean): void {
    this.autoRefresh = enabled;
    if (!enabled) {
      for (const t of this.timers.values()) clearTimeout(t);
      this.timers.clear();
    } else {
      this.syncSchedules();
    }
  }

  syncSchedules(): void {
    const projects = this.getProjects();
    const activeIds = new Set(projects.map((p) => p.id));

    for (const id of this.scopes.keys()) {
      if (!activeIds.has(id)) this.clearScope(id);
    }
    for (const project of projects) this.scopeFor(project);

    if (!this.autoRefresh) return;

    for (const project of projects) this.scheduleProject(project);
  }
  private cancelTimer(id: string) {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }
  private scheduleProject(project: ProjectConfig) {
    const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);
    if (!auth.connected) return this.cancelTimer(project.id);
    if (!this.repoWorkflow.has(project.id)) {
      this.kickRepoWorkflow(project);
      return;
    }
    const { config } = this.resolveConfig(project);
    const existing = this.snapshots.get(project.id);
    if (config && (!existing || existing.stale) && !this.inflight.has(project.id)) {
      void this.syncProject(project);
    } else if (!this.timers.has(project.id) && !this.inflight.has(project.id)) {
      this.scheduleNext(project.id);
    }
  }

  private scheduleNext(projectId: string): void {
    const existing = this.timers.get(projectId);
    if (existing) clearTimeout(existing);
    if (!this.autoRefresh) return;

    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      const project = this.getProjects().find((p) => p.id === projectId);
      if (!project || !this.autoRefresh) return;
      const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);
      if (!auth.connected) return;
      void this.syncProject(project);
    }, AUTO_SYNC_INTERVAL_MS);
    this.timers.set(projectId, timer);
  }

  stop(): void {
    this.setAutoRefresh(false);
    this.cache?.flush();
  }

  async listCollections(projectId: string): Promise<{
    ok: boolean;
    collections: GomindCollectionInfo[];
    error: string | null;
  }> {
    try {
      const { parsed } = await this.gomindAuth.callTool<Record<string, unknown>>(
        projectId,
        'list_collections',
        { limit: 100 }
      );
      const raw =
        parsed && typeof parsed === 'object' && Array.isArray(parsed.collections)
          ? parsed.collections
          : [];
      const collections: GomindCollectionInfo[] = raw
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          code: String(c.code ?? '').trim(),
          name: String(c.name ?? c.code ?? '').trim(),
          description: String(c.description ?? '').trim(),
          mode: String(c.mode ?? 'flexible'),
          current: Boolean(c.current),
        }))
        .filter((c) => Boolean(c.code));
      return { ok: true, collections, error: null };
    } catch (err) {
      return {
        ok: false,
        collections: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async collectDiscoveryBundle(
    projectId: string,
    collection: string,
    overrideMcpUrl?: string
  ): Promise<DiscoveryBundle> {
    const col = collection.trim();
    const schemaRes = await this.gomindAuth.callTool<Record<string, unknown>>(
      projectId,
      'get_collection_schema',
      { collection: col },
      overrideMcpUrl
    );
    const schemaObj =
      schemaRes.parsed && typeof schemaRes.parsed === 'object' ? schemaRes.parsed : {};
    const indexSubject =
      typeof schemaObj.index_subject === 'string' ? schemaObj.index_subject.trim() || null : null;
    const recall = async (args: Record<string, unknown>) => {
      const result = await this.gomindAuth.callTool(
        projectId,
        'recall',
        { collection: col, depth: 0, ...args },
        overrideMcpUrl
      );
      return normalizeRecalledFacts(result.parsed);
    };
    const indexRows = indexSubject
      ? (await recall({ query: indexSubject, limit: 80 })).filter(
          (row) => row.subject === indexSubject
        )
      : [];
    const indexFacts = indexRows.map(({ predicate, object }) => ({
      predicate,
      object: object.slice(0, 2200),
    }));

    const bySubject = await recentFacts(recall, indexSubject);

    // Take one sample of each type before filling the remaining slots. Follow
    // only GoMind entity references, never URLs or free-form descriptions.
    const samples = new Map<string, RecalledFactRow[]>();
    const typeOf = (subject: string) => subject.split(':', 1)[0];
    const seenTypes = new Set<string>();
    const linkedSubjects = (rows: RecalledFactRow[]) => {
      const candidates = new Map<string, string>();
      for (const { object } of rows) {
        const subject = object.trim();
        if (
          !/^[\w.-]+:[^\s/][^\s]*$/.test(subject) ||
          subject === indexSubject ||
          samples.has(subject)
        )
          continue;
        const type = typeOf(subject);
        if (!seenTypes.has(type) && !candidates.has(type)) candidates.set(type, subject);
      }
      return candidates;
    };
    const followLinks = async (rows: RecalledFactRow[], limit: number) => {
      const candidates = linkedSubjects(rows);
      for (const [type, subject] of [...candidates].slice(0, limit)) {
        try {
          const facts =
            bySubject.get(subject) ??
            (await recall({ query: subject, limit: 25 })).filter((row) => row.subject === subject);
          if (!facts.length) continue;
          seenTypes.add(type);
          samples.set(subject, facts);
        } catch {
          // A broken link should not discard the rest of the collection evidence.
        }
      }
    };
    await followLinks(indexRows, 3);
    for (const [subject, facts] of bySubject) {
      if (samples.size >= 5) break;
      if (seenTypes.has(typeOf(subject))) continue;
      seenTypes.add(typeOf(subject));
      samples.set(subject, facts);
    }
    for (const [subject, facts] of bySubject) {
      if (samples.size >= 5) break;
      samples.set(subject, facts);
    }
    await followLinks([...samples.values()].flat(), 2);

    return {
      collection: col,
      schema: schemaObj.schema ?? null,
      indexSubject,
      indexFacts,
      sampleEntities: Array.from(samples, ([subject, facts]) => ({
        subject,
        facts: facts.map(({ predicate, object }) => ({ predicate, object: object.slice(0, 400) })),
      })),
    };
  }

  private taskFieldPredicates(config: WorkflowConfig): string[] {
    const fields = config.gomind.fields;
    // Comments are recalled per task on demand; keep comment links out of the collection fact budget.
    return Array.from(
      new Set(
        [
          fields.title.predicate,
          fields.description?.predicate,
          fields.status.predicate,
          fields.assignee?.predicate,
          fields.priority?.predicate,
          fields.labels?.predicate,
          fields.prUrl?.predicate,
          fields.updatedAt?.predicate,
          fields.parent?.predicate,
          ...(fields.dependsOn?.predicates ?? []),
        ].filter((name): name is string => Boolean(name))
      )
    );
  }

  private preserveLoadedComments(
    tasks: GomindTaskInfo[],
    previous: ProjectTasksSnapshot | undefined,
    config: WorkflowConfig
  ): GomindTaskInfo[] {
    if (!previous || !isDeepStrictEqual(previous.config, config) || previous.tasks.length === 0) {
      return tasks;
    }
    const bySubject = new Map(previous.tasks.map((task) => [task.subject, task]));
    return tasks.map((task) => {
      if (task.commentSubjects.length > 0) return task;
      const prev = bySubject.get(task.subject);
      if (!prev || (prev.commentSubjects.length === 0 && !prev.latestComment)) return task;
      return {
        ...task,
        commentSubjects: prev.commentSubjects,
        latestComment: prev.latestComment,
      };
    });
  }

  private async fetchTasks(project: ProjectConfig, config: WorkflowConfig, scope: TaskScope) {
    const fields = config.gomind.fields;
    const predicates = this.taskFieldPredicates(config);

    const allRows: RecalledFactRow[] = [];
    const pageSize = 100;
    const maxPages = 12;
    const recall = async (fields: string[], options: { offset?: number; query?: string } = {}) => {
      if (this.scopes.get(project.id) !== scope) return [];
      const { parsed } = await this.gomindAuth.callTool(
        project.id,
        'recall',
        {
          entity_type: config.gomind.entityType,
          predicates: fields,
          depth: 0,
          limit: pageSize,
          sort_by: 'created_at',
          sort_order: 'desc',
          collection: config.gomind.collection,
          ...options,
        },
        project.gomind?.mcpUrl
      );
      if (this.scopes.get(project.id) !== scope) return [];
      return normalizeRecalledFacts(parsed);
    };

    let hitCap = false;
    // Request the newest facts first since recall is capped at maxPages.
    for (let page = 0; page < maxPages; page++) {
      const rows = await recall(predicates, { offset: page * pageSize });
      allRows.push(...rows);
      if (rows.length < pageSize) break;
      if (page === maxPages - 1) hitCap = true;
    }

    // Large collections can hit maxPages; ensure parent and dependency links are loaded.
    const linkPredicates = Array.from(
      new Set([
        ...(fields.parent?.predicate ? [fields.parent.predicate] : []),
        ...(fields.dependsOn?.predicates ?? []),
      ])
    );
    if (hitCap && linkPredicates.length > 0) {
      allRows.push(...(await recall(linkPredicates)));
    }

    const commentCache = commentsFor(scope, config);
    let mergedRows = allRows;
    let tasks = buildTasksFromFactRows(mergedRows, config, commentCache);
    if (hitCap) {
      const workspaces = this.getWorkspaces?.(project.id) ?? [];
      const recovered = await hydrateCappedTasks(tasks, workspaces, config, true, (query) =>
        recall(predicates, { query })
      );
      if (recovered.length > 0) {
        mergedRows = mergeHydratedFactRows(mergedRows, recovered);
        tasks = buildTasksFromFactRows(mergedRows, config, commentCache);
      }
    }
    // Older parents may only appear as links in the capped collection read.
    const parentReferences = await recallParentReferences(
      tasks,
      mergedRows,
      config,
      hitCap,
      (query) => recall(predicates, { query })
    );
    return { tasks, parentReferences };
  }

  private publishSnapshot(snap: ProjectTasksSnapshot) {
    this.snapshots.set(snap.projectId, snap);
    if (this.cache && snap.configured && snap.fetchedAt && !snap.error && !snap.syncing) {
      if (!snap.stale) {
        const scope = this.scopes.get(snap.projectId);
        if (scope) this.cache.saveTasksSnapshot(snap.projectId, scope.key, snap);
      }
    }
    this.onUpdate(snap);
    return snap;
  }

  private async syncConfigured(project: ProjectConfig, config: WorkflowConfig, scope: TaskScope) {
    const auth = this.gomindAuth.getStatus(project.id, project.gomind?.mcpUrl);

    const saved = this.snapshots.get(project.id);
    const prev = isDeepStrictEqual(saved?.config, config) ? saved : undefined;

    const snapshot: ProjectTasksSnapshot = {
      projectId: project.id,
      collection: config.gomind.collection,
      configured: true,
      config,
      tasks: prev?.tasks ?? [],
      parentReferences: prev?.parentReferences,
      fetchedAt: prev?.fetchedAt ?? null,
      syncing: false,
      error: null,
    };
    if (
      !auth.connected ||
      (project.gomind?.mcpUrl && auth.mcpUrl !== normalizeMcpUrl(project.gomind.mcpUrl))
    )
      return this.publishSnapshot({
        ...snapshot,
        error: 'Gomind MCP is not connected for this project.',
      });
    this.publishSnapshot({ ...snapshot, syncing: true, stale: prev?.stale });
    try {
      const result = await this.fetchTasks(project, config, scope);
      if (this.scopes.get(project.id) !== scope) return this.emptySnapshot(project);
      const latest = this.snapshots.get(project.id);
      return this.publishSnapshot({
        ...snapshot,
        ...result,
        tasks: this.preserveLoadedComments(result.tasks, latest, config),
        fetchedAt: new Date().toISOString(),
        stale: false,
      });
    } catch (err) {
      if (this.scopes.get(project.id) !== scope) return this.emptySnapshot(project);
      return this.publishSnapshot({
        ...snapshot,
        stale: Boolean(prev?.fetchedAt),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async syncProject(project: ProjectConfig): Promise<ProjectTasksSnapshot> {
    const scope = this.scopeFor(project);
    const existingInflight = this.inflight.get(project.id);
    if (existingInflight) return existingInflight;

    let runPromise!: Promise<ProjectTasksSnapshot>;
    runPromise = (async () => {
      await this.refreshRepoWorkflow(project);
      if (this.scopes.get(project.id) !== scope) return this.emptySnapshot(project);
      const { config, error: parseError } = this.resolveConfig(project);
      if (!config) {
        const saved = this.snapshots.get(project.id);
        if (parseError && saved?.configured && saved.config && saved.fetchedAt) {
          return this.publishSnapshot({
            ...saved,
            syncing: false,
            stale: true,
            error: parseError,
          });
        }
        const snap: ProjectTasksSnapshot = {
          projectId: project.id,
          collection: project.gomind?.collection ?? null,
          configured: false,
          config: null,
          tasks: [],
          fetchedAt: null,
          syncing: false,
          error: parseError,
        };
        return this.publishSnapshot(snap);
      }

      return this.syncConfigured(project, config, scope);
    })().finally(() => {
      if (this.inflight.get(project.id) === runPromise) {
        this.inflight.delete(project.id);
        if (this.autoRefresh) this.scheduleNext(project.id);
      }
    });

    this.inflight.set(project.id, runPromise);
    return runPromise;
  }

  /** A task ID is a capture from the original subject. It need not be reversible. */
  private syncedTask(project: ProjectConfig, config: WorkflowConfig, id: string, mode?: 'recent') {
    const snap = this.snapshots.get(project.id);
    // Supplemental parents can supply recent comments on a detail page, never a write target.
    const task =
      snap?.tasks.find((item) => item.id === id) ??
      (mode === 'recent' ? snap?.parentReferences?.find((item) => item.id === id) : undefined);
    if (
      !task ||
      snap?.collection !== config.gomind.collection ||
      !isDeepStrictEqual(snap.config, config)
    ) {
      throw new Error('Sync the project before editing this task.');
    }
    return task;
  }

  async getTaskComments(
    project: ProjectConfig,
    taskId: string,
    mode?: 'recent'
  ): Promise<{ ok: boolean; comments: GomindTaskComment[]; error: string | null }> {
    const { config, error } = this.resolveConfig(project);
    if (!config) {
      return { ok: false, comments: [], error: error ?? 'Workflow YAML is not configured.' };
    }

    try {
      const collection = config.gomind.collection;
      const scope = this.scopeFor(project);
      const cache = commentsFor(scope, config);
      const snap = this.snapshots.get(project.id);
      const cCfg = config.gomind.fields.comments;
      if (!cCfg) return { ok: true, comments: [], error: null };
      const task = this.syncedTask(project, config, taskId, mode);
      const taskSubject = task.subject;
      const sequence = commentSequence(cCfg.subjectPattern, task.id);

      // Always refresh the list of comment links so newly posted comments from agents appear
      const linksRes = await this.gomindAuth.callTool(
        project.id,
        'recall',
        {
          query: taskSubject,
          predicate: cCfg.linkPredicate,
          sort_by: 'created_at',
          sort_order: 'desc',
          depth: 0,
          limit: 100,
          collection,
        },
        project.gomind?.mcpUrl
      );
      const commentSubjects = Array.from(
        new Set(
          normalizeRecalledFacts(linksRes.parsed)
            .filter((f) => f.subject === taskSubject && f.predicate === cCfg.linkPredicate)
            .map((f) => f.object.trim())
            .filter(Boolean)
        )
      ).reverse();
      if (sequence) commentSubjects.sort(sequence.compare);

      if (this.scopes.get(project.id) !== scope) throw new Error('The project changed.');
      const requested = mode === 'recent' ? commentSubjects.slice(-3) : commentSubjects;
      const missing = requested.filter((subj) => !cache.has(subj));

      // Fetch uncached comments in parallel (append-only, cached thereafter)
      await Promise.all(
        missing.map(async (subj) => {
          const res = await this.gomindAuth.callTool(
            project.id,
            'recall',
            { query: subj, depth: 0, limit: 20, collection },
            project.gomind?.mcpUrl
          );
          const facts = normalizeRecalledFacts(res.parsed).filter((f) => f.subject === subj);
          const { body, author, createdAt } = parseCommentFacts(facts, cCfg);
          cache.set(subj, {
            subject: subj,
            index: sequence?.index(subj) ?? 0,
            body,
            author,
            createdAt,
          });
        })
      );

      if (this.scopes.get(project.id) !== scope) throw new Error('The project changed.');
      const comments = requested
        .map((subj) => cache.get(subj))
        .filter((c): c is GomindTaskComment => Boolean(c));

      if (snap?.tasks.includes(task) && this.snapshots.get(project.id) === snap) {
        const latestComment = comments[comments.length - 1] ?? null;
        const updatedSnap: ProjectTasksSnapshot = {
          ...snap,
          tasks: snap.tasks.map((t) =>
            t.id === task.id ? { ...t, commentSubjects, latestComment } : t
          ),
        };
        this.snapshots.set(project.id, updatedSnap);
        this.onUpdate(updatedSnap);
      }

      return { ok: true, comments, error: null };
    } catch (err) {
      return {
        ok: false,
        comments: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async writeUpdatedDate(
    project: ProjectConfig,
    config: WorkflowConfig,
    subject: string,
    previous?: RecalledFactRow
  ) {
    const mapping = config.gomind.fields.updatedAt;
    if (!mapping) return;
    const today = todayYyyyMmDd();
    if (mapping.jsonPath) {
      if (!previous?.ref) return;
      if (extractScalarFieldText(previous.object, mapping.jsonPath) === today) return;
      const nextObject = updateJsonObjectField(previous.object, mapping.jsonPath, today);
      if (!nextObject) return;
      await this.gomindAuth.callTool(
        project.id,
        'update',
        {
          collection: config.gomind.collection,
          subject,
          predicate: mapping.predicate,
          ref: previous.ref,
          if_object: previous.object,
          new_object: nextObject,
        },
        project.gomind?.mcpUrl
      );
      return;
    }
    if (previous?.object.trim() === today) return;
    const fact = { collection: config.gomind.collection, subject, predicate: mapping.predicate };
    await this.gomindAuth.callTool(
      project.id,
      previous?.ref ? 'update' : 'remember',
      previous?.ref
        ? { ...fact, ref: previous.ref, if_object: previous.object, new_object: today }
        : { ...fact, object: today },
      project.gomind?.mcpUrl
    );
  }

  private async resolveAuthor(project: ProjectConfig, config: WorkflowConfig, author?: string) {
    const ownerUser = await this.gomindAuth.ensureUserInfo(project.id);
    const ownerAuthor = ownerUser?.name?.trim() || ownerUser?.email?.trim() || '';
    return author?.trim() || ownerAuthor || config.gomind.writes.defaultAuthor || 'Benri';
  }

  private async writeStatusFact(
    project: ProjectConfig,
    config: WorkflowConfig,
    taskSubject: string,
    newStatus: string,
    statusFact: RecalledFactRow | undefined,
    sameJsonUpdate: boolean
  ) {
    const collection = config.gomind.collection;
    const { predicate: statusPred, jsonPath: statusJsonPath } = config.gomind.fields.status;
    if (statusJsonPath) {
      if (!statusFact?.ref) {
        throw new Error('Could not find the JSON task fact to update status.');
      }
      let nextObject = updateJsonObjectField(statusFact.object, statusJsonPath, newStatus);
      const updatedJsonPath = sameJsonUpdate ? config.gomind.fields.updatedAt?.jsonPath : undefined;
      if (nextObject && updatedJsonPath) {
        nextObject =
          updateJsonObjectField(nextObject, updatedJsonPath, todayYyyyMmDd()) ?? nextObject;
      }
      if (!nextObject) {
        throw new Error('Task status fact is not a valid JSON object.');
      }
      await this.gomindAuth.callTool(
        project.id,
        'update',
        {
          subject: taskSubject,
          predicate: statusPred,
          ref: statusFact.ref,
          if_object: statusFact.object,
          new_object: nextObject,
          collection,
        },
        project.gomind?.mcpUrl
      );
      return;
    }
    const tool = statusFact?.ref ? 'update' : 'remember';
    const args = statusFact?.ref
      ? {
          subject: taskSubject,
          predicate: statusPred,
          ref: statusFact.ref,
          if_object: statusFact.object,
          new_object: newStatus,
          collection,
        }
      : { subject: taskSubject, predicate: statusPred, object: newStatus, collection };
    await this.gomindAuth.callTool(project.id, tool, args, project.gomind?.mcpUrl);
  }

  private async writeStatus(
    project: ProjectConfig,
    config: WorkflowConfig,
    taskSubject: string,
    newStatus: string,
    author: string,
    checkCurrent: () => void,
    expected?: GomindTaskInfo
  ) {
    const collection = config.gomind.collection;
    const statusPred = config.gomind.fields.status.predicate;
    const statusJsonPath = config.gomind.fields.status.jsonPath;
    const updatedAtPred = config.gomind.fields.updatedAt?.predicate;
    const recallPredicates = Array.from(
      new Set(updatedAtPred ? [statusPred, updatedAtPred] : [statusPred])
    );
    // Read the current facts for fresh refs and optimistic if_object locks.
    const freshRes = await this.gomindAuth.callTool(
      project.id,
      'recall',
      {
        query: taskSubject,
        predicates: recallPredicates,
        depth: 0,
        limit: 20,
        collection,
      },
      project.gomind?.mcpUrl
    );
    checkCurrent();
    const freshFacts = normalizeRecalledFacts(freshRes.parsed).filter(
      (f) => f.subject === taskSubject
    );
    const statusFact = freshFacts.find((f) => f.predicate === statusPred);
    const updatedFact = freshFacts.find((f) => f.predicate === updatedAtPred);
    const oldStatus =
      (statusFact ? extractScalarFieldText(statusFact.object, statusJsonPath) : null) ?? 'none';

    if (oldStatus === newStatus) return;
    if (expected && (!statusFact?.ref || oldStatus !== expected.status)) {
      throw new Error('The task status changed during workspace creation.');
    }
    const sameJsonUpdate =
      Boolean(statusJsonPath) &&
      statusPred === updatedAtPred &&
      Boolean(config.gomind.fields.updatedAt?.jsonPath);
    await this.writeStatusFact(project, config, taskSubject, newStatus, statusFact, sameJsonUpdate);

    const changePred = config.gomind.writes.changeStatusPredicate;
    if (changePred) {
      checkCurrent();
      await this.gomindAuth.callTool(
        project.id,
        'remember',
        {
          subject: taskSubject,
          predicate: changePred,
          object: JSON.stringify({
            from: oldStatus || 'none',
            to: newStatus,
            at: new Date().toISOString(),
            by: author,
          }),
          collection,
        },
        project.gomind?.mcpUrl
      );
    }

    if (!sameJsonUpdate) {
      checkCurrent();
      await this.writeUpdatedDate(project, config, taskSubject, updatedFact);
    }
  }

  async updateTaskStatus(
    project: ProjectConfig,
    req: TaskStatusUpdateRequest,
    expected?: { task: GomindTaskInfo; config: WorkflowConfig }
  ): Promise<{ ok: boolean; task: GomindTaskInfo | null; error: string | null }> {
    const { config, error } = this.resolveConfig(project);
    if (!config) {
      return { ok: false, task: null, error: error ?? 'Workflow YAML is not configured.' };
    }
    const newStatus = req.newStatus.trim();
    if (!newStatus) {
      return { ok: false, task: null, error: 'New status cannot be empty.' };
    }

    try {
      const scope = this.scopeFor(project);
      const taskSubject = this.syncedTask(project, config, req.taskId).subject;
      const checkCurrent = () => {
        if (
          !this.getProjects().includes(project) ||
          this.scopeFor(project) !== scope ||
          this.syncedTask(project, config, req.taskId).subject !== taskSubject
        ) {
          throw new Error('The project, account or task changed. Sync tasks and try again.');
        }
      };
      if (
        expected &&
        (taskSubject !== expected.task.subject || !isDeepStrictEqual(config, expected.config))
      ) {
        throw new Error('The task or workflow changed during workspace creation.');
      }
      if (req.comment?.trim() && !config.gomind.fields.comments?.subjectPattern) {
        throw new Error('This workflow does not support posting comments.');
      }
      const updatedAtPred = config.gomind.fields.updatedAt?.predicate;
      const author = await this.resolveAuthor(project, config, req.author);
      checkCurrent();
      await this.writeStatus(
        project,
        config,
        taskSubject,
        newStatus,
        author,
        checkCurrent,
        expected?.task
      );

      let addedComment: GomindTaskComment | null = null;
      if (req.comment?.trim()) {
        checkCurrent();
        const cRes = await this.addTaskComment(project, {
          projectId: project.id,
          taskId: req.taskId,
          text: req.comment.trim(),
          author,
        });
        if (cRes.ok) addedComment = cRes.comment;
      }

      checkCurrent();
      const today = todayYyyyMmDd();
      let updatedTask: GomindTaskInfo | null = null;
      const latestSnap = this.snapshots.get(project.id);
      if (latestSnap) {
        const nextTasks = latestSnap.tasks.map((t) => {
          if (t.subject !== taskSubject) return t;
          updatedTask = {
            ...t,
            status: newStatus,
            lifecycle: getTaskLifecycleBucket(newStatus, config),
            updatedAt: updatedAtPred ? today : t.updatedAt,
            latestComment: addedComment ?? t.latestComment,
          };
          return updatedTask;
        });
        const nextSnap: ProjectTasksSnapshot = { ...latestSnap, tasks: nextTasks };
        this.snapshots.set(project.id, nextSnap);
        this.onUpdate(nextSnap);
      }

      return { ok: true, task: updatedTask, error: null };
    } catch (err) {
      return {
        ok: false,
        task: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async addTaskComment(
    project: ProjectConfig,
    req: TaskCommentAddRequest
  ): Promise<{ ok: boolean; comment: GomindTaskComment | null; error: string | null }> {
    const { config, error } = this.resolveConfig(project);
    if (!config) {
      return { ok: false, comment: null, error: error ?? 'Workflow YAML is not configured.' };
    }
    const text = req.text.trim();
    if (!text) {
      return { ok: false, comment: null, error: 'Comment text cannot be empty.' };
    }

    try {
      const collection = config.gomind.collection;
      const scope = this.scopeFor(project);
      const cache = commentsFor(scope, config);
      const snap = this.snapshots.get(project.id);
      const cCfg = config.gomind.fields.comments;
      const sequence = commentSequence(cCfg?.subjectPattern ?? null, req.taskId);
      if (!cCfg || !sequence) throw new Error('This workflow does not support posting comments.');
      const taskSubject = this.syncedTask(project, config, req.taskId).subject;
      const updatedAtPred = config.gomind.fields.updatedAt?.predicate;
      const author = await this.resolveAuthor(project, config, req.author);
      const today = todayYyyyMmDd();

      // Determine next comment index k
      const linkPredicates = Array.from(
        new Set(updatedAtPred ? [cCfg.linkPredicate, updatedAtPred] : [cCfg.linkPredicate])
      );
      const linksRes = await this.gomindAuth.callTool(
        project.id,
        'recall',
        {
          query: taskSubject,
          predicates: linkPredicates,
          sort_by: 'created_at',
          sort_order: 'desc',
          depth: 0,
          limit: 100,
          collection,
        },
        project.gomind?.mcpUrl
      );
      const facts = normalizeRecalledFacts(linksRes.parsed).filter(
        (f) => f.subject === taskSubject
      );
      const indexes = facts
        .filter((fact) => fact.predicate === cCfg.linkPredicate)
        .map((fact) => sequence.index(fact.object.trim()));
      const nextIdx = Math.max(0, ...indexes) + 1;
      const commentSubject = sequence.subject(nextIdx);
      const commentFacts = buildCommentFactsToWrite(cCfg, text, author, today, taskSubject);
      await Promise.all(
        commentFacts.map((fact) =>
          this.gomindAuth.callTool(
            project.id,
            'remember',
            { subject: commentSubject, ...fact, collection },
            project.gomind?.mcpUrl
          )
        )
      );
      await this.gomindAuth.callTool(
        project.id,
        'remember',
        { subject: taskSubject, predicate: cCfg.linkPredicate, object: commentSubject, collection },
        project.gomind?.mcpUrl
      );
      await this.writeUpdatedDate(
        project,
        config,
        taskSubject,
        facts.find((f) => f.predicate === updatedAtPred)
      );

      const comment: GomindTaskComment = {
        subject: commentSubject,
        index: nextIdx,
        body: text,
        author: cCfg.authorPredicate ? author : null,
        createdAt: cCfg.createdAtPredicate ? today : null,
      };
      cache.set(commentSubject, comment);

      if (snap && this.scopes.get(project.id) === scope) {
        const nextSnap: ProjectTasksSnapshot = {
          ...snap,
          tasks: snap.tasks.map((t) =>
            t.subject === taskSubject
              ? {
                  ...t,
                  updatedAt: updatedAtPred ? today : t.updatedAt,
                  commentSubjects: [...t.commentSubjects, commentSubject],
                  latestComment: comment,
                }
              : t
          ),
        };
        this.snapshots.set(project.id, nextSnap);
        this.onUpdate(nextSnap);
      }

      return { ok: true, comment, error: null };
    } catch (err) {
      return {
        ok: false,
        comment: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
