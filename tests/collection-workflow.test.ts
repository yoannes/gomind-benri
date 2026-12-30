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
});
