import { describe, expect, it, mock } from 'bun:test';
import assert from 'node:assert/strict';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { buildDraftPrompt } from '../electron/services/workflow-draft';
import type { ProjectConfig } from '../src/shared/types';
import {
  allConfiguredStatuses,
  extractTaskIdFromSubject,
  matchTaskToWorkspace,
  parseWorkflowYaml,
} from '../src/shared/workflow';

const subject = 'story:dept/Mix_42';
const note = 'thread:Mix_42/7';
const schema = { index_subject: 'guide:board', schema: { description: 'Stories have phases.' } };
const facts = [
  { subject: schema.index_subject, predicate: 'entry', object: subject },
  { subject, predicate: 'summary', object: 'A case-sensitive key' },
  { subject, predicate: 'phase', object: 'À faire', ref: 'r1' },
  { subject, predicate: 'discussion', object: note },
  { subject, predicate: 'docs', object: 'https://example.org/docs' },
  { subject: note, predicate: 'message', object: 'Plain text' },
];

function setup(comments: string) {
  const project: ProjectConfig = {
    id: 'p',
    name: 'Board',
    connectionType: 'ssh',
    serverAddress: 'example',
    pollIntervalSec: 10,
    createdAt: '',
    updatedAt: '',
    workflowYaml: `version: 1
gomind:
  collection: board
  entityType: story
  taskIdPattern: '^story:dept/(.+)$'
  fields:
    title: summary
    status: phase
    assignee: false
    priority: false
    labels: false
    prUrl: false
    updatedAt: false
    dependsOn: false
    comments: ${comments}
  statuses:
    queued: [À faire]
    active: [En cours]
    done: [Fini]
  writes:
    changeStatusPredicate: false`,
  };
  const callTool = mock(async (_id: string, tool: string, args: Record<string, unknown>) => {
    if (tool === 'get_collection_schema') return { parsed: schema };
    const rows = args.query
      ? facts.filter((row) => row.subject === args.query)
      : facts.filter((row) => row.subject === subject);
    return { parsed: { facts: rows } };
  });
  const user = { id: 'one' };
  const auth = {
    getStatus: () => ({ connected: true, user }),
    ensureUserInfo: async () => null,
    callTool,
  };
  const service = new GomindTasksService(
    () => [project],
    auth as unknown as GomindAuthService,
    () => {}
  );
  service.setAutoRefresh(false);
  const writes = () =>
    callTool.mock.calls.filter(([, tool]) => ['remember', 'update'].includes(tool));
  return { project, service, callTool, writes, user };
}

const request = { projectId: 'p', taskId: 'Mix_42', text: 'New message' };
const mapping = `
      linkPredicate: discussion
      bodyPredicate: message
      authorPredicate: false
      createdAtPredicate: false
      backlinkPredicate: false
      subjectPattern: `;

