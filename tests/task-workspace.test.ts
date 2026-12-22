import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor } from '../electron/services/monitor';
import { createOrcaWorkspaceAgent, createOrcaWorktree } from '../electron/services/orca';
import * as ssh from '../electron/services/ssh';
import { TaskWorkspaceService } from '../electron/services/task-workspace';
import { skillPrompt } from '../src/shared/skills';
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
const project: ProjectConfig = {
  id: 'p',
  name: 'Demo',
  connectionType: 'ssh',
  serverAddress: 'example',
  orcaMode: 'local-environment',
  orcaEnvironment: 'Paired host',
  orcaRepoId: 'r',
  orcaBinaryPath: '/mock/Orca CLI',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: 'v1',
  workflowYaml: minimal,
};
const request = { projectId: 'p', taskId: 'EX-110', repoId: 'r' };
const worktree = {
  id: 'r::/work/ex-110',
  repoId: 'r',
  name: 'EX-110',
  path: '/work/ex-110',
  branch: 'ex-110',
};
const success = (result: unknown): ssh.ExecResult => ({
  ok: true,
  exitCode: 0,
  stderr: '',
  stdout: JSON.stringify({ ok: true, result }),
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
  const snap = await tasks.syncProject(selected);
  if (!snap.config || snap.error) throw new Error(snap.error || 'No workflow');
  const names = taskWorkspaceNames(request.taskId, snap.config);
  const state = {
    list: success({ worktrees: [] }),
    create: success({ worktree: { ...worktree, ...names } }),
    refreshed: [{ ...worktree, ...names }],
  };
  const repoPath = selected.orcaRepoPath || '/demo';
  const remote = spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
    if (!script.includes('git worktree list --porcelain -z'))
      throw new Error('Unexpected SSH command');
    return {
      ...success({}),
      stdout: `${repoPath}\0orca\0worktree ${repoPath}\0HEAD abc123\0branch refs/heads/main\0\0`,
    };
  });
  const local = spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
    if (args[0] === 'repo')
      return success({
        repos: [
          { id: 'r', kind: 'git', path: repoPath },
          { id: 'folder', kind: 'folder' },
        ],
      });
    if (args[1] === 'list') return state.list;
    if (args[1] === 'create') return state.create;
    throw new Error('Unexpected CLI call');
  });
  const pollProject = mock(async () => ({ workspaces: state.refreshed }) as ProjectSnapshot);
  const service = new TaskWorkspaceService(
    () => selected,
    tasks,
    {
      pollProject,
      applyCliAgent: mock(() => {}),
      observeOrcaRepo: mock(() => {}),
    },
    {
      allowsOrcaAgent: () => true,
      listAccounts: async () => {
        throw new Error('No account selected');
      },
    }
  );
  const creates = () => local.mock.calls.filter(([, args]) => args[1] === 'create');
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
    local,
    remote,
  };
}

afterEach(() => mock.restore());

