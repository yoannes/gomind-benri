import { describe, expect, it } from 'bun:test';
import YAML from 'yaml';
import { deriveUserInfoEndpoint, parseToolPayload } from '../electron/services/gomind-auth';
import { buildTasksFromFactRows } from '../electron/services/gomind-tasks';
import { getRelayAccountsCacheKey } from '../electron/services/relay-manager';
import {
  buildDraftPrompt,
  explainAgentFailure,
  extractYamlAndSummary,
} from '../electron/services/workflow-draft';
import { taskStatusLabel } from '../src/shared/task-status';
import {
  allConfiguredStatuses,
  buildDefaultWorkflowYaml,
  canCreateTaskWorkspace,
  chooseWorkflowYaml,
  classifyWorkspaceAttention,
  extractLocalizedText,
  extractTaskIdFromSubject,
  findChildTasks,
  findParentTask,
  formatLocalizedText,
  getOpenTasksWithoutWorkspace,
  matchesGomindUserAssignee,
  matchTaskToWorkspace,
  parseWorkflowYaml,
  tasksWithoutWorkspace,
} from '../src/shared/workflow';

const mappedWorkflow = `gomind:
  collection: demo-tasks
  statuses:
    queued: [ready, todo]
    active: [in_progress]
    review: [in_review, qa]
    done: [shipped, canceled]
attention:
  hideUnlinkedStatuses: [qa, external]
  staleStackStatuses: [qa, shipped, canceled]`;

