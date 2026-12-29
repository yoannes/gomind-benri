import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor } from '../electron/services/monitor';
import * as ssh from '../electron/services/ssh';
import { TaskWorkspaceService } from '../electron/services/task-workspace';
import type { ProjectConfig, ProjectSnapshot } from '../src/shared/types';
import {
  buildDefaultWorkflowYaml,
  canCreateTaskWorkspace,
  expandPattern,
  matchTaskToWorkspace,
  parseWorkflowYaml,
  taskWorkspaceNames,
} from '../src/shared/workflow';

const minimal = 'version: 1\ngomind:\n  collection: demo\n';
const mapped = `${minimal}  statuses: { queued: [todo], active: [in_progress], review: [in_review], done: [done] }
`;
const project: ProjectConfig = {
  id: 'p',
  name: 'Demo',
  connectionType: 'ssh',
  serverAddress: 'example',
  repositoryPath: '/demo',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: 'v1',
  workflowYaml: mapped,
};
const request = { projectId: 'p', taskId: 'EX-110' };
const worktree = {
  id: 'git:/work/ex-110',
  repoId: null,
  name: 'EX-110',
  path: '/work/ex-110',
  branch: 'ex-110',
};
const success = (stdout: string): ssh.ExecResult => ({
  ok: true,
  exitCode: 0,
  stderr: '',
  stdout,
  durationMs: 1,
  error: null,
});

function parse(yaml: string) {
  const parsed = parseWorkflowYaml(yaml);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.config;
}

async function fixture(options: Partial<ProjectConfig> = {}, status = 'todo') {
  const selected = { ...project, ...options };
  const fact = { subject: 'task:EX-110', predicate: 'status', object: status, ref: 'ref1' };
  const callTool = mock(async (_id: string, tool: string, _args: Record<string, unknown>) => {
    return { parsed: { facts: tool === 'recall' ? [{ ...fact }] : [] } };
  });
  const auth = {
    getStatus: () => ({ connected: true }),
    ensureUserInfo: async () => null,
    callTool,
  };
  const tasks = new GomindTasksService(
    () => [selected],
    auth as unknown as GomindAuthService,
    () => {}
  );
  tasks.setAutoRefresh(false);
  const repoPath = selected.repositoryPath ?? '/demo';
  const state = {
    list: success(`${repoPath}\0worktree ${repoPath}\0HEAD abc123\0branch refs/heads/main\0\0`),
    create: success(worktree.path),
    refreshed: [worktree],
  };
  const remote = spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
    if (script.includes('git worktree list --porcelain -z')) return state.list;
    if (script.includes('git worktree add')) return state.create;
    if (script.includes('benri.yaml')) {
      return options.repositoryPath ? ssh.execLocal('/bin/sh', ['-c', script]) : success('');
    }
    throw new Error('Unexpected SSH command');
  });
  const snap = await tasks.syncProject(selected);
  if (!snap.config || snap.error) throw new Error(snap.error || 'No workflow');
  const names = taskWorkspaceNames(request.taskId, snap.config);
  state.refreshed = [{ ...worktree, ...names }];
  const pollProject = mock(async () => ({ workspaces: state.refreshed }) as ProjectSnapshot);
  const service = new TaskWorkspaceService(
    () => selected,
    tasks,
    {
      pollProject,
      applyCliAgent: mock(() => {}),
    },
    {
      listAccounts: async () => {
        throw new Error('No account selected');
      },
    }
  );
  const creates = () =>
    remote.mock.calls.filter(([, script]) => script.includes('git worktree add'));
  const writes = () => callTool.mock.calls.filter(([, tool]) => tool !== 'recall');
  return {
    service,
    selected,
    fact,
    state,
    pollProject,
    creates,
    writes,
    tasks,
    snap,
  };
}

afterEach(() => mock.restore());