describe('workspace creation workflow', () => {
  it('keeps older workflows compatible and exposes the defaults in new workflows', () => {
    const defaults = {
      enabled: true,
      provider: 'auto' as const,
      worktreeRoot: '../worktrees',
      allowedStatuses: ['todo', 'in_progress'],
      runSetup: true,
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
    expect(parse(minimal).workspaceCreate).toEqual(defaults);
    expect(parse(buildDefaultWorkflowYaml()).workspaceCreate).toEqual(defaults);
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

describe('Orca skill sessions', () => {
  const skill = { name: 'start-task', agent: 'claude', arguments: "ex-110 '$(pwd)'" };
  const receipt = success({
    outcome: { kind: 'structured', handle: 'orca_session_id:123' },
    prompt: { outcome: 'journaled' },
  });
  const yaml = `${minimal}workspaceCreate:\n  skill: {default: start-task, autoRun: true}`;

  async function withAgent() {
    const f = await fixture({ workflowYaml: yaml });
    const local = f.local.getMockImplementation();
    assert(local);
    const remote = f.remote.getMockImplementation();
    assert(remote);
    let launchResult = receipt;
    f.local.mockImplementation(async (bin, args, timeout) => {
      if (args[0] !== 'agent') return local(bin, args, timeout);
      if (args[1] === 'installed') return success({ agents: [{ id: 'claude' }, { id: 'omp' }] });
      if (args[1] === 'launch') return launchResult;
      throw new Error('unexpected agent command');
    });
    f.remote.mockImplementation(async (input, script, timeout) => {
      if (script.includes('<<<SKILL'))
        return { ...success({}), stdout: '<<<SKILL start-task>>>\ndescription: Demo\n<<<END>>>\n' };
      if (script.includes('common_dir()')) return success({});
      return remote(input, script, timeout);
    });
    const launches = () => f.local.mock.calls.filter(([, args]) => args[1] === 'launch');
    return {
      ...f,
      launches,
      setLaunch: (value: ssh.ExecResult) => {
        launchResult = value;
      },
    };
  }

  it('lists skills on the correct host and launches the previewed prompt once on the confirmed new worktree', async () => {
    const f = await withAgent();
    expect(await f.service.listSkills('p', 'r')).toMatchObject({
      ok: true,
      provider: 'orca',
      root: '/demo',
      agents: ['claude', 'omp'],
      skills: [{ name: 'start-task' }],
    });
    const results = await Promise.all([
      f.service.create({ ...request, skill }),
      f.service.create({ ...request, skill }),
    ]);
    expect(results[0]).toEqual({
      ok: true,
      workspaceId: worktree.id,
      skill: {
        ok: true,
        session: expect.objectContaining({ sessionId: '123', worktreeId: worktree.id }),
      },
    });
    expect(f.creates()).toHaveLength(1);
    expect(f.launches()).toHaveLength(1);
    expect(f.launches()[0][1]).toEqual([
      'agent',
      'launch',
      '--agent',
      'claude',
      '--worktree',
      `id:${worktree.id}`,
      '--prompt',
      skillPrompt(skill),
      '--environment',
      'Paired host',
      '--json',
    ]);
    expect(f.writes()).toHaveLength(0);
  });

  it('supports explicit create only with autoRun configured and starts on the existing card separately', async () => {
    const f = await withAgent();
    expect(await f.service.create(request)).toEqual({ ok: true });
    expect(f.launches()).toHaveLength(0);
    f.state.list = success({ worktrees: [worktree] });
    const run = () => f.service.runSkill({ ...request, workspaceId: worktree.id, skill });
    const [first, second] = await Promise.all([run(), run()]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(f.launches()).toHaveLength(1);
    expect(f.creates()).toHaveLength(1);
    expect(f.writes()).toHaveLength(0);
  });

  it('never launches on an unverified checkout, stale task or disabled workflow', async () => {
    const f = await withAgent();
    f.state.refreshed = [];
    expect(await f.service.create({ ...request, skill })).toMatchObject({
      ok: true,
      warning: expect.any(String),
    });
    f.state.refreshed = [worktree];
    f.pollProject.mockImplementationOnce(async () => {
      f.fact.object = 'done';
      return { workspaces: [worktree] } as ProjectSnapshot;
    });
    expect(await f.service.create({ ...request, skill })).toMatchObject({
      ok: true,
      skill: { ok: false },
    });
    expect(f.launches()).toHaveLength(0);
    f.selected.workflowYaml = `${minimal}workspaceCreate:\n  skill: {enabled: false}`;
    await f.tasks.syncProject(f.selected);
    expect((await f.service.runSkill({ ...request, workspaceId: worktree.id, skill })).ok).toBe(
      false
    );
    expect(f.launches()).toHaveLength(0);
  });

  it('does not report success or repeat the launch when prompt delivery is unconfirmed', async () => {
    const f = await withAgent();
    f.setLaunch(success({ outcome: { kind: 'structured', sessionId: '123' } }));
    expect(await f.service.create({ ...request, skill })).toMatchObject({
      ok: true,
      workspaceId: worktree.id,
      skill: { ok: false, unconfirmed: true },
    });
    expect(f.launches()).toHaveLength(1);
  });

  it('quotes the prompt as one argument over SSH and recognizes terminal delivery', async () => {
    const remote = spyOn(ssh, 'execRemote').mockResolvedValue(
      success({
        outcome: { kind: 'terminal', handle: 'a' },
        prompt: { outcome: 'handed-to-terminal' },
      })
    );
    const host = { ...project, orcaMode: 'remote-ssh' as const, orcaBinaryPath: 'mock_orca' };
    const created = await createOrcaWorkspaceAgent(
      host,
      { ...worktree, kind: 'worktree' },
      skill.agent,
      skillPrompt(skill)
    );
    expect(created).toEqual({
      ok: true,
      surface: 'terminal',
      terminal: expect.objectContaining({ handle: 'a', worktreeId: worktree.id }),
    });
    const script = `mock_orca() { printf "%s\\0" "$@"; }\n${remote.mock.calls[0][1]}`;
    const result = await ssh.execLocal('/bin/sh', ['-c', script]);
    expect(result.stdout.split('\0')).toEqual([
      'agent',
      'launch',
      '--agent',
      'claude',
      '--worktree',
      `id:${worktree.id}`,
      '--prompt',
      skillPrompt(skill),
      '--json',
      '',
    ]);
  });
});

describe('create a workspace from a task', () => {
  it('creates one independent checkout for simultaneous clicks without a Gomind write', async () => {
    const f = await fixture();
    const results = await Promise.all([f.service.create(request), f.service.create(request)]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(f.creates()).toHaveLength(1);
    const [bin, args] = f.creates()[0];
    expect(bin).toBe('/mock/Orca CLI');
    expect(args).toEqual([
      'worktree',
      'create',
      '--repo',
      'id:r',
      '--name',
      'EX-110',
      '--branch',
      'ex-110',
      '--no-parent',
      '--setup',
      'run',
      '--environment',
      'Paired host',
      '--json',
    ]);
    expect(f.pollProject).toHaveBeenCalledWith(f.selected, true);
    expect(f.writes()).toHaveLength(0);
    expect(f.tasks.getSnapshot(f.selected).tasks[0].status).toBe('todo');
  });

  it('uses the repository YAML, including a custom branch, base, setup and explicit transition', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-task-'));
    try {
      const yaml =
        minimal +
        [
          'workspaceLink:',
          '  branchPattern: feat/{id_lower}',
          '  namePattern: Ticket {id}',
          'workspaceCreate:',
          '  allowedStatuses: [backlog]',
          '  baseBranch: origin/develop',
          '  runSetup: false',
          '  statusAfterCreate: in_progress',
        ].join('\n');
      await fs.writeFile(path.join(root, 'benri.yaml'), yaml);
      const f = await fixture({ workflowYaml: undefined, orcaRepoPath: root }, 'backlog');
      expect(await f.service.create(request)).toEqual({ ok: true });
      expect(f.creates()[0][1]).toEqual([
        'worktree',
        'create',
        '--repo',
        'id:r',
        '--name',
        'Ticket EX-110',
        '--branch',
        'feat/ex-110',
        '--no-parent',
        '--setup',
        'skip',
        '--base-branch',
        'origin/develop',
        '--environment',
        'Paired host',
        '--json',
      ]);
      expect(f.writes()[0][2]).toMatchObject({
        new_object: 'in_progress',
        if_object: 'backlog',
        collection: 'demo',
      });
      await fs.writeFile(
        path.join(root, 'benri.yaml'),
        `${minimal}workspaceCreate:\n  enabled: false`
      );
      expect((await f.service.create(request)).ok).toBe(false);
      expect(f.creates()).toHaveLength(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('applies a saved workflow that disables workspace creation', async () => {
    const f = await fixture({
      workflowYaml: `${minimal}workspaceCreate:\n  enabled: false`,
      orcaRepoPath: '/unused',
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
      { workflowYaml: `${minimal}workspaceCreate:\n  allowedStatuses: [todo]` },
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

  it('checks a repository chosen from an unscoped project and excludes folders', async () => {
    const f = await fixture({ orcaRepoId: undefined });
    expect((await f.service.create({ ...request, repoId: 'folder' })).ok).toBe(false);
    expect((await f.service.create({ ...request, repoId: 'missing' })).ok).toBe(false);
    expect((await f.service.create(request)).ok).toBe(true);
    expect(f.creates()).toHaveLength(1);
  });

  it('refuses incomplete worktree lists and refreshes when a workspace already exists', async () => {
    const f = await fixture();
    for (const list of [
      success({}),
      success({ truncated: true, worktrees: [] }),
      success({ worktrees: [worktree] }),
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
      workflowYaml: `${minimal}workspaceCreate:\n  statusAfterCreate: in_progress`,
    });
    f.state.refreshed = [];
    f.state.create = {
      ...success({}),
      ok: false,
      stdout: '{"ok":false,"error":{"message":"Invalid base"}}',
    };
    expect(await f.service.create(request)).toEqual({ ok: false, error: 'Invalid base' });
    expect(f.creates()).toHaveLength(1);
    f.state.create = { ...success({}), ok: false, stdout: '', error: 'Timed out' };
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
      workflowYaml: `${minimal}workspaceCreate:\n  statusAfterCreate: in_progress`,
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
      workflowYaml: `${minimal}workspaceCreate:\n  statusAfterCreate: in_progress`,
    });
    f.state.create = success({ worktreeId: 'r::/work/other' });
    expect(await f.service.create(request)).toMatchObject({
      ok: true,
      warning: expect.stringContaining('verify'),
    });
    expect(f.writes()).toHaveLength(0);
  });

  it('waits for an older poll then refreshes, even with automatic polling paused', async () => {
    const selected = { ...project, orcaRepoPath: '/demo' };
    const monitor = new FactoryMonitor(
      () => [selected],
      () => {}
    );
    monitor.setAutoRefresh(false);
    spyOn(ssh, 'execRemote').mockResolvedValue(success({}));
    let lists = 0;
    spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args[0] !== 'worktree' || args[1] !== 'list') return success({});
      return success({ worktrees: ++lists === 1 ? [] : [worktree] });
    });
    const before = monitor.pollProject(selected);
    const after = monitor.pollProject(selected, true);
    expect((await before).workspaces).toHaveLength(0);
    expect((await after).workspaces.map((ws) => ws.id)).toEqual([worktree.id]);
    expect(lists).toBe(2);
  });

  it('quotes SSH arguments and sends no agent, activation, or direct Git command', async () => {
    const remote = spyOn(ssh, 'execRemote').mockResolvedValue(success({ worktree }));
    const config = parse(minimal);
    config.workspaceLink.namePattern = "Team's {id} $(pwd)";
    await createOrcaWorktree(
      { ...project, orcaMode: 'remote-ssh', orcaBinaryPath: 'mock_orca' },
      'r',
      'EX-110',
      config
    );
    const script = `mock_orca() { printf "%s\\0" "$@"; }\n${remote.mock.calls[0][1]}`;
    const result = await ssh.execLocal('/bin/sh', ['-c', script]);
    expect(result.stdout.split('\0')).toEqual([
      'worktree',
      'create',
      '--repo',
      'id:r',
      '--name',
      "Team's EX-110 $(pwd)",
      '--branch',
      'ex-110',
      '--no-parent',
      '--setup',
      'run',
      '--json',
      '',
    ]);
  });
});