describe('benri.yaml workflow parser & task matcher', () => {
  it('parses the default Linear/Gomind YAML template cleanly', () => {
    const yaml = buildDefaultWorkflowYaml('demo-tasks');
    const parsed = parseWorkflowYaml(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.config.gomind.collection).toBe('demo-tasks');
    expect(parsed.config.gomind.indexSubject).toBe('index:demo-tasks');
    expect(parsed.config.gomind.fields.title.locale).toBe('en');
    expect(parsed.config.gomind.fields.comments?.bilingualLocales).toEqual(['en', 'pt']);
    expect(parsed.config.attention.idleAfterMinutes).toBe(15);

    expect(extractTaskIdFromSubject('task:EX-91', parsed.config)).toBe('EX-91');
    expect(extractTaskIdFromSubject('comment:EX-91-1', parsed.config)).toBeNull();
  });

  it('rejects invalid YAML, missing collection, and broken regex patterns', () => {
    expect(parseWorkflowYaml('').ok).toBe(false);
    expect(parseWorkflowYaml('version: 2\ngomind:\n  collection: x').ok).toBe(false);
    expect(parseWorkflowYaml('version: 1\ngomind:\n  entityType: task').ok).toBe(false);
    expect(
      parseWorkflowYaml('version: 1\ngomind:\n  collection: c\n  taskIdPattern: "[unclosed"').ok
    ).toBe(false);
  });

  it('keeps field labels separate from GoMind predicates, locales and status values', () => {
    const parsed = parseWorkflowYaml(`gomind:
  collection: board
  fields:
    title: { predicate: summary, locale: ja, label: 件名 }
    status: { predicate: phase, label: "  Delivery Stage  " }
    assignee: { predicate: assigned_to, label: Owner }
    labels: { predicate: tags, label: Topics }
    dependsOn: { predicates: [needs, blocked_by], label: Prerequisites }
    comments: { linkPredicate: note, label: Discussion }
  statuses:
    active: [in_progress]`);
    if (!parsed.ok) throw new Error(parsed.error);
    const { fields } = parsed.config.gomind;
    expect(fields.title).toEqual({ predicate: 'summary', locale: 'ja', label: '件名' });
    expect(fields.status).toEqual({ predicate: 'phase', label: 'Delivery Stage' });
    expect(fields.assignee).toEqual({ predicate: 'assigned_to', label: 'Owner' });
    expect(fields.labels).toEqual({ predicate: 'tags', label: 'Topics' });
    expect(fields.dependsOn).toEqual({
      predicates: ['needs', 'blocked_by'],
      label: 'Prerequisites',
    });
    expect(fields.comments).toMatchObject({ linkPredicate: 'note', label: 'Discussion' });
    const subject = 'task:Item';
    const [task] = buildTasksFromFactRows(
      [
        { ref: 'a', subject, predicate: 'summary', object: '{"ja":"見出し","en":"Title"}' },
        { ref: 'b', subject, predicate: 'phase', object: 'in_progress' },
        { ref: 'c', subject, predicate: 'Delivery Stage', object: 'other' },
      ],
      parsed.config
    );
    expect(task).toMatchObject({ title: '見出し', status: 'in_progress', lifecycle: 'active' });
  });

  it('keeps the existing field mappings when labels are absent, blank or disabled', () => {
    const parsed = parseWorkflowYaml(`gomind:
  collection: board
  fields:
    title: summary
    status: { predicate: phase, label: " " }
    priority: { predicate: rank, label: null }
    updatedAt: { predicate: null, label: Edited }
    dependsOn: { predicates: [], label: Needs }
    comments: false`);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.config.gomind.fields).toMatchObject({
      title: { predicate: 'summary' },
      status: { predicate: 'phase' },
      priority: { predicate: 'rank' },
      updatedAt: null,
      dependsOn: null,
      comments: null,
    });
    expect(parsed.config.gomind.fields.status.label).toBeUndefined();
    expect(parsed.config.gomind.fields.priority?.label).toBeUndefined();
  });

  it('identifies the field with an invalid label', () => {
    for (const label of ['42', '[Stage]', 'false', '"First\\nSecond"']) {
      const result = parseWorkflowYaml(`gomind:
  collection: board
  fields:
    status: { predicate: phase, label: ${label} }`);
      expect(result).toEqual({
        ok: false,
        error: 'gomind.fields.status.label must be a single line of text.',
      });
    }
  });

  it('labels configured and observed statuses without changing GoMind values or workflow rules', () => {
    const parsed = parseWorkflowYaml(`gomind:
  collection: board
  fields:
    status: { predicate: phase, label: Stage }
  statuses:
    active: [In_Progress]
    review: [qa]
  statusLabels:
    in_progress: "  In Progress  "
    QA: QA
    needs_design: デザイン待ち
    label_only: Unused`);
    if (!parsed.ok) throw new Error(parsed.error);
    const { config } = parsed;
    expect(config.gomind.fields.status.label).toBe('Stage');
    expect(allConfiguredStatuses(config)).toEqual(['In_Progress', 'qa']);
    expect(config.workspaceCreate.allowedStatuses).toEqual(['In_Progress']);
    expect(taskStatusLabel('In_Progress', config)).toBe('In Progress');
    expect(taskStatusLabel('qa', config)).toBe('QA');
    const [task] = buildTasksFromFactRows(
      [{ ref: 'a', subject: 'task:A', predicate: 'phase', object: 'needs_design' }],
      config
    );
    expect(task).toMatchObject({ status: 'needs_design', lifecycle: 'unknown' });
    expect(taskStatusLabel(task.status, config)).toBe('デザイン待ち');
    expect(canCreateTaskWorkspace(task, config)).toBe(true);
  });

  it('preserves original status spelling for missing, empty and blank labels', () => {
    for (const mapping of ['', 'null', '{}', '{Raw_Key: "  ", Other: null}']) {
      const parsed = parseWorkflowYaml(`gomind:
  collection: board
  statusLabels: ${mapping}`);
      if (!parsed.ok) throw new Error(parsed.error);
      expect(taskStatusLabel('Raw_Key', parsed.config)).toBe('Raw_Key');
      expect(taskStatusLabel('Other', parsed.config)).toBe('Other');
      expect(taskStatusLabel('constructor', parsed.config)).toBe('constructor');
      expect(taskStatusLabel('__proto__', parsed.config)).toBe('__proto__');
    }
    const original = parseWorkflowYaml(mappedWorkflow);
    if (!original.ok) throw new Error(original.error);
    expect(taskStatusLabel('in_progress', original.config)).toBe('in_progress');
  });

  it('reports invalid status label mappings and ambiguous status names', () => {
    for (const mapping of [
      '[ready]',
      'Ready',
      '{" ": Ready}',
      '{ready: 42}',
      '{ready: [Ready]}',
      '{ready: "First\\nSecond"}',
      '{ready: Ready, READY: Other}',
    ]) {
      const result = parseWorkflowYaml(`gomind:
  collection: board
  statusLabels: ${mapping}`);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('gomind.statusLabels');
    }
  });

  it('handles bilingual JSON and plain strings for read and write formatting', () => {
    expect(extractLocalizedText('{"en":"Fix login","pt":"Corrigir login"}', 'en')).toBe(
      'Fix login'
    );
    expect(extractLocalizedText('{"en":"Fix login","pt":"Corrigir login"}', 'pt')).toBe(
      'Corrigir login'
    );
    expect(extractLocalizedText('Plain title', 'en')).toBe('Plain title');
    expect(formatLocalizedText('Shipped fix', ['en', 'pt'])).toBe(
      '{"en":"Shipped fix","pt":"Shipped fix"}'
    );
    expect(formatLocalizedText('Shipped fix')).toBe('Shipped fix');
  });

  it('matches tasks to workspaces by branch, name prefix, issueRef, or folder', () => {
    const parsed = parseWorkflowYaml(buildDefaultWorkflowYaml('demo-tasks'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(
      matchTaskToWorkspace(
        { id: 'EX-91' },
        { name: 'ex-91', branch: 'ex-91', path: '/srv/git/atlas/ex-91', issueRef: null },
        parsed.config
      )
    ).toBe(true);

    expect(
      matchTaskToWorkspace(
        { id: 'EX-91' },
        {
          name: 'EX-91 Onboarding card',
          branch: 'feat/something',
          path: '/tmp/other',
          issueRef: null,
        },
        parsed.config
      )
    ).toBe(true);

    expect(
      matchTaskToWorkspace(
        { id: 'EX-91' },
        { name: 'ex-88', branch: 'ex-88', path: '/srv/git/atlas/ex-88', issueRef: null },
        parsed.config
      )
    ).toBe(false);
  });

  it('keeps hidden and terminal tasks searchable for creation and excludes blank and linked tasks', () => {
    const parsed = parseWorkflowYaml(mappedWorkflow);
    if (!parsed.ok) throw new Error('expected valid config');
    const config = parsed.config;
    config.workspaceLink.branchPattern = 'ticket-{id_lower}';
    const statuses = [
      'ready',
      'in_progress',
      'qa',
      'todo',
      'in_review',
      'shipped',
      'canceled',
      'Needs_Design',
      'QA',
      'External',
      ' ',
    ];
    const tasks = buildTasksFromFactRows(
      statuses.map((status, index) => ({
        ref: String(index),
        subject: `task:EX-${index + 1}`,
        predicate: 'status',
        object: status,
      })),
      config
    );
    const workspace = {
      branch: 'feat/ticket-ex-4',
      issueRef: 'EX-5',
      name: 'Fix auth',
      path: '/dev',
    };

    const visible = getOpenTasksWithoutWorkspace(tasks, [], config);
    expect(visible.map((task) => task.id)).toEqual(['EX-8', 'EX-5', 'EX-4', 'EX-2', 'EX-1']);
    expect(visible[0]).toMatchObject({ status: 'Needs_Design', lifecycle: 'unknown' });
    expect(canCreateTaskWorkspace(visible[0], config)).toBe(true);
    expect(getOpenTasksWithoutWorkspace(tasks, [workspace], config).map((task) => task.id)).toEqual(
      ['EX-8', 'EX-2', 'EX-1']
    );
    const { searchable } = tasksWithoutWorkspace(tasks, [workspace], config);
    expect(searchable.map((task) => task.id)).toEqual([
      'EX-10',
      'EX-9',
      'EX-8',
      'EX-7',
      'EX-6',
      'EX-3',
      'EX-2',
      'EX-1',
    ]);
    config.workspaceCreate.enabled = false;
    const disabled = tasksWithoutWorkspace(tasks, [workspace], config);
    expect(disabled.searchable).toEqual(disabled.open);
  });

  it('classifies workspace attention buckets (needs_input, in_review, idle_forgotten, stale_stack, working)', () => {
    const parsed = parseWorkflowYaml(mappedWorkflow);
    if (!parsed.ok) throw new Error('expected valid config');
    const cfg = parsed.config;
    const now = Date.parse('2026-12-13T15:00:00.000Z');

    const activeTask = {
      id: 'EX-91',
      subject: 'task:EX-91',
      title: 'Fix dashboard',
      status: 'in_progress',
      lifecycle: 'active' as const,
      assignee: 'Sam',
      priority: 'p1',
      labels: ['Bug'],
      prUrl: null,
      updatedAt: '2026-12-13',
      dependsOn: [],
      commentSubjects: [],
      latestComment: null,
    };

    // 1. Waiting agent -> needs_input
    expect(
      classifyWorkspaceAttention(
        {
          agents: [
            {
              sessionId: 's1',
              kind: 'chat',
              agentType: 'claude',
              state: 'waiting',
              title: null,
              worktreeId: null,
              worktreePath: null,
              terminalHandle: null,
              paneKey: null,
              lastPrompt: null,
              lastReply: null,
            },
          ],
          terminals: [],
          lastActivityAt: '2026-12-13T14:59:00.000Z',
        },
        activeTask,
        [],
        cfg,
        now
      ).kind
    ).toBe('needs_input');

    // 2. Done agent idle for 30m on active task -> idle_forgotten
    const idleRes = classifyWorkspaceAttention(
      {
        agents: [
          {
            sessionId: 's1',
            kind: 'chat',
            agentType: 'claude',
            state: 'done',
            title: null,
            worktreeId: null,
            worktreePath: null,
            terminalHandle: null,
            paneKey: null,
            lastPrompt: null,
            lastReply: null,
          },
        ],
        terminals: [],
        lastActivityAt: '2026-12-13T14:30:00.000Z',
      },
      activeTask,
      [],
      cfg,
      now
    );
    expect(idleRes.kind).toBe('idle_forgotten');
    expect(idleRes.idleMinutes).toBe(30);

    // 3. QA task with running containers -> stale_stack
    expect(
      classifyWorkspaceAttention(
        {
          agents: [],
          terminals: [],
          lastActivityAt: '2026-12-13T14:58:00.000Z',
        },
        { ...activeTask, status: 'qa', lifecycle: 'review' },
        [{ health: 'healthy', state: 'running' }],
        cfg,
        now
      ).kind
    ).toBe('stale_stack');

    // 4. In-review task stays visible even while an agent is still working
    expect(
      classifyWorkspaceAttention(
        {
          agents: [
            {
              sessionId: 's1',
              kind: 'chat',
              agentType: 'claude',
              state: 'working',
              title: null,
              worktreeId: null,
              worktreePath: null,
              terminalHandle: null,
              paneKey: null,
              lastPrompt: null,
              lastReply: null,
            },
          ],
          terminals: [],
          lastActivityAt: '2026-12-13T14:59:00.000Z',
        },
        { ...activeTask, status: 'in_review', lifecycle: 'review' },
        [],
        cfg,
        now
      ).kind
    ).toBe('in_review');

    // 5. A waiting agent on a review task still needs input first
    expect(
      classifyWorkspaceAttention(
        {
          agents: [
            {
              sessionId: 's1',
              kind: 'chat',
              agentType: 'claude',
              state: 'waiting',
              title: null,
              worktreeId: null,
              worktreePath: null,
              terminalHandle: null,
              paneKey: null,
              lastPrompt: null,
              lastReply: null,
            },
          ],
          terminals: [],
          lastActivityAt: '2026-12-13T14:59:00.000Z',
        },
        { ...activeTask, status: 'in_review', lifecycle: 'review' },
        [],
        cfg,
        now
      ).kind
    ).toBe('needs_input');
  });

  it('decodes Gomind MCP TOON recall payloads and builds structured tasks', () => {
    const toon = [
      'count: 4',
      'facts[4]{object,predicate,ref,score,subject}:',
      '  "{\\"en\\":\\"Fix auth\\",\\"pt\\":\\"Corrigir auth\\"}",title,A1B2C,1,"task:EX-91"',
      '  in_progress,status,D3E4F,1,"task:EX-91"',
      '  Sam,assignee,G5H6I,1,"task:EX-91"',
      '  "comment:EX-91-2",comment,J7K8L,1,"task:EX-91"',
      'search_mode: exact',
    ].join('\n');

    const decoded = parseToolPayload(toon) as { facts: Array<Record<string, unknown>> };
    expect(Array.isArray(decoded.facts)).toBe(true);
    expect(decoded.facts).toHaveLength(4);

    const parsed = parseWorkflowYaml(mappedWorkflow);
    if (!parsed.ok) throw new Error('expected valid config');

    const tasks = buildTasksFromFactRows(
      decoded.facts.map((f) => ({
        ref: String(f.ref),
        subject: String(f.subject),
        predicate: String(f.predicate),
        object: String(f.object),
      })),
      parsed.config
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0].id).toBe('EX-91');
    expect(tasks[0].title).toBe('Fix auth');
    expect(tasks[0].status).toBe('in_progress');
    expect(tasks[0].lifecycle).toBe('active');
    expect(tasks[0].assignee).toBe('Sam');
    expect(tasks[0].commentSubjects).toEqual(['comment:EX-91-2']);
  });

  it('reads a configured description in its own locale and respects disabled fields', () => {
    for (const mapping of ['{ predicate: details, locale: pt }', 'false']) {
      const parsed = parseWorkflowYaml(`gomind:
  collection: board
  fields:
    title: summary
    description: ${mapping}
    status: phase`);
      if (!parsed.ok) throw new Error(parsed.error);
      const [task] = buildTasksFromFactRows(
        [
          { ref: 'a', subject: 'task:Item', predicate: 'summary', object: 'Summary' },
          {
            ref: 'b',
            subject: 'task:Item',
            predicate: 'details',
            object: '{"en":"Test","pt":"Teste"}',
          },
        ],
        parsed.config
      );
      expect(task.title).toBe('Summary');
      expect(task.description).toBe(mapping === 'false' ? undefined : 'Teste');
    }
  });

  it('extracts parent links, resolves parent/subtasks, and avoids subtask workspace prefix collisions', () => {
    const parsed = parseWorkflowYaml(`version: 1
gomind:
  collection: tasks
  taskIdPattern: '^task:(GO-\\d+(?:-\\d+)?)$'
  fields:
    title: title
    status: status
    parent: parent
workspaceLink:
  branchPattern: "{id_lower}"
  namePattern: "{id_lower}"
`);
    if (!parsed.ok) throw new Error(parsed.error);
    const tasks = buildTasksFromFactRows(
      [
        { ref: '1', subject: 'task:GO-82', predicate: 'title', object: 'Integrations' },
        { ref: '2', subject: 'task:GO-82', predicate: 'status', object: 'in_progress' },
        { ref: '3', subject: 'task:GO-82', predicate: 'parent', object: 'task:GO-82' },
        { ref: '4', subject: 'task:GO-82-10', predicate: 'title', object: 'monday.com' },
        { ref: '5', subject: 'task:GO-82-10', predicate: 'status', object: 'todo' },
        { ref: '6', subject: 'task:GO-82-10', predicate: 'parent', object: 'task:GO-82' },
        { ref: '7', subject: 'task:GO-82-2', predicate: 'title', object: 'HubSpot' },
        { ref: '8', subject: 'task:GO-82-2', predicate: 'status', object: 'qa' },
        { ref: '9', subject: 'task:GO-82-2', predicate: 'parent', object: 'task:GO-82' },
        { ref: '10', subject: 'task:GO-67', predicate: 'title', object: 'Legacy child' },
        { ref: '11', subject: 'task:GO-67', predicate: 'status', object: 'todo' },
        { ref: '12', subject: 'task:GO-67', predicate: 'parent', object: 'task:GO-82' },
      ],
      parsed.config
    );
    const parent = tasks.find((t) => t.id === 'GO-82');
    const child = tasks.find((t) => t.id === 'GO-82-2');
    if (!parent || !child) throw new Error('Expected parent and child tasks');
    expect(parent.parentId).toBeUndefined();
    expect(child.parentId).toBe('GO-82');
    expect(findParentTask(child, tasks)?.id).toBe('GO-82');
    expect(findChildTasks(parent, tasks).map((t) => t.id)).toEqual([
      'GO-67',
      'GO-82-2',
      'GO-82-10',
    ]);

    const childWs = { name: 'go-82-2', branch: 'go-82-2', path: '/w/go-82-2', issueRef: null };
    const slugWs = {
      name: 'go-82-integrations',
      branch: 'other',
      path: '/w/other',
      issueRef: null,
    };
    expect(matchTaskToWorkspace(parent, childWs, parsed.config)).toBe(false);
    expect(matchTaskToWorkspace(child, childWs, parsed.config)).toBe(true);
    expect(matchTaskToWorkspace(parent, slugWs, parsed.config)).toBe(true);
    expect(
      getOpenTasksWithoutWorkspace(tasks, [childWs], parsed.config).map((t) => t.id)
    ).toContain('GO-82');
  });

  it('defaults gomind.fields.dependsOn to depends_on and blocked_by and extracts dependency task IDs', () => {
    const defaultParsed = parseWorkflowYaml('version: 1\ngomind:\n  collection: tasks\n');
    expect(defaultParsed.ok).toBe(true);
    if (!defaultParsed.ok) return;
    expect(defaultParsed.config.gomind.fields.dependsOn).toEqual({
      predicates: ['depends_on', 'blocked_by'],
    });

    const customParsed = parseWorkflowYaml(`version: 1
gomind:
  collection: tasks
  fields:
    title: title
    status: status
    dependsOn: [requires, blocked_by]
`);
    expect(customParsed.ok).toBe(true);
    if (!customParsed.ok) return;
    expect(customParsed.config.gomind.fields.dependsOn).toEqual({
      predicates: ['requires', 'blocked_by'],
    });

    const disabledParsed = parseWorkflowYaml(`version: 1
gomind:
  collection: tasks
  fields:
    title: title
    status: status
    dependsOn: false
`);
    expect(disabledParsed.ok).toBe(true);
    if (!disabledParsed.ok) return;
    expect(disabledParsed.config.gomind.fields.dependsOn).toBeNull();

    const tasks = buildTasksFromFactRows(
      [
        { ref: 'r1', subject: 'task:GO-89', predicate: 'title', object: 'Child PR' },
        { ref: 'r2', subject: 'task:GO-89', predicate: 'status', object: 'in_progress' },
        { ref: 'r3', subject: 'task:GO-89', predicate: 'depends_on', object: 'task:GO-86' },
        { ref: 'r4', subject: 'task:GO-89', predicate: 'blocked_by', object: 'task:GO-85' },
        { ref: 'r5', subject: 'task:GO-89', predicate: 'depends_on', object: 'task:GO-89' },
        { ref: 'r6', subject: 'task:GO-89', predicate: 'blocked_by', object: 'none' },
        { ref: 'r7', subject: 'task:GO-89', predicate: 'depends_on', object: ' None , task:GO-84' },
        {
          ref: 'r8',
          subject: 'task:GO-89',
          predicate: 'blocked_by',
          object: '["task:NONE","None-1"]',
        },
      ],
      defaultParsed.config
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0].dependsOn).toEqual(['GO-86', 'GO-85', 'GO-84', 'None-1']);
  });

  it('extracts fenced YAML and summary from agent draft output', () => {
    const out = [
      '```yaml',
      'version: 1',
      'gomind:',
      '  collection: demo-tasks',
      '```',
      'Detected EX-N tickets with bilingual en/pt titles and assignees Sam, Riley, Jordan.',
    ].join('\n');

    const { yaml, summary } = extractYamlAndSummary(out);
    expect(yaml).toContain('collection: demo-tasks');
    expect(summary).toContain('Detected EX-N tickets');
  });

  it('reads a benri.yaml document when the agent omits the code fence', () => {
    const unfenced = [
      'I matched the ux-tasks collection.',
      'version: 1',
      'gomind:',
      '  collection: ux-tasks',
      'Detected ticket format UX-N.',
    ].join('\n');
    const parsed = extractYamlAndSummary(unfenced);
    expect(parsed.yaml).toBe('version: 1\ngomind:\n  collection: ux-tasks');

    const gomindOnly = extractYamlAndSummary('gomind:\n  collection: ux-tasks\n');
    expect(gomindOnly.yaml).toContain('collection: ux-tasks');
  });

  it('explains every field in the draft template, including nullable settings and lists', () => {
    const bundle = {
      collection: 'demo',
      schema: null,
      indexSubject: 'index:demo',
      indexFacts: [],
      sampleEntities: [],
    };
    const prompt = buildDraftPrompt(bundle, undefined, '');
    const template = YAML.parse(
      prompt.split('=== SCHEMA TO EDIT ===')[1].split('The first line')[0]
    );
    expect(template.gomind.collection).toBe('demo');
    expect(template.gomind.indexSubject).toBe(bundle.indexSubject);
    expect(template.gomind.entityType).toBeNull();
    expect(template.gomind.taskIdPattern).toBeNull();
    expect(template.gomind.fields.title.predicate).toBeNull();
    expect(template.gomind.fields.comments.bilingualLocales).toEqual([]);
    expect(template.gomind.statusLabels).toEqual({});
    expect(template.workspaceCreate.allowedStatuses).toEqual([]);
    expect(template.workspaceCreate.skill.arguments).toBe('{id}');
    expect(prompt).not.toMatch(/\b(todo|qa|backlog|in_progress|change_status|[a-z]+-tasks)\b/i);

    function fieldPaths(value: unknown, prefix = ''): string[] {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
      const entries = Object.entries(value);
      if (!entries.length) return [prefix];
      return entries.flatMap(([key, child]) =>
        fieldPaths(child, prefix ? `${prefix}.${key}` : key)
      );
    }
    const documented = Array.from(prompt.matchAll(/^- ([\w.]+) .+$/gm), (match) => match[1]);
    expect(documented.sort()).toEqual(fieldPaths(template).sort());
    expect(documented.sort()).toEqual(fieldPaths(YAML.parse(buildDefaultWorkflowYaml())).sort());
    expect(prompt).toContain('workspaceCreate.worktreeRoot');
    expect(prompt).toContain('workspaceCreate.statusAfterCreate must stay null');
    expect(prompt).toContain('workspaceCreate.skill.autoRun must stay false');
    expect(prompt).toContain('Never infer a skill from the collection name alone');
  });

  it('asks the drafter for a yaml fence without telling it to read the repo', () => {
    const prompt = buildDraftPrompt(
      {
        collection: 'ux-tasks',
        schema: null,
        indexSubject: 'index:ux-tasks',
        indexFacts: [],
        sampleEntities: [],
      },
      '/repos/ux-sites',
      '<<<FILE AGENTS.md>>>\n```yaml\nBranch: {id_lower}\n```\n<<<END>>>'
    );
    expect(prompt).toContain('Do not use tools. Do not read files.');
    expect(prompt).toContain('ux-tasks');
    expect(prompt).toContain('Branch: {id_lower}');
    expect(prompt).not.toContain('```');
    expect(prompt).toContain('The first line of your reply must be a yaml code fence');
  });

  it('explains an Antigravity quota failure in one sentence', () => {
    const raw =
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h17m57s.';
    expect(explainAgentFailure(raw)).toBe(
      'Antigravity is out of quota for this account. Resets in 1h17m57s.'
    );
    expect(explainAgentFailure('RESOURCE_EXHAUSTED (code 429)')).toBe(
      'Antigravity is out of quota for this account.'
    );
    expect(explainAgentFailure('the model returned prose')).toBeNull();
  });

  it('matches task assignees to the signed-in Gomind user cleanly', () => {
    const user = { name: 'Samuel Reed', email: 'samuel@example.com' };
    expect(matchesGomindUserAssignee('Sam', user)).toBe(true);
    expect(matchesGomindUserAssignee('Samuel', user)).toBe(true);
    expect(matchesGomindUserAssignee('samuel@example.com', user)).toBe(true);
    expect(matchesGomindUserAssignee('Riley', user)).toBe(false);
    expect(matchesGomindUserAssignee('Jordan', user)).toBe(false);
    expect(matchesGomindUserAssignee(null, user)).toBe(false);
    expect(matchesGomindUserAssignee('Sam', null)).toBe(false);
  });

  it('derives OAuth userinfo endpoints and scopes relay account cache keys per owner', () => {
    expect(
      deriveUserInfoEndpoint(
        'https://api.example.test/oauth/token',
        'https://api.example.test/oauth/userinfo'
      )
    ).toBe('https://api.example.test/oauth/userinfo');
    expect(deriveUserInfoEndpoint('https://api.example.test/oauth/token')).toBe(
      'https://api.example.test/oauth/userinfo'
    );

    const server = {
      connectionType: 'tailscale' as const,
      serverAddress: 'lab-box.tailnet.ts.net',
      sshUser: 'alex',
      sshPort: 22,
      useTailscaleSsh: false,
    };
    expect(getRelayAccountsCacheKey(server, 'user_1')).not.toBe(
      getRelayAccountsCacheKey(server, 'user_2')
    );
    expect(getRelayAccountsCacheKey(server, 'user_1')).toBe(
      getRelayAccountsCacheKey(server, 'user_1')
    );
  });
});