describe('workspace creation workflow', () => {
  it('only derives workspace and stale statuses from the workflow mapping', () => {
    const defaults = {
      enabled: true,
      worktreeRoot: '../worktrees',
      allowedStatuses: [],
      baseBranch: null,
      statusAfterCreate: null,
      skill: {
        enabled: true,
        default: null,
        arguments: '{id_lower}',
        agent: 'claude',
        autoRun: false,
      },
    };
    for (const yaml of [minimal, buildDefaultWorkflowYaml()]) {
      const config = parse(yaml);
      expect(config.gomind.statuses).toEqual({ queued: [], active: [], review: [], done: [] });
      expect(config.workspaceCreate).toEqual(defaults);
      expect(config.attention.staleStackStatuses).toEqual([]);
      expect(config.attention.hideUnlinkedStatuses).toEqual([]);
    }
    expect(parse(mapped).workspaceCreate.allowedStatuses).toEqual(['todo', 'in_progress']);
    expect(parse(mapped).attention.staleStackStatuses).toEqual(['done']);
    const disabled = parse(`${mapped}workspaceCreate: { allowedStatuses: [] }
attention: { staleStackStatuses: [] }`);
    expect(disabled.workspaceCreate.allowedStatuses).toEqual([]);
    expect(disabled.attention.staleStackStatuses).toEqual([]);
  });

  it('rejects malformed settings and unrecognized status transitions', () => {
    for (const field of [
      'enabled: "false"',
      'allowedStatuses: todo',
      'allowedStatuses: [false]',
      'provider: auto-detect',
      'provider: null',
      'worktreeRoot: 42',
      'worktreeRoot: ""',
      'baseBranch: 42',
      'runSetup: never',
      'statusAfterCreate: made_up',
    ]) {
      expect(parseWorkflowYaml(`${minimal}workspaceCreate:\n  ${field}`).ok).toBe(false);
    }
  });

  it('validates opt-in defaults and expands task arguments without shell evaluation', () => {
    for (const value of [
      'false',
      '{default: ../bad}',
      '{agent: 3}',
      '{arguments: [foo]}',
      '{autoRun: yes}',
      '{autoRun: true}',
      '{enabled: false, default: start, autoRun: true}',
      '{enabled: null}',
    ]) {
      expect(parseWorkflowYaml(`${minimal}workspaceCreate:\n  skill: ${value}`).ok).toBe(false);
    }
    const { skill } = parse(
      `${minimal}workspaceCreate:\n  skill: {default: start, agent: codex, autoRun: true, arguments: "{id_lower} {id}"}`
    ).workspaceCreate;
    expect(skill).toMatchObject({ enabled: true, default: 'start', agent: 'codex', autoRun: true });
    expect(expandPattern(skill.arguments, 'DEMO-40')).toBe('demo-40 DEMO-40');
  });

  it('uses the same custom names for creation and matching', () => {
    const config = parse(
      `${minimal}workspaceLink:\n  branchPattern: feat/{id_lower}\n  namePattern: Ticket {id_upper}`
    );
    const names = taskWorkspaceNames('Ex-110', config);
    expect(names).toEqual({ branch: 'feat/ex-110', name: 'Ticket EX-110' });
    expect(
      matchTaskToWorkspace({ id: 'Ex-110' }, { ...names, path: '', issueRef: null }, config)
    ).toBe(true);
  });
});