describe('collection-specific workflows', () => {
  it('uses the canonical index and samples unfamiliar entity types and their links without assuming their roles', async () => {
    const { service, callTool } = setup('false');
    const bundle = await service.collectDiscoveryBundle('p', 'board');
    expect(bundle.indexSubject).toBe(schema.index_subject);
    expect(bundle.schema).toEqual(schema.schema);
    expect(bundle.indexFacts).toEqual([{ predicate: 'entry', object: subject }]);
    expect(bundle.sampleEntities.map((entry) => entry.subject)).toEqual([subject, note]);
    const prompt = buildDraftPrompt(bundle, undefined, '');
    expect(prompt).toContain('thread:Mix_42/7');
    expect(prompt).toContain('À faire');
    expect(prompt).not.toContain('task:');
    for (const [, tool, args] of callTool.mock.calls) {
      expect(['get_collection_schema', 'recall']).toContain(tool);
      expect(args.collection).toBe('board');
      expect(args.entity_type).toBeUndefined();
      expect(String(args.query)).not.toContain('https://');
    }
  });

  it('never invents a subject or writes absent fields for a different task schema', async () => {
    const { service, project, callTool, writes } = setup('false');
    const { config, tasks } = await service.syncProject(project);
    expect(tasks[0]).toMatchObject({
      id: request.taskId,
      subject,
      title: 'A case-sensitive key',
      status: 'À faire',
    });
    assert(config);
    expect(allConfiguredStatuses(config)).toEqual(['À faire', 'En cours', 'Fini']);
    expect(callTool.mock.calls[0][2].predicates).toEqual(['summary', 'phase']);
    expect((await service.addTaskComment(project, request)).ok).toBe(false);
    const status = { projectId: 'p', taskId: request.taskId, newStatus: 'En cours' };
    expect((await service.updateTaskStatus(project, { ...status, taskId: 'MIX_42' })).ok).toBe(
      false
    );
    expect(writes()).toHaveLength(0);
    const changed = await service.updateTaskStatus(project, status);
    expect(changed.task).toMatchObject({ status: 'En cours', updatedAt: null });
    expect(writes()).toEqual([
      [
        'p',
        'update',
        {
          collection: 'board',
          subject,
          predicate: 'phase',
          ref: 'r1',
          if_object: 'À faire',
          new_object: 'En cours',
        },
      ],
    ]);
  });

  it('reads unnumbered comments without permitting writes if no subject convention is known', async () => {
    const { service, project, writes } = setup(`${mapping}null`);
    await service.syncProject(project);
    const result = await service.getTaskComments(project, request.taskId);
    expect(result.comments[0]).toMatchObject({ body: 'Plain text', subject: note });
    expect((await service.addTaskComment(project, request)).ok).toBe(false);
    expect(writes()).toHaveLength(0);
  });

  it('permits recent comments on a supplemental parent without granting task writes', async () => {
    const { service, project, callTool, writes, user } = setup(`${mapping}"thread:{id}/{index}"`);
    project.workflowYaml = project.workflowYaml?.replace(
      'title: summary',
      'title: summary\n    parent: epic'
    );
    const parent = 'story:dept/Roadmap';
    const comment = 'thread:Roadmap/1';
    const rows = [
      { subject, predicate: 'epic', object: parent },
      { subject: parent, predicate: 'summary', object: 'Release plan' },
      { subject: parent, predicate: 'phase', object: 'À faire', ref: 'r2' },
      { subject: parent, predicate: 'discussion', object: comment },
      { subject: comment, predicate: 'message', object: 'Parent comment' },
    ];
    callTool.mockImplementation(async (_id, _tool, args) => ({
      parsed: { facts: rows.filter((row) => row.subject === (args.query ?? subject)) },
    }));
    const snap = await service.syncProject(project);
    expect(snap.parentReferences?.[0]?.subject).toBe(parent);
    const taskId = 'Roadmap';
    const recent = await service.getTaskComments(project, taskId, 'recent');
    expect(recent.comments[0]?.body).toBe('Parent comment');
    expect(service.getSnapshot(project).tasks.map((task) => task.subject)).toEqual([subject]);
    expect((await service.addTaskComment(project, { ...request, taskId })).ok).toBe(false);
    const status = { projectId: project.id, taskId, newStatus: 'En cours' };
    expect((await service.updateTaskStatus(project, status)).ok).toBe(false);
    expect(writes()).toHaveLength(0);
    user.id = 'two';
    expect((await service.getTaskComments(project, taskId, 'recent')).ok).toBe(false);
  });

  it('drops cached comment bodies and late task reads across account changes', async () => {
    const { project, service, user, callTool } = setup(`${mapping}null`);
    await service.syncProject(project);
    const first = await service.getTaskComments(project, request.taskId, 'recent');
    expect(first.comments[0]?.body).toBe('Plain text');

    const pending = service.syncProject(project);
    user.id = 'two';
    service.syncSchedules();
    expect((await pending).tasks).toEqual([]);
    expect(service.getSnapshot(project).tasks).toEqual([]);
    expect((await service.getTaskComments(project, request.taskId, 'recent')).ok).toBe(false);
    await service.syncProject(project);
    callTool.mockImplementation(async (_id, _tool, args) => ({
      parsed: {
        facts:
          args.query === note
            ? [{ subject: note, predicate: 'message', object: 'Second account' }]
            : facts.filter((row) => row.subject === subject),
      },
    }));
    const second = await service.getTaskComments(project, request.taskId, 'recent');
    expect(second.comments[0]?.body).toBe('Second account');
  });

  it('does not publish a late comment response under a replacement account', async () => {
    const { service, project, user } = setup(`${mapping}null`);
    await service.syncProject(project);
    const pending = service.getTaskComments(project, request.taskId, 'recent');
    user.id = 'two';
    service.syncSchedules();
    expect(await pending).toMatchObject({ ok: false, comments: [] });
    expect(service.getSnapshot(project).tasks).toEqual([]);
  });

  for (const step of ['recall', 'update']) {
    it(`keeps a pending status edit with its original account when sign-in changes during ${step}`, async () => {
      const { service, project, user, callTool, writes } = setup('false');
      await service.syncProject(project);
      callTool.mockImplementation(async (_id, tool) => {
        if (tool === step && user.id === 'one') {
          user.id = 'two';
          service.syncSchedules();
          await service.syncProject(project);
        }
        return { parsed: { facts } };
      });
      const result = await service.updateTaskStatus(project, {
        projectId: project.id,
        taskId: request.taskId,
        newStatus: 'En cours',
      });
      expect(result).toMatchObject({ ok: false, task: null });
      expect(writes()).toHaveLength(step === 'recall' ? 0 : 1);
      expect(service.getSnapshot(project).tasks[0]?.status).toBe('À faire');
    });
  }

  it('uses configured comment numbering, predicates and original task subject on write', async () => {
    const { service, project, writes } = setup(`${mapping}"thread:{id}/{index}"`);
    await service.syncProject(project);
    const result = await service.addTaskComment(project, request);
    expect(result.comment).toMatchObject({ index: 8, subject: 'thread:Mix_42/8' });
    expect(writes().map(([, , args]) => args)).toEqual([
      {
        collection: 'board',
        subject: 'thread:Mix_42/8',
        predicate: 'message',
        object: request.text,
      },
      { collection: 'board', subject, predicate: 'discussion', object: 'thread:Mix_42/8' },
    ]);
  });

  it('uses the literal entity type by default and accepts IDs without a prefix or number', () => {
    const yaml = 'gomind: { collection: board, entityType: work.item }';
    const parsed = parseWorkflowYaml(yaml);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(extractTaskIdFromSubject('work.item:DarkMode', parsed.config)).toBe('DarkMode');
    expect(extractTaskIdFromSubject('workXitem:DarkMode', parsed.config)).toBeNull();
    const { workflowYaml } = setup(`${mapping}"thread:{id}"`).project;
    assert(workflowYaml);
    expect(parseWorkflowYaml(workflowYaml).ok).toBe(false);
  });

  it('keeps an explicit field map minimal and distinguishes ID case in an unchanged pattern', () => {
    const parsed = parseWorkflowYaml(`gomind:
  collection: board
  fields: { title: summary, status: phase }
workspaceLink: { namePattern: "{id}", branchPattern: "work/{id}" }`);
    if (!parsed.ok) throw new Error(parsed.error);
    const { config } = parsed;
    expect(config.gomind.fields.comments).toBeNull();
    expect(config.gomind.fields.updatedAt).toBeNull();
    expect(config.gomind.writes.changeStatusPredicate).toBeUndefined();
    const ws = {
      name: 'DarkMode',
      branch: 'work/DarkMode',
      path: '/dev/DarkMode',
      issueRef: 'DarkMode',
    };
    expect(matchTaskToWorkspace({ id: 'DarkMode' }, ws, config)).toBe(true);
    expect(matchTaskToWorkspace({ id: 'darkmode' }, ws, config)).toBe(false);
  });

  it('excludes comment links from bulk task recall while preserving loaded comments across syncs', async () => {
    const { service, project, callTool } = setup(`${mapping}null`);
    await service.syncProject(project);
    const bulkPredicates = callTool.mock.calls[0]?.[2]?.predicates;
    expect(bulkPredicates).toEqual(['summary', 'phase']);

    const loaded = await service.getTaskComments(project, request.taskId, 'recent');
    expect(loaded.ok).toBe(true);
    expect(loaded.comments[0]?.body).toBe('Plain text');
    expect(service.getSnapshot(project).tasks[0]?.commentSubjects).toEqual([note]);

    const resynced = await service.syncProject(project);
    expect(resynced.tasks[0]?.commentSubjects).toEqual([note]);
    expect(resynced.tasks[0]?.latestComment?.body).toBe('Plain text');
  });

  it('hydrates truncated tasks and unmatched active workspaces by exact ID when bulk recall hits the cap', async () => {
    const project: ProjectConfig = {
      id: 'gomind',
      name: 'GoMind',
      connectionType: 'ssh',
      serverAddress: 'example',
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: '',
      workflowYaml: `version: 1
gomind:
  collection: tasks
  entityType: task
  taskIdPattern: '^task:(GO-\\d+)$'
  fields:
    title: title
    description: description
    status: status
    assignee: assignee
    updatedAt: updated_on
    comments:
      linkPredicate: has_comment
      bodyPredicate: body
      authorPredicate: false
      createdAtPredicate: false
      backlinkPredicate: false
      subjectPattern: null
  statuses:
    queued: [todo]
    active: [in_progress]
    review: [in_review]
    done: [done]
workspaceLink:
  branchPattern: "{id_lower}"
  namePattern: "{id}"`,
    };

    const bulkRows: Array<{ subject: string; predicate: string; object: string }> = [
      // GO-95 only had its updated_on fact inside the 1,200-fact window (truncated).
      { subject: 'task:GO-95', predicate: 'updated_on', object: '2026-12-31' },
      // GO-90 has title/status/updated_on inside the window, while older description/assignee fell past the cutoff.
      { subject: 'task:GO-90', predicate: 'title', object: 'Workspace task with older metadata' },
      { subject: 'task:GO-90', predicate: 'status', object: 'in_progress' },
      { subject: 'task:GO-90', predicate: 'updated_on', object: '2026-12-30' },
    ];
    for (let idx = 200; bulkRows.length < 1200; idx++) {
      bulkRows.push(
        { subject: `task:GO-${idx}`, predicate: 'title', object: `Recent task ${idx}` },
        { subject: `task:GO-${idx}`, predicate: 'status', object: 'done' }
      );
    }

    const fullFactsBySubject: Record<
      string,
      Array<{ subject: string; predicate: string; object: string }>
    > = {
      'task:GO-95': [
        { subject: 'task:GO-95', predicate: 'title', object: 'Filter history by item' },
        { subject: 'task:GO-95', predicate: 'description', object: 'Click any row to filter.' },
        { subject: 'task:GO-95', predicate: 'status', object: 'in_review' },
        { subject: 'task:GO-95', predicate: 'assignee', object: 'Nanami' },
        { subject: 'task:GO-95', predicate: 'updated_on', object: '2026-12-31' },
      ],
      'task:GO-90': [
        { subject: 'task:GO-90', predicate: 'title', object: 'Workspace task with older metadata' },
        { subject: 'task:GO-90', predicate: 'description', object: 'Recovered description' },
        { subject: 'task:GO-90', predicate: 'status', object: 'in_progress' },
        { subject: 'task:GO-90', predicate: 'assignee', object: 'Yo' },
      ],
      'task:GO-83': [
        { subject: 'task:GO-83', predicate: 'title', object: 'Older workspace task past cap' },
        { subject: 'task:GO-83', predicate: 'description', object: 'Recovered via workspace ID' },
        { subject: 'task:GO-83', predicate: 'status', object: 'in_progress' },
        { subject: 'task:GO-83', predicate: 'assignee', object: 'Yo' },
      ],
    };

    const callTool = mock(async (_id: string, _tool: string, args: Record<string, unknown>) => {
      if (typeof args.query === 'string') {
        return { parsed: { facts: fullFactsBySubject[args.query] ?? [] } };
      }
      const offset = typeof args.offset === 'number' ? args.offset : 0;
      const limit = typeof args.limit === 'number' ? args.limit : 100;
      return { parsed: { facts: bulkRows.slice(offset, offset + limit) } };
    });

    const auth = {
      getStatus: () => ({ connected: true, user: { id: 'one' } }),
      ensureUserInfo: async () => null,
      callTool,
    };
    const workspaces = [
      { name: 'gomind', branch: 'main', path: '/git/gomind', issueRef: null },
      { name: 'go-95', branch: 'go-95', path: '/git/gomind/go-95', issueRef: null },
      { name: 'go-90', branch: 'go-90', path: '/git/gomind/go-90', issueRef: null },
      { name: 'go-83-2', branch: 'go-83', path: '/git/gomind/go-83-2', issueRef: null },
    ];
    const service = new GomindTasksService(
      () => [project],
      auth as unknown as GomindAuthService,
      () => {},
      undefined,
      (projectId) => (projectId === project.id ? workspaces : [])
    );
    service.setAutoRefresh(false);

    const snap = await service.syncProject(project);
    const byId = new Map(snap.tasks.map((task) => [task.id, task]));

    expect(byId.get('GO-95')).toMatchObject({
      title: 'Filter history by item',
      description: 'Click any row to filter.',
      status: 'in_review',
      assignee: 'Nanami',
    });
    expect(byId.get('GO-90')).toMatchObject({
      title: 'Workspace task with older metadata',
      description: 'Recovered description',
      status: 'in_progress',
      assignee: 'Yo',
    });
    expect(byId.get('GO-83')).toMatchObject({
      title: 'Older workspace task past cap',
      description: 'Recovered via workspace ID',
      status: 'in_progress',
      assignee: 'Yo',
    });

    const queryCalls = callTool.mock.calls
      .map(([, , args]) => args.query)
      .filter((query): query is string => typeof query === 'string');
    expect(queryCalls).toEqual(['task:GO-95', 'task:GO-90', 'task:GO-83']);
    // Bulk recall predicates must not include the comment link predicate.
    expect(callTool.mock.calls[0]?.[2]?.predicates).not.toContain('has_comment');
  });

  it('resolves non-direct subject patterns for capped workspaces, rejects ambiguous matches, and drops hydration on account switch', async () => {
    const project: ProjectConfig = {
      id: 'p-story',
      name: 'Stories',
      connectionType: 'ssh',
      serverAddress: 'example',
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: '',
      workflowYaml: `version: 1
gomind:
  collection: board
  entityType: story
  taskIdPattern: '^story:dept/(.+)$'
  fields:
    title: summary
    status: phase
    assignee: false
    priority: false
    labels: false
    prUrl: false
    updatedAt: false
    dependsOn: false
    comments: false
  statuses:
    queued: [À faire]
    active: [En cours]
    done: [Fini]
workspaceLink:
  branchPattern: "{id_lower}"
  namePattern: "{id}"`,
    };

    const bulkRows: Array<{ subject: string; predicate: string; object: string }> = [];
    for (let idx = 1; bulkRows.length < 1200; idx++) {
      bulkRows.push(
        { subject: `story:dept/S-${idx}`, predicate: 'summary', object: `Story ${idx}` },
        { subject: `story:dept/S-${idx}`, predicate: 'phase', object: 'Fini' }
      );
    }

    const storyQueryRows: Record<
      string,
      Array<{ subject: string; predicate: string; object: string }>
    > = {
      mix_42: [
        { subject: 'story:dept/Mix_42', predicate: 'summary', object: 'Recovered story' },
        { subject: 'story:dept/Mix_42', predicate: 'phase', object: 'En cours' },
      ],
      ambig_1: [
        { subject: 'story:dept/Ambig_1', predicate: 'summary', object: 'One' },
        { subject: 'story:dept/Ambig_1', predicate: 'phase', object: 'En cours' },
        { subject: 'story:dept/ambig_1', predicate: 'summary', object: 'Two' },
        { subject: 'story:dept/ambig_1', predicate: 'phase', object: 'En cours' },
      ],
    };

    const user = { id: 'one' };
    let switchOnHydrate = false;
    const callTool = mock(async (_id: string, _tool: string, args: Record<string, unknown>) => {
      if (typeof args.query === 'string') {
        const key = args.query.toLowerCase();
        if (switchOnHydrate && key === 'mix_42') {
          user.id = 'two';
          service.syncSchedules();
        }
        return { parsed: { facts: storyQueryRows[key] ?? [] } };
      }
      const offset = typeof args.offset === 'number' ? args.offset : 0;
      const limit = typeof args.limit === 'number' ? args.limit : 100;
      return { parsed: { facts: bulkRows.slice(offset, offset + limit) } };
    });

    const auth = {
      getStatus: () => ({ connected: true, user }),
      ensureUserInfo: async () => null,
      callTool,
    };
    const workspaces = [
      { name: 'mix_42', branch: 'mix_42', path: '/git/stories/mix_42', issueRef: null },
      { name: 'ambig_1', branch: 'ambig_1', path: '/git/stories/ambig_1', issueRef: null },
    ];
    const service = new GomindTasksService(
      () => [project],
      auth as unknown as GomindAuthService,
      () => {},
      undefined,
      () => workspaces
    );
    service.setAutoRefresh(false);

    const snap = await service.syncProject(project);
    expect(snap.tasks.find((task) => task.subject === 'story:dept/Mix_42')).toMatchObject({
      id: 'Mix_42',
      title: 'Recovered story',
      status: 'En cours',
    });
    expect(snap.tasks.some((task) => task.id.toLowerCase() === 'ambig_1')).toBe(false);

    switchOnHydrate = true;
    const stale = await service.syncProject(project);
    expect(stale.tasks).toEqual([]);
    expect(service.getSnapshot(project).tasks).toEqual([]);
  });

  it('reads and updates multiple task and comment fields packed inside a shared JSON predicate', async () => {
    const project: ProjectConfig = {
      id: 'packed',
      name: 'Packed',
      connectionType: 'ssh',
      serverAddress: 'example',
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: '',
      workflowYaml: `version: 1
gomind:
  collection: packed-tasks
  entityType: task
  taskIdPattern: '^task:(PK-\\d+)$'
  fields:
    title:
      predicate: data
      jsonPath: title
      locale: en
    description:
      predicate: data
      jsonPath: description
      locale: en
    status: status
    assignee:
      predicate: data
      jsonPath: assignee
    priority:
      predicate: data
      jsonPath: priority
    labels:
      predicate: data
      jsonPath: labels
    updatedAt:
      predicate: data
      jsonPath: updated_on
    dependsOn: false
    comments:
      linkPredicate: comment
      backlinkPredicate: task
      subjectPattern: "comment:{id}-{index}"
      bodyPredicate: data
      bodyJsonPath: body
      bodyLocale: en
      bilingualLocales: [en]
      authorPredicate: data
      authorJsonPath: author
      createdAtPredicate: data
      createdAtJsonPath: created_on
  statuses:
    queued: [todo]
    active: [in_progress]
    review: [in_review]
    done: [done]
  writes:
    changeStatusPredicate: false`,
    };

    const taskSubject = 'task:PK-111';
    const existingComment = 'comment:PK-111-1';
    const initialData = JSON.stringify({
      title: { en: 'Countdown deadline', jp: 'カウントダウン' },
      description: { en: 'Expose approval date.', jp: '承認日を返す' },
      assignee: 'Sam',
      priority: 'p2',
      labels: ['Feature', 'creator'],
      updated_on: '2026-01-01',
    });
    const packedRows = [
      { subject: taskSubject, predicate: 'data', object: initialData, ref: 'ref-data' },
      { subject: taskSubject, predicate: 'status', object: 'in_review', ref: 'ref-status' },
      { subject: taskSubject, predicate: 'comment', object: existingComment, ref: 'ref-link' },
      {
        subject: existingComment,
        predicate: 'data',
        object: JSON.stringify({
          author: 'Riley',
          created_on: '2026-01-02',
          body: { en: 'Looks good' },
        }),
        ref: 'ref-c1',
      },
    ];

    const callTool = mock(async (_id: string, tool: string, args: Record<string, unknown>) => {
      if (tool !== 'recall') return { parsed: { ok: true } };
      const predList = Array.isArray(args.predicates)
        ? (args.predicates as string[])
        : typeof args.predicate === 'string'
          ? [args.predicate]
          : null;
      const rows = packedRows.filter((row) => {
        if (typeof args.query === 'string' && row.subject !== args.query) return false;
        if (predList && !predList.includes(row.predicate)) return false;
        return true;
      });
      return { parsed: { facts: rows } };
    });

    const auth = {
      getStatus: () => ({ connected: true, user: { id: 'one', name: 'Sam' } }),
      ensureUserInfo: async () => ({ id: 'one', name: 'Sam' }),
      callTool,
    };
    const service = new GomindTasksService(
      () => [project],
      auth as unknown as GomindAuthService,
      () => {}
    );
    service.setAutoRefresh(false);

    const snap = await service.syncProject(project);
    expect(callTool.mock.calls[0]?.[2]?.predicates).toEqual(['data', 'status']);
    expect(snap.tasks[0]).toMatchObject({
      id: 'PK-111',
      title: 'Countdown deadline',
      description: 'Expose approval date.',
      status: 'in_review',
      assignee: 'Sam',
      priority: 'p2',
      labels: ['Feature', 'creator'],
      updatedAt: '2026-01-01',
    });

    const comments = await service.getTaskComments(project, 'PK-111');
    expect(comments.ok).toBe(true);
    expect(comments.comments[0]).toMatchObject({
      subject: existingComment,
      author: 'Riley',
      createdAt: '2026-01-02',
      body: 'Looks good',
    });

    const statusUpdate = await service.updateTaskStatus(project, {
      projectId: project.id,
      taskId: 'PK-111',
      newStatus: 'done',
    });
    expect(statusUpdate.ok).toBe(true);
    const updateCalls = callTool.mock.calls.filter(([, tool]) => tool === 'update');
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[0]?.[2]).toMatchObject({
      subject: taskSubject,
      predicate: 'status',
      ref: 'ref-status',
      new_object: 'done',
    });
    const patchedDataCall = updateCalls[1]?.[2] as Record<string, unknown>;
    expect(patchedDataCall.predicate).toBe('data');
    expect(patchedDataCall.if_object).toBe(initialData);
    const patchedObj = JSON.parse(String(patchedDataCall.new_object)) as Record<string, unknown>;
    expect(patchedObj.title).toEqual({ en: 'Countdown deadline', jp: 'カウントダウン' });
    expect(patchedObj.assignee).toBe('Sam');
    expect(patchedObj.updated_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    callTool.mockClear();
    const added = await service.addTaskComment(project, {
      projectId: project.id,
      taskId: 'PK-111',
      text: 'Verified locally',
    });
    expect(added.ok).toBe(true);
    const rememberCalls = callTool.mock.calls
      .filter(([, tool]) => tool === 'remember')
      .map(([, , args]) => args);
    const dataWrite = rememberCalls.find(
      (args) => args.subject === 'comment:PK-111-2' && args.predicate === 'data'
    );
    expect(dataWrite).toBeDefined();
    expect(JSON.parse(String(dataWrite?.object))).toMatchObject({
      body: { en: 'Verified locally' },
      author: 'Sam',
    });
    expect(rememberCalls).toContainEqual({
      collection: 'packed-tasks',
      subject: 'comment:PK-111-2',
      predicate: 'task',
      object: taskSubject,
    });
    expect(rememberCalls).toContainEqual({
      collection: 'packed-tasks',
      subject: taskSubject,
      predicate: 'comment',
      object: 'comment:PK-111-2',
    });

    expect(
      parseWorkflowYaml(
        'gomind:\n  collection: x\n  fields:\n    title: { predicate: data, jsonPath: "__proto__.polluted" }\n    status: status'
      ).ok
    ).toBe(false);
  });
});