describe('chooseWorkflowYaml', () => {
  const repo = 'version: 1\ngomind:\n  collection: from-repo\n';
  const saved = 'version: 1\ngomind:\n  collection: from-benri\n';

  it('uses the repository file when both exist', () => {
    expect(chooseWorkflowYaml(saved, repo)).toEqual({ yaml: repo.trim(), source: 'repository' });
    expect(chooseWorkflowYaml(saved, 'version: 9\n')).toEqual({
      yaml: 'version: 9',
      source: 'repository',
    });
    expect(chooseWorkflowYaml('', repo)).toEqual({ yaml: repo.trim(), source: 'repository' });
    expect(chooseWorkflowYaml(undefined, repo)?.source).toBe('repository');
  });

  it('falls back to the saved Benri copy when the repository has no file', () => {
    expect(chooseWorkflowYaml(saved, '')).toEqual({ yaml: saved.trim(), source: 'project' });
    expect(chooseWorkflowYaml(saved, '   ')).toEqual({ yaml: saved.trim(), source: 'project' });
    expect(chooseWorkflowYaml(saved, null)).toEqual({ yaml: saved.trim(), source: 'project' });
  });

  it('returns null when neither copy has content', () => {
    expect(chooseWorkflowYaml('', '  ')).toBeNull();
    expect(chooseWorkflowYaml(null, null)).toBeNull();
  });
});