describe('create a workspace from a task', () => {
  it('creates one independent checkout for simultaneous clicks without a Gomind write', async () => {
    const f = await fixture();
    const results = await Promise.all([f.service.create(request), f.service.create(request)]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(f.creates()).toHaveLength(1);
    const script = f.creates()[0][1];
    expect(script).toContain('git worktree add --no-track');
    expect(script).toContain("branch='ex-110'");
    expect(script).toContain('/worktrees/EX-110');
    expect(f.pollProject).toHaveBeenCalledWith(f.selected, true);
    expect(f.writes()).toHaveLength(0);
    expect(f.tasks.getSnapshot(f.selected).tasks[0].status).toBe('todo');
  });

  it('uses the repository YAML, including a custom branch, base and explicit transition', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-task-'));
    try {
      const yaml =
        minimal +
        [
          '  statuses: { queued: [backlog], active: [in_progress] }',
          'workspaceLink:',
          '  branchPattern: feat/{id_lower}',
          '  namePattern: Ticket {id}',
          'workspaceCreate:',
          '  allowedStatuses: [backlog]',
          '  baseBranch: origin/develop',
          '  statusAfterCreate: in_progress',
        ].join('\n');
      await fs.writeFile(path.join(root, 'benri.yaml'), yaml);
      const f = await fixture({ workflowYaml: undefined, repositoryPath: root }, 'backlog');
      expect(await f.service.create(request)).toEqual({ ok: true });
      const script = f.creates()[0][1];
      expect(script).toContain('Ticket EX-110');
      expect(script).toContain('feat/ex-110');
      expect(script).toContain('origin/develop^{commit}');
      expect(f.writes()[0][2]).toMatchObject({
        new_object: 'in_progress',
        if_object: 'backlog',
        collection: 'demo',
      });
      await fs.writeFile(
        path.join(root, 'benri.yaml'),
        `${mapped}workspaceCreate:\n  enabled: false`
      );
      expect((await f.service.create(request)).ok).toBe(false);
      expect(f.creates()).toHaveLength(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('applies a saved workflow that disables workspace creation', async () => {
    const f = await fixture({
      workflowYaml: `${mapped}workspaceCreate:\n  enabled: false`,
    });
    assert(f.snap.config);
    expect(canCreateTaskWorkspace(f.snap.tasks[0], f.snap.config)).toBe(false);
    expect((await f.service.create(request)).ok).toBe(false);
    expect(f.creates()).toHaveLength(0);
  });

  it('allows active tasks by default when allowedStatuses is omitted', async () => {
    const active = await fixture({}, 'in_progress');
    assert(active.snap.config);
    expect(canCreateTaskWorkspace(active.snap.tasks[0], active.snap.config)).toBe(true);
    expect((await active.service.create(request)).ok).toBe(true);
    expect(active.creates()).toHaveLength(1);

    const custom = parse(`${minimal}  statuses:\n    queued: [Ready]\n    active: [Doing]\n`);
    expect(custom.workspaceCreate.allowedStatuses).toEqual(['Ready', 'Doing']);
  });

  it('denies non-allowed open statuses by default and honors explicit allowedStatuses', async () => {
    const review = await fixture({}, 'in_review');
    assert(review.snap.config);
    expect(canCreateTaskWorkspace(review.snap.tasks[0], review.snap.config)).toBe(false);
    expect((await review.service.create(request)).ok).toBe(false);
    expect(review.creates()).toHaveLength(0);

    const explicit = await fixture(
      { workflowYaml: `${mapped}workspaceCreate:\n  allowedStatuses: [todo]` },
      'in_progress'
    );
    assert(explicit.snap.config);
    expect(canCreateTaskWorkspace(explicit.snap.tasks[0], explicit.snap.config)).toBe(false);
    expect((await explicit.service.create(request)).ok).toBe(false);
    expect(explicit.creates()).toHaveLength(0);
  });

  it('requires an eligible live task and the configured repository', async () => {
    const f = await fixture();
    for (const change of [{ repoId: '' }, { repoId: 'wrong' }, { taskId: 'EX-111' }]) {
      expect((await f.service.create({ ...request, ...change })).ok).toBe(false);
    }
    f.fact.object = 'done';
    expect((await f.service.create(request)).ok).toBe(false);
    expect(f.creates()).toHaveLength(0);
  });

  it('refuses a missing checkout and stale repository selectors', async () => {
    const f = await fixture({ repositoryPath: undefined });
    expect((await f.service.create({ ...request, repoId: 'missing' })).ok).toBe(false);
    expect((await f.service.create(request)).ok).toBe(false);
    expect(f.creates()).toHaveLength(0);
  });

  it('refuses incomplete worktree lists and refreshes when a workspace already exists', async () => {
    const f = await fixture();
    for (const list of [
      success(''),
      success('/demo\0worktree /demo\0'),
      success('/demo\0worktree /work/ex-110\0branch refs/heads/ex-110\0\0'),
    ]) {
      f.state.list = list;
      expect((await f.service.create(request)).ok).toBe(false);
    }
    expect(f.pollProject).toHaveBeenCalledTimes(1);
    expect(f.creates()).toHaveLength(0);
    expect(f.writes()).toHaveLength(0);
  });

  it('surfaces a CLI failure, allows retry and never changes status on a lost reply', async () => {
    const f = await fixture({
      workflowYaml: `${mapped}workspaceCreate:\n  statusAfterCreate: in_progress`,
    });
    f.state.refreshed = [];
    f.state.create = {
      ...success(''),
      ok: false,
      error: 'Invalid base',
    };
    expect(await f.service.create(request)).toEqual({ ok: false, error: 'Invalid base' });
    expect(f.creates()).toHaveLength(1);
    f.state.create = { ...success(''), ok: false, stdout: '', error: 'Timed out' };
    f.state.refreshed = [worktree];
    expect(await f.service.create(request)).toMatchObject({
      ok: true,
      warning: expect.any(String),
    });
    expect(f.creates()).toHaveLength(2);
    expect(f.writes()).toHaveLength(0);
  });

  it('preserves a concurrent task edit after a successful create', async () => {
    const f = await fixture({
      workflowYaml: `${mapped}workspaceCreate:\n  statusAfterCreate: in_progress`,
    });
    f.pollProject.mockImplementationOnce(async () => {
      f.fact.object = 'done';
      return { workspaces: [worktree] } as ProjectSnapshot;
    });
    expect(await f.service.create(request)).toMatchObject({
      ok: true,
      warning: expect.stringContaining('changed'),
    });
    expect(f.creates()).toHaveLength(1);
    expect(f.writes()).toHaveLength(0);
  });

  it('does not update the task when the refreshed workspace differs from the receipt', async () => {
    const f = await fixture({
      workflowYaml: `${mapped}workspaceCreate:\n  statusAfterCreate: in_progress`,
    });
    f.state.create = success('/work/other');
    expect(await f.service.create(request)).toMatchObject({
      ok: true,
      warning: expect.stringContaining('verify'),
    });
    expect(f.writes()).toHaveLength(0);
  });

  it('waits for an older poll then refreshes, even with automatic polling paused', async () => {
    const selected = project;
    const monitor = new FactoryMonitor(
      () => [selected],
      () => {}
    );
    monitor.setAutoRefresh(false);
    let lists = 0;
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
      if (!script.includes('git worktree list')) return success('___BENRI_RUNTIME___\nnone\n');
      return success(
        ++lists === 1
          ? '/demo\0worktree /tmp\0prunable\0\0'
          : '/demo\0worktree /work/ex-110\0branch refs/heads/ex-110\0\0'
      );
    });
    const before = monitor.pollProject(selected);
    const after = monitor.pollProject(selected, true);
    expect((await before).workspaces).toHaveLength(0);
    expect((await after).workspaces.map((ws) => ws.id)).toEqual([worktree.id]);
    expect(lists).toBe(2);
  });
});
