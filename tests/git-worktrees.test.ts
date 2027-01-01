import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createGitWorktree,
  inspectGitRepository,
  parseGitWorktrees,
} from '../electron/services/git-worktrees';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor, testProjectConnection } from '../electron/services/monitor';
import * as ssh from '../electron/services/ssh';
import { ProjectStore } from '../electron/services/store';
import { TaskChatService } from '../electron/services/task-chat';
import { TaskChatStore } from '../electron/services/task-chat-store';
import { TaskWorkspaceService } from '../electron/services/task-workspace';
import { readRepoDraftNotes } from '../electron/services/workflow-draft';
import { isWorkspaceCommitPage, parseWorkspaceGit } from '../electron/services/workspace-git';
import { WorkspaceOperations } from '../electron/services/workspace-operations';
import { skillPrompt } from '../src/shared/skills';
import { taskChatScope } from '../src/shared/task-chat';
import type {
  ProjectConfig,
  RelayAccountsListResult,
  WorkspaceCommitPage,
} from '../src/shared/types';
import {
  classifyWorkspaceAttention,
  getOpenTasksWithoutWorkspace,
  parseWorkflowYaml,
} from '../src/shared/workflow';
import { workspaceFileTarget } from '../src/shared/workspace-files';

const yaml = `version: 1
gomind:
  collection: demo
  statuses: { queued: [todo], active: [in_progress] }
`;
const request = { projectId: 'p', taskId: 'EX-110' };
const directories: string[] = [];
const reply = (stdout: string): ssh.ExecResult => ({
  ok: true,
  exitCode: 0,
  stdout,
  stderr: '',
  durationMs: 1,
  error: null,
});

function git(root: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    { encoding: 'utf8' }
  ).trim();
}

async function checkout(parent: string, name: string) {
  const root = path.join(parent, name);
  await fs.mkdir(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'initial');
  return root;
}

function monitorFor(project: ProjectConfig) {
  const monitor = new FactoryMonitor(
    () => [project],
    () => {}
  );
  monitor.setAutoRefresh(false);
  return monitor;
}

async function fixture(saved?: string) {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'benri-git-')));
  directories.push(parent);
  const root = await checkout(parent, "Test's project");
  const store = new ProjectStore(parent);
  const project = store.add(
    {
      name: 'Demo',
      connectionType: 'ssh',
      serverAddress: 'test-host',
      repositoryPath: root,
      // Switching to a direct path must discard any old Orca project selection.
      orcaMode: 'local-environment',
      orcaEnvironment: 'old',
      orcaRepoId: 'old',
      orcaRepoPath: '/old',
      pollIntervalSec: 5,
      workflowYaml: saved,
    },
    'p'
  );
  if (!saved) await fs.writeFile(path.join(root, 'benri.yaml'), yaml);

  // Execute Benri's actual remote shell scripts in the disposable checkout. No SSH or Orca process.
  const transport = spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
    if (script.includes('___BENRI_HOST___')) return reply('___BENRI_RUNTIME___\nnone\n');
    if (script.includes('ORCA_BIN'))
      return { ...reply(''), ok: false, error: 'Orca CLI not found' };
    return ssh.execLocal('/bin/sh', ['-c', script]);
  });
  const fact = { subject: 'task:EX-110', predicate: 'status', object: 'todo', ref: 'ref1' };
  const callTool = mock(async (_id: string, tool: string, _args: Record<string, unknown>) => ({
    parsed: { facts: tool === 'recall' ? [{ ...fact }] : [] },
  }));
  const auth = {
    getStatus: () => ({ connected: true }),
    ensureUserInfo: async () => null,
    callTool,
  };
  const tasks = new GomindTasksService(
    () => [project],
    auth as unknown as GomindAuthService,
    () => {}
  );
  tasks.setAutoRefresh(false);
  const monitor = monitorFor(project);
  const service = new TaskWorkspaceService(() => project, tasks, monitor);
  const writes = () => callTool.mock.calls.filter(([, tool]) => tool !== 'recall');
  return { parent, root, project, tasks, monitor, service, writes, transport, fact, callTool };
}

afterEach(async () => {
  mock.restore();
  await Promise.all(
    directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function skillFixture() {
  const f = await fixture(
    `${yaml}workspaceCreate:\n  skill:\n    default: start-task\n    agent: claude`
  );
  const src = path.join(f.root, '.agents/skills/start-task');
  await fs.mkdir(src, { recursive: true });
  await fs.writeFile(
    path.join(src, 'SKILL.md'),
    '---\nname: start-task\ndescription: Start work\n---\n# Start'
  );
  await fs.writeFile(path.join(src, 'guide.txt'), 'More instructions');
  const bin = path.join(f.parent, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, 'claude'),
    `#!/bin/sh
printf '%s\\n' "$PWD" "$4" > invocation.txt
printf 'done from %s' "$PWD"
`,
    { mode: 0o755 }
  );
  const prefix = `export PATH=${ssh.shellQuote(bin)}:/usr/bin:/bin\n`;
  const remote = f.transport.getMockImplementation();
  assert(remote);
  f.transport.mockImplementation(async (host, script, timeout) =>
    remote(host, prefix + script, timeout)
  );
  const sessions = spyOn(ssh, 'buildPersistentSshInvocation').mockImplementation(
    async (_, script) => ({
      bin: '/bin/sh',
      // Simulate a macOS remote host so the Darwin-only SSH fallback test runs on Linux CI too.
      args: ['-c', prefix + script.replace('/usr/bin/uname -s', 'printf Darwin')],
    })
  );
  await f.tasks.syncProject(f.project);
  const target = path.join(f.parent, 'worktrees/EX-110');
  const skill = {
    name: 'start-task',
    agent: 'claude',
    arguments: "ex-110 'quote' $(touch INJECTED); echo test",
  };
  const existing = { ...request, workspaceId: `git:${target}`, skill };
  const getAgent = () =>
    f.monitor.getAllSnapshots().p?.workspaces.find((ws) => ws.path === target)?.agents[0];
  const waitForExit = async () => {
    for (let i = 0; i < 150 && getAgent()?.state === 'working'; i++) await delay(10);
    expect(getAgent()?.state).toBe('done');
  };
  return { ...f, sessions, target, skill, existing, getAgent, waitForExit };
}

describe('Git skill sessions', () => {
  it('gives the workflow drafter only skill folders containing SKILL.md on the project host', async () => {
    const { project, root } = await fixture();
    const skills = path.join(root, '.agents', 'skills');
    await fs.mkdir(path.join(skills, 'start-task'), { recursive: true });
    await fs.mkdir(path.join(skills, 'empty'));
    await fs.writeFile(
      path.join(skills, 'start-task', 'SKILL.md'),
      'Skill contents stay in the repo.'
    );
    expect(await readRepoDraftNotes(project)).toBe('<<<SKILLS>>>\nstart-task\n<<<END>>>');
  });

  it('uses only the signed-in project account belonging to the current relay owner', async () => {
    const f = await skillFixture();
    const configDir = path.join(f.parent, "Test's profile");
    await fs.mkdir(configDir);
    await fs.writeFile(
      path.join(f.parent, 'bin', 'claude'),
      '#!/bin/sh\nprintf "%s" "$CLAUDE_CONFIG_DIR"\n'
    );
    f.project.claudeAccountId = 'private';
    const account = {
      id: 'private',
      provider: 'claude',
      ownerUserId: 'another',
      loggedIn: true,
      configDir,
    };
    const listAccounts = mock(
      async () =>
        ({
          ok: true,
          accounts: [account],
          ownerUserId: 'me',
          error: null,
        }) as RelayAccountsListResult
    );
    const service = new TaskWorkspaceService(() => f.project, f.tasks, f.monitor, { listAccounts });
    const skill = { ...f.skill, accountId: 'private' };
    expect(await service.create({ ...request, skill })).toMatchObject({
      ok: true,
      skill: { ok: false },
    });
    expect(f.sessions).not.toHaveBeenCalled();
    account.ownerUserId = 'me';
    expect(await service.runSkill({ ...f.existing, skill })).toEqual({ ok: true });
    expect(listAccounts).toHaveBeenCalledWith('p', true);
    await f.waitForExit();
    expect(f.getAgent()?.lastReply).toBe(configDir);

    // A second signed-in account for the same owner and provider is also accepted,
    // while another provider's account is rejected.
    const secondDir = path.join(f.parent, 'Second profile');
    await fs.mkdir(secondDir);
    const secondAccount = {
      id: 'secondary',
      provider: 'claude',
      ownerUserId: 'me',
      loggedIn: true,
      configDir: secondDir,
    };
    const otherProvider = {
      id: 'codex-1',
      provider: 'codex',
      ownerUserId: 'me',
      loggedIn: true,
      configDir: secondDir,
    };
    listAccounts.mockImplementation(
      async () =>
        ({
          ok: true,
          accounts: [account, secondAccount, otherProvider],
          ownerUserId: 'me',
          error: null,
        }) as RelayAccountsListResult
    );
    expect(
      await service.runSkill({ ...f.existing, skill: { ...f.skill, accountId: 'codex-1' } })
    ).toMatchObject({ ok: false });
    expect(
      await service.runSkill({ ...f.existing, skill: { ...f.skill, accountId: 'secondary' } })
    ).toEqual({ ok: true });
    await f.waitForExit();
    expect(f.getAgent()?.lastReply).toBe(secondDir);
  });

  it('discovers skills, copies a missing skill and launches exactly once in the verified checkout', async () => {
    const f = await skillFixture();
    expect(await f.service.listSkills('p')).toMatchObject({
      ok: true,
      agents: ['claude'],
      skills: [{ name: 'start-task', summary: 'Start work' }],
    });
    const submit = () => f.service.create({ ...request, skill: f.skill });
    const result = { ok: true, workspaceId: f.existing.workspaceId, skill: { ok: true } } as const;
    expect(await Promise.all([submit(), submit()])).toEqual([result, result]);
    await f.waitForExit();
    expect(f.sessions).toHaveBeenCalledTimes(1);
    expect(f.writes()).toHaveLength(0);
    expect(await fs.readFile(path.join(f.target, 'invocation.txt'), 'utf8')).toBe(
      `${f.target}\n${skillPrompt(f.skill)}\n`
    );
    expect(await fs.readdir(f.target)).not.toContain('INJECTED');
    expect(
      await fs.readFile(path.join(f.target, '.agents/skills/start-task/guide.txt'), 'utf8')
    ).toBe('More instructions');
    expect(git(f.target, 'status', '--porcelain')).toBe('?? invocation.txt');
    await f.monitor.pollProject(f.project, true);
    expect(f.getAgent()).toMatchObject({
      kind: 'cli',
      state: 'done',
      lastReply: `done from ${f.target}`,
    });
    expect(f.transport.mock.calls.some(([, script]) => script.includes('ORCA_BIN'))).toBe(false);
  });

  it('retains a confirmed workspace after launch failure and runs the skill there on retry', async () => {
    const f = await skillFixture();
    const result = await f.service.create({ ...request, skill: { ...f.skill, name: 'missing' } });
    expect(result).toMatchObject({
      ok: true,
      workspaceId: f.existing.workspaceId,
      skill: { ok: false, error: expect.stringContaining('missing') },
    });
    expect(f.sessions).not.toHaveBeenCalled();
    const existing = path.join(f.target, '.agents/skills/start-task');
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, 'SKILL.md'), 'existing version');
    expect(await f.service.runSkill(f.existing)).toEqual({ ok: true });
    await f.waitForExit();
    expect(await fs.readFile(path.join(existing, 'SKILL.md'), 'utf8')).toBe('existing version');
    expect(git(f.target, 'status', '--porcelain')).toContain('?? .agents/');
    expect(
      f.transport.mock.calls.filter(([, script]) => script.includes('git worktree add'))
    ).toHaveLength(1);
  });

  it('refuses mismatched workspaces, unconfigured credentials, missing agents and unsafe copy targets', async () => {
    const f = await skillFixture();
    expect(await f.service.create(request)).toEqual({ ok: true });
    expect((await f.service.runSkill({ ...f.existing, workspaceId: `git:${f.root}` })).ok).toBe(
      false
    );
    for (const field of [
      { accountId: 'other' },
      { name: '../bad' },
      { agent: 'cat' },
      { arguments: 'bad\ntext' },
    ]) {
      expect(
        (await f.service.runSkill({ ...f.existing, skill: { ...f.skill, ...field } })).ok
      ).toBe(false);
    }
    await fs.symlink(f.parent, path.join(f.target, '.agents'));
    expect(await f.service.runSkill(f.existing)).toMatchObject({
      ok: false,
      error: expect.stringContaining('safely copy'),
    });
    expect(f.sessions).not.toHaveBeenCalled();
    await fs.unlink(path.join(f.target, '.agents'));
    expect(
      await f.service.runSkill({ ...f.existing, skill: { ...f.skill, agent: 'codex' } })
    ).toMatchObject({ ok: false, error: expect.stringContaining('Install codex') });
    f.sessions.mockImplementationOnce(async (_, script) => ({
      bin: '/bin/sh',
      args: ['-c', script.replace('/usr/bin/uname -s', 'printf Linux')],
    }));
    expect(await f.service.runSkill(f.existing)).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'Linux agents require the connected Benri relay and Bubblewrap'
      ),
    });
    expect(f.getAgent()).toBeUndefined();
    expect(f.writes()).toHaveLength(0);
  });
});

describe('task chat boundaries', () => {
  const cipher = {
    encrypt: async (plain: string) => Buffer.from(plain).toString('base64'),
    decrypt: async (data: string) => Buffer.from(data, 'base64').toString(),
  };

  it('rejects substituted, corrupt or unsupported history and never falls back to plaintext', async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-history-'));
    directories.push(parent);
    const directory = path.join(parent, 'task-chats');
    const store = new TaskChatStore(parent, cipher);
    const archive = await store.load('first');
    const other = await store.load('second');
    const turn = {
      id: crypto.randomUUID(),
      question: 'Private question',
      provider: 'codex' as const,
      reply: 'Test reply',
    };
    const chat = { id: crypto.randomUUID(), updatedAtMs: Date.now(), turns: [turn] };
    const current = () => true;
    const memory = new TaskChatStore(parent, { ...cipher, encrypt: async () => null });
    expect((await memory.save(archive, [chat], current))?.sessionOnly).toBe(true);
    expect((await memory.load('first')).conversations).toEqual([chat]);
    expect((await memory.load('second')).conversations).toEqual([]);
    expect(await fs.readdir(directory)).toEqual([]);
    const saved = await store.save(archive, [chat], current);
    assert(saved && !saved.sessionOnly);
    const file = path.join(directory, `${archive.key}.enc`);
    const original = await fs.readFile(file, 'utf8');
    expect((await fs.stat(file)).mode & 0o077).toBe(0);
    expect(original).not.toContain(turn.question);
    expect(await store.save(saved, [], () => false)).toBeNull();
    const copy = path.join(directory, `${other.key}.enc`);
    await fs.symlink(file, copy);
    await expect(store.load('second')).rejects.toThrow('corrupt');
    await fs.unlink(copy);
    await fs.copyFile(file, copy);
    await expect(store.load('second')).rejects.toThrow('corrupt');
    await fs.writeFile(copy, await cipher.encrypt('{"version":2}'));
    await expect(store.load('second')).rejects.toThrow('unsupported');
    const bad = { ...chat, turns: [{ ...turn, provider: 'unknown' }] };
    const content = await cipher.encrypt(
      JSON.stringify({ version: 1, key: other.key, conversations: [bad] })
    );
    await fs.writeFile(copy, content);
    await expect(store.load('second')).rejects.toThrow('corrupt');
    expect(await fs.readFile(copy, 'utf8')).toBe(content);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  async function chatFixture(linked: boolean) {
    const { parent, root, project, tasks, monitor, service, writes } = await fixture(yaml);
    project.claudeAccountId = 'private';
    project.codexAccountId = 'second';
    if (linked) git(root, 'switch', '-c', 'ex-110');
    const {
      tasks: [task],
      collection,
    } = await tasks.syncProject(project);
    const [ws] = (await monitor.pollProject(project)).workspaces;
    assert(task && ws && collection);
    const user = { id: 'one', name: 'Demo', email: '', orgId: null, orgName: null };
    const status = {
      connected: true,
      user,
      sessionOnly: true,
      mcpUrl: 'https://example.invalid/mcp',
      collection,
      clientId: null,
      expiresAt: null,
      hasRefreshToken: false,
      scopes: [],
      serverName: null,
      serverVersion: null,
      tools: [],
      toolCount: null,
      lastVerifiedAt: null,
      error: null,
    };
    const account = {
      id: 'private',
      provider: 'claude',
      ownerUserId: 'two',
      loggedIn: true,
      configDir: root,
    };
    const second = { ...account, id: 'second', provider: 'codex' };
    const sent: string[] = [];
    const sentMcp: Array<{ url: string; token: string } | null | undefined> = [];
    const state = { synced: 0, changeOwner: false, connected: true };
    const createChat = () =>
      new TaskChatService({
        history: new TaskChatStore(parent, cipher),
        getProject: () => project,
        workspaces: service,
        monitor,
        tasks: {
          getSnapshot: (p) => tasks.getSnapshot(p),
          getTaskComments: (p, id, mode) => tasks.getTaskComments(p, id, mode),
          syncProject: async () => {
            state.synced += 1;
            return tasks.getSnapshot(project);
          },
        },
        auth: {
          getStatus: () => status,
          getMcpConnection: async () => ({
            url: 'https://api.gominddb.com/mcp',
            token: 'gomind-test-token',
          }),
        },
        relay: {
          isConnected: () => state.connected,
          sharedOwner: () => null,
          listAccounts: async () =>
            ({
              ok: true,
              accounts: [account, second],
              ownerUserId: 'one',
              error: null,
            }) as RelayAccountsListResult,
          runAccountPrompt: async ({ prompt, accountId, gomindMcp, current }) => {
            if (!current?.('one') || current('two')) throw new Error('Unexpected prompt owner');
            sent.push(prompt);
            sentMcp.push(gomindMcp);
            if (state.changeOwner) user.id = 'two';
            return {
              ok: true,
              provider: accountId === second.id ? 'codex' : 'claude',
              durationMs: 1,
              output: `${accountId} reply`,
              error: null,
            };
          },
        },
      });
    return {
      project,
      root,
      parent,
      monitor,
      task,
      collection,
      ws,
      user,
      status,
      account,
      second,
      sent,
      sentMcp,
      state,
      createChat,
      writes,
    };
  }

  it('binds a pre-workspace conversation to its task and owner, without root Git context', async () => {
    const {
      project,
      root,
      parent,
      monitor,
      task,
      collection,
      ws,
      status,
      account,
      sent,
      state,
      createChat,
      writes,
    } = await chatFixture(false);
    const view = {
      projectId: project.id,
      taskSubject: task.subject,
      viewId: 'unlinked',
      scope: taskChatScope(project, null, task, collection, status),
    };
    const question = {
      ...view,
      conversationId: null,
      message: 'What is left?',
      provider: 'claude',
    };
    const allowed = () => true;
    const chat = createChat();
    expect(await chat.open({ ...view, workspaceId: ws.id }, allowed)).toMatchObject({ ok: false });
    expect(await chat.open({ ...view, taskSubject: 'task:other' }, allowed)).toMatchObject({
      ok: false,
    });
    expect(await chat.open(view, allowed)).toMatchObject({ ok: true, conversations: [] });
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'account' });
    account.ownerUserId = 'one';
    state.connected = false;
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'changed' });
    state.connected = true;
    await fs.writeFile(path.join(root, 'unrelated-change'), 'unrelated contents');
    const answer = await chat.send(question, allowed);
    assert(answer.ok);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`"id":"${task.id}"`);
    expect(sent[0]).toContain('"checkout":null');
    expect(sent[0]).not.toContain('unrelated-change');
    expect(await createChat().open(view, allowed)).toMatchObject({
      conversations: [answer.conversation],
    });
    status.user.id = 'two';
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'changed' });
    expect(await chat.open(view, allowed)).toMatchObject({ ok: false });
    status.user.id = 'one';

    // The workspace can appear before the next monitor poll.
    git(root, 'worktree', 'add', '-q', '-b', 'ex-110', path.join(parent, 'linked'));
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'checkout' });
    const snapshot = await monitor.pollProject(project, true);
    const linked = snapshot.workspaces.find((item) => item.branch === 'ex-110');
    assert(linked);
    expect(await chat.open(view, allowed)).toMatchObject({ ok: false });
    const workspaceView = {
      projectId: project.id,
      workspaceId: linked.id,
      viewId: 'linked',
      scope: taskChatScope(project, linked, task, collection, status),
    };
    expect(await chat.open(workspaceView, allowed)).toMatchObject({ ok: true, conversations: [] });
    expect(sent).toHaveLength(1);
    expect(writes()).toHaveLength(0);
  });

  it('shares task history only with verified agents of the same owner and checkout', async () => {
    const {
      project,
      root,
      task,
      collection,
      ws,
      user,
      status,
      account,
      second,
      sent,
      sentMcp,
      state,
      createChat,
      writes,
    } = await chatFixture(true);
    let chat = createChat();
    const view = {
      projectId: project.id,
      workspaceId: ws.id,
      viewId: 'first',
      scope: taskChatScope(project, ws, task, collection, status),
    };
    const question = {
      ...view,
      conversationId: null,
      message: 'What changed?',
      provider: 'claude',
    };
    const allowed = () => true;
    expect(await chat.open(view, () => false)).toMatchObject({ ok: false });
    expect(await chat.open(view, allowed)).toMatchObject({ ok: true, conversations: [] });
    expect(await chat.send(question, () => false)).toEqual({ ok: false, code: 'invalid' });
    expect(await chat.send({ ...question, scope: 'different' }, allowed)).toEqual({
      ok: false,
      code: 'changed',
    });
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'account' });
    account.ownerUserId = 'one';
    git(root, 'switch', 'main');
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'checkout' });
    expect(sent).toHaveLength(0);
    git(root, 'switch', 'ex-110');
    const first = chat.send(question, allowed);
    expect(await chat.send(question, allowed)).toEqual({ ok: false, code: 'busy' });
    const answer = await first;
    assert(answer.ok);
    expect(answer.sessionOnly).toBe(false);
    expect(answer.conversation.turns[0].reply).toBe('private reply');
    const conversationId = answer.conversation.id;
    const followUp = { ...question, conversationId, provider: 'codex', message: 'Do you agree?' };
    expect(await chat.send(followUp, allowed)).toEqual({ ok: false, code: 'account' });
    expect(await chat.send({ ...followUp, provider: 'antigravity' }, allowed)).toEqual({
      ok: false,
      code: 'changed',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(task.id);
    expect(sent[0]).toContain('"mcpServer":"gomind"');
    expect(sent[0]).toContain('"author":"Demo (via Claude)"');
    expect(sent[0]).toContain('gomind.author');
    expect(sent[0]).toContain('"commitScope":"since-branch-start","commits":[]');
    expect(sentMcp[0]).toEqual({
      url: 'https://api.gominddb.com/mcp',
      token: 'gomind-test-token',
    });
    expect(state.synced).toBe(1);
    second.ownerUserId = 'one';
    const secondAnswer = await chat.send(followUp, allowed);
    assert(secondAnswer.ok);
    expect(secondAnswer.conversation.turns[1].reply).toBe('second reply');
    expect(sent[1]).toContain('private reply');
    expect(sent[1]).toContain('"answeredBy":"claude"');
    expect(sent[1]).toContain('"author":"Demo (via Codex)"');
    const fresh = await chat.send({ ...question, message: 'New question' }, allowed);
    assert(fresh.ok);
    expect(sent[2]).toContain('"earlierTurns":[]');
    expect(sent[2]).not.toContain('second reply');
    chat.end(view.viewId);
    chat = createChat();
    expect(await chat.open(view, allowed)).toEqual({
      ok: true,
      conversations: [fresh.conversation, secondAnswer.conversation],
      sessionOnly: false,
    });
    state.changeOwner = true;
    expect(await chat.send({ ...question, conversationId }, allowed)).toEqual({
      ok: false,
      code: 'changed',
    });
    expect(sent[3]).toContain('second reply');
    expect(sent[3]).not.toContain('New question');
    const newScope = taskChatScope(project, ws, task, collection, status);
    expect(await chat.open(view, allowed)).toMatchObject({ ok: false });
    const otherView = { ...view, scope: newScope };
    expect(await chat.open(otherView, allowed)).toMatchObject({ ok: true, conversations: [] });
    expect(await chat.remove(otherView, conversationId, allowed)).toMatchObject({ ok: false });
    expect(await chat.send({ ...followUp, scope: newScope }, allowed)).toEqual({
      ok: false,
      code: 'changed',
    });
    expect(sent).toHaveLength(4);
    user.id = 'one';
    expect(await chat.open(view, allowed)).toMatchObject({
      ok: true,
      conversations: [fresh.conversation, secondAnswer.conversation],
    });
    expect(await chat.remove(view, conversationId, () => false)).toMatchObject({ ok: false });
    expect(await chat.remove(view, fresh.conversation.id, allowed)).toMatchObject({
      ok: true,
      conversations: [secondAnswer.conversation],
    });
    expect(await createChat().open(view, allowed)).toMatchObject({
      ok: true,
      conversations: [secondAnswer.conversation],
    });
    expect(writes()).toHaveLength(0);
  });

  it('survives page navigation and app restart via detached relay prompts', async () => {
    const { parent, root, project, tasks, monitor, service } = await fixture(yaml);
    project.claudeAccountId = 'private';
    git(root, 'switch', '-c', 'ex-110');
    const {
      tasks: [task],
      collection,
    } = await tasks.syncProject(project);
    const [ws] = (await monitor.pollProject(project)).workspaces;
    assert(task && ws && collection);
    const status = {
      connected: true,
      user: { id: 'one', name: 'Demo', email: '', orgId: null, orgName: null },
      sessionOnly: true,
      mcpUrl: 'https://example.invalid/mcp',
      collection,
      clientId: null,
      expiresAt: null,
      hasRefreshToken: false,
      scopes: [],
      serverName: null,
      serverVersion: null,
      tools: [],
      toolCount: null,
      lastVerifiedAt: null,
      error: null,
    };
    const jobs = new Map<string, { state: 'running' | 'done'; output: string; acked: boolean }>();
    const updates: Array<{ pending: string | null; turns: number }> = [];
    let synced = 0;
    let resolveStarted: (() => void) | undefined;
    const jobStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const createChat = () =>
      new TaskChatService({
        history: new TaskChatStore(parent, cipher),
        getProject: () => project,
        workspaces: service,
        monitor,
        tasks: {
          getSnapshot: (p) => tasks.getSnapshot(p),
          getTaskComments: (p, id, mode) => tasks.getTaskComments(p, id, mode),
          syncProject: async () => {
            synced += 1;
            return tasks.getSnapshot(project);
          },
        },
        auth: {
          getStatus: () => status,
          getMcpConnection: async () => ({
            url: 'https://api.gominddb.com/mcp',
            token: 'gomind-token',
          }),
        },
        relay: {
          isConnected: () => true,
          sharedOwner: () => null,
          supportsDetachedPrompts: () => true,
          listAccounts: async () =>
            ({
              ok: true,
              accounts: [
                {
                  id: 'private',
                  provider: 'claude',
                  ownerUserId: 'one',
                  loggedIn: true,
                  configDir: root,
                },
              ],
              ownerUserId: 'one',
              error: null,
            }) as RelayAccountsListResult,
          runAccountPrompt: async () => {
            throw new Error('should use detached prompt');
          },
          startAccountPrompt: async ({ jobId }) => {
            jobs.set(jobId, { state: 'running', output: '', acked: false });
            resolveStarted?.();
            return { ok: true, jobId, provider: 'claude', error: null };
          },
          getAccountPromptStatus: async ({ jobId, ack }) => {
            const job = jobs.get(jobId);
            if (!job) return { state: 'missing' as const };
            if (job.state === 'running') return { state: 'running' as const, provider: 'claude' };
            if (ack) job.acked = true;
            return {
              state: 'done' as const,
              ok: true,
              output: job.output,
              provider: 'claude' as const,
              error: null,
            };
          },
        },
        onUpdate: (event) => {
          updates.push({
            pending: event.pending?.question ?? null,
            turns: event.conversations[0]?.turns.length ?? 0,
          });
        },
      });

    const scope = taskChatScope(project, ws, task, collection, status);
    const view = { projectId: project.id, workspaceId: ws.id, viewId: 'v1', scope };
    const chat = createChat();
    expect(await chat.open(view, () => true)).toEqual({
      ok: true,
      conversations: [],
      sessionOnly: false,
    });

    // Start a detached turn, then immediately navigate away and close the app.
    const inFlight = chat.send(
      { ...view, conversationId: null, provider: 'claude', message: 'Move to canceled' },
      () => true
    );
    await jobStarted;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(jobs.size).toBe(1);
    const [jobId, job] = [...jobs.entries()][0];
    expect(updates[0]).toEqual({ pending: 'Move to canceled', turns: 0 });

    // Leaving Overview keeps the pending turn visible when reopening.
    chat.end(view.viewId);
    const reopenedSameApp = await chat.open({ ...view, viewId: 'v2' }, () => true);
    assert(reopenedSameApp.ok);
    expect(reopenedSameApp.pending?.jobId).toBe(jobId);

    // Closing the app stops local polling while the detached relay worker completes.
    chat.clear();
    expect(await inFlight).toEqual({ ok: false, code: 'changed' });
    job.state = 'done';
    job.output = 'Moved EX-110 to canceled.';

    // Reopening Benri recovers the finished reply, saves it encrypted, syncs GoMind, and acks relay.
    const restarted = createChat();
    const recovered = await restarted.open({ ...view, viewId: 'v3' }, () => true);
    assert(recovered.ok);
    expect(recovered.pending).toBeUndefined();
    expect(recovered.conversations).toHaveLength(1);
    expect(recovered.conversations[0].turns[0]).toMatchObject({
      question: 'Move to canceled',
      provider: 'claude',
      reply: 'Moved EX-110 to canceled.',
    });
    expect(job.acked).toBe(true);
    expect(synced).toBe(1);
  });
});

describe('workspace file access', () => {
  it('only previews regular UTF-8 files in the selected live worktree', async () => {
    const { root, parent, project, service } = await fixture();
    const dir = path.join(parent, 'preview');
    git(root, 'worktree', 'add', '-q', '-b', 'topic', dir, 'main');
    const ws = (await inspectGitRepository(project, root)).workspaces.find((w) => w.path === dir);
    assert(ws);
    const signal = new AbortController().signal;
    const read = (name: string) => service.workspaceFile(project, ws, () => true, signal, name);
    const name = "src/—[1]'s $file.ts";
    await fs.mkdir(path.join(dir, 'src'));
    await fs.writeFile(path.join(dir, name), '日本語\n');
    await fs.writeFile(path.join(dir, 'removed'), 'old');
    git(dir, 'add', '--', name, 'removed');
    await fs.unlink(path.join(dir, 'removed'));
    await fs.writeFile(path.join(dir, '.gitignore'), 'ignored\n');
    await fs.writeFile(path.join(dir, 'ignored'), 'hidden');
    await fs.writeFile(path.join(dir, 'zero'), '');
    await fs.writeFile(path.join(dir, 'binary'), Buffer.from([255, 0]));
    await fs.writeFile(path.join(dir, 'large'), 'a'.repeat(1024 * 1024 + 1));
    await fs.writeFile(path.join(dir, 'demo.pem'), 'fixture');
    await fs.symlink(root, path.join(dir, 'link'));
    await fs.symlink(path.join(root, 'benri.yaml'), path.join(dir, 'file-link'));
    await fs.link(path.join(root, 'benri.yaml'), path.join(dir, 'hard-link'));
    const index = await service.workspaceFiles(project, ws, () => true, signal);
    assert(index);
    expect(index.files).toContainEqual({ path: name, change: 'A' });
    expect(index.files).toContainEqual({ path: 'zero', change: '?' });
    expect(index.files.some((f) => ['demo.pem', 'removed', 'ignored'].includes(f.path))).toBe(
      false
    );
    expect(await read(name)).toMatchObject({ kind: 'text', text: '日本語\n', bytes: 10 });
    expect(await read('zero')).toMatchObject({ kind: 'text', text: '', bytes: 0 });
    expect(await read('binary')).toEqual({ kind: 'binary' });
    expect(await read('large')).toEqual({ kind: 'too-large' });
    for (const file of [
      '/outside',
      '../outside',
      'src/../zero',
      './zero',
      'src//file',
      'src/\0',
      '.git/HEAD',
      '.env.local',
      'dir/.ssh/id_rsa',
      'demo.pem',
      'file-link',
      'link/benri.yaml',
      'hard-link',
      'ignored',
    ])
      expect(await read(file)).toBeNull();
    git(dir, 'switch', '-qc', 'another');
    expect(await read(name)).toBeNull();
    expect(await service.workspaceFiles(project, ws, () => true, signal)).toBeNull();
  });

  it('replaces only the exact verified version and never commits truncated uploads', async () => {
    const { root, project, service } = await fixture();
    const ws = (await inspectGitRepository(project, root)).workspaces[0];
    const signal = new AbortController().signal;
    const name = "src/—[1]'s $file.ts";
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, '', { mode: 0o755 });
    git(root, 'add', '--', name);
    const original = await service.workspaceFile(project, ws, () => true, signal, name);
    assert(original?.kind === 'text');
    const text = "日本語 '👋'\r\n";
    let truncate = false;
    const upload = spyOn(ssh, 'execRemoteWithStdin').mockImplementation(
      async (_, script, input) => {
        expect(script).not.toContain(text);
        const { status, stdout } = spawnSync('/bin/sh', ['-c', script], {
          encoding: 'utf8',
          input: truncate ? '' : input,
        });
        return { ...reply(stdout), ok: status === 0, exitCode: status };
      }
    );
    const save = (version: string, value = text) =>
      service.saveWorkspaceFile(project, ws, () => true, signal, {
        path: name,
        version,
        text: value,
      });
    const result = await save(original.version);
    assert(result.kind === 'saved');
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o755);
    expect(await save(original.version, 'stale')).toEqual({ kind: 'conflict' });
    expect((await save(result.version, '')).kind).toBe('saved');
    expect(await fs.readFile(file, 'utf8')).toBe('');
    const next = await service.workspaceFile(project, ws, () => true, signal, name);
    assert(next?.kind === 'text');
    truncate = true;
    expect((await save(next.version)).kind).toBe('unavailable');
    expect(await fs.readFile(file, 'utf8')).toBe('');
    truncate = false;
    await fs.writeFile(file, 'another editor');
    expect((await save(next.version)).kind).toBe('conflict');
    expect(await fs.readFile(file, 'utf8')).toBe('another editor');
    expect(await fs.readdir(path.dirname(file))).toEqual([path.basename(file)]);
    upload.mockClear();
    git(root, 'switch', '-qc', 'another');
    expect((await save(next.version)).kind).toBe('unavailable');
    expect(upload).not.toHaveBeenCalled();
  });

  it('rejects unsafe edits, replaced paths, ignored files and unauthorized save requests', async () => {
    const { root, project, service, parent } = await fixture();
    const ws = (await inspectGitRepository(project, root)).workspaces[0];
    const signal = new AbortController().signal;
    const file = path.join(root, 'file');
    const outside = path.join(parent, 'outside');
    await fs.writeFile(file, 'same');
    await fs.writeFile(outside, 'same');
    const read = await service.workspaceFile(project, ws, () => true, signal, 'file');
    assert(read?.kind === 'text');
    const edit = { path: 'file', version: read.version, text: 'changed' };
    const save = (input: unknown, current = true) =>
      service.saveWorkspaceFile(project, ws, () => current, signal, input);
    const upload = spyOn(ssh, 'execRemoteWithStdin').mockImplementation(
      async (_, script, input) => {
        const { status, stdout } = spawnSync('/bin/sh', ['-c', script], {
          input,
          encoding: 'utf8',
        });
        return { ...reply(stdout), ok: status === 0, exitCode: status };
      }
    );
    for (const input of [
      null,
      { ...edit, path: '../outside' },
      { ...edit, path: '.git/config' },
      { ...edit, path: '.env' },
      { ...edit, text: 'x\0y' },
      { ...edit, text: '\ud800' },
      { ...edit, text: '漢'.repeat(400_000) },
      { ...edit, version: '' },
    ])
      expect((await save(input)).kind).toBe('invalid');
    expect((await save(edit, false)).kind).toBe('unavailable');
    expect(upload).not.toHaveBeenCalled();
    await fs.writeFile(path.join(root, '.gitignore'), 'file\n');
    expect((await save(edit)).kind).toBe('unavailable');
    expect(await fs.readFile(file, 'utf8')).toBe('same');
    await fs.unlink(path.join(root, '.gitignore'));
    await fs.unlink(file);
    expect((await save(edit)).kind).toBe('unavailable');
    await fs.symlink(outside, file);
    expect((await save(edit)).kind).toBe('unavailable');
    await fs.unlink(file);
    await fs.link(outside, file);
    expect((await save(edit)).kind).toBe('unavailable');
    expect(await fs.readFile(outside, 'utf8')).toBe('same');
  });

  it('keeps tree edits in the selected checkout and never overwrites a sibling', async () => {
    const { root, project, service, transport } = await fixture();
    const ws = (await inspectGitRepository(project, root)).workspaces[0];
    const signal = new AbortController().signal;
    const edit = (input: unknown, current = true) =>
      service.editWorkspaceTree(project, ws, () => current, signal, input);
    const folder = "src/—[1]'s $folder";
    const file = `${folder}/run.ts`;
    const rename = { kind: 'rename', path: file, folder: false, name: '-file' };
    transport.mockClear();
    for (const input of [
      null,
      { kind: 'new-folder', path: '../escape' },
      { kind: 'new-file', path: '.git/config' },
      { kind: 'delete', folder: true, path: '' },
      { ...rename, kind: 'move' },
      { ...rename, name: '../file' },
      { ...rename, name: '.env.test' },
      { ...rename, name: 'name/child' },
      { ...rename, name: '\ud800' },
      { ...rename, folder: 'false' },
    ])
      expect((await edit(input)).kind).toBe('invalid');
    expect((await edit(rename, false)).kind).toBe('unavailable');
    expect(transport).not.toHaveBeenCalled();
    await fs.mkdir(path.join(root, 'src'));
    expect((await edit({ kind: 'new-folder', path: folder })).kind).toBe('changed');
    const index = await service.workspaceFiles(project, ws, () => true, signal);
    expect(index?.files).toContainEqual({ path: folder, change: null, emptyFolder: true });
    expect((await edit({ kind: 'new-file', path: file })).kind).toBe('changed');
    await fs.writeFile(path.join(root, file), 'original');
    git(root, 'add', '--', file);
    expect((await edit({ kind: 'new-file', path: file })).kind).toBe('exists');
    expect((await edit({ ...rename, kind: 'duplicate' })).kind).toBe('changed');
    expect((await edit(rename)).kind).toBe('exists');
    expect((await edit({ ...rename, name: 'renamed' })).kind).toBe('changed');
    const dir = { path: folder, folder: true };
    expect((await edit({ ...dir, kind: 'duplicate', name: 'copy' })).kind).toBe('changed');
    expect((await edit({ ...dir, kind: 'rename', name: 'moved' })).kind).toBe('changed');
    expect((await edit({ ...dir, path: 'src/moved', kind: 'delete' })).kind).toBe('changed');
    expect(await fs.readdir(path.join(root, 'src'))).toEqual(['copy']);
    expect(await fs.readFile(path.join(root, 'src/copy/-file'), 'utf8')).toBe('original');
    expect(await fs.readFile(path.join(root, 'src/copy/renamed'), 'utf8')).toBe('original');
    await fs.mkdir(path.join(root, folder));
    const refreshed = await service.workspaceFiles(project, ws, () => true, signal);
    expect(refreshed?.files).toContainEqual({ path: folder, change: null, emptyFolder: true });
    git(root, 'switch', '-qc', 'another');
    expect((await edit({ kind: 'delete', path: 'src', folder: true })).kind).toBe('unavailable');
    expect(await fs.readdir(path.join(root, 'src'))).toContain('copy');
  });

  it('refuses tree operations on links, ignored paths and folders with hidden contents', async () => {
    const { root, parent, project, service } = await fixture();
    const ws = (await inspectGitRepository(project, root)).workspaces[0];
    const signal = new AbortController().signal;
    const edit = (input: unknown) =>
      service.editWorkspaceTree(project, ws, () => true, signal, input);
    const dir = path.join(root, 'src');
    const outside = path.join(parent, 'outside');
    await fs.mkdir(dir);
    await fs.writeFile(outside, 'outside');
    await fs.writeFile(path.join(root, '.gitignore'), 'ignored\nbuild/\n');
    await fs.writeFile(path.join(dir, 'safe'), 'safe');
    await fs.symlink(parent, path.join(dir, 'link'));
    await fs.link(outside, path.join(dir, 'hard'));
    for (const file of ['src/ignored', 'src/link/escape', 'build']) {
      expect((await edit({ kind: 'new-folder', path: file })).kind).toBe('unavailable');
    }
    for (const file of ['src/link/outside', 'src/hard', 'src/link', 'src']) {
      expect((await edit({ kind: 'delete', path: file, folder: false })).kind).toBe('unavailable');
    }
    const folder = { path: 'src', folder: true, name: 'other' };
    for (const entry of ['link', 'hard', 'ignored', 'fixture.pem']) {
      if (entry === 'ignored' || entry === 'fixture.pem')
        await fs.writeFile(path.join(dir, entry), 'fixture');
      for (const kind of ['delete', 'duplicate', 'rename'])
        expect((await edit({ ...folder, kind })).kind).toBe('unavailable');
      await fs.unlink(path.join(dir, entry));
    }
    expect(await fs.readFile(outside, 'utf8')).toBe('outside');
    expect(await fs.readFile(path.join(dir, 'safe'), 'utf8')).toBe('safe');
    expect(await fs.readdir(dir)).toEqual(['safe']);
  });

  it('rejects stale scopes and drops late results on account change or disconnect', async () => {
    const { root, project } = await fixture();
    const workspace = (await inspectGitRepository(project, root)).workspaces[0];
    let owner = 'first';
    let connected = true;
    const operations = new WorkspaceOperations(() =>
      connected ? { project, workspace, owner } : null
    );
    const target = workspaceFileTarget(project, workspace, owner);
    const read = mock(async () => 'fixture');
    const run = () =>
      operations.run('preview', project.id, workspace.id, () => true, read, target.scope);
    const write = mock(async () => 'saved');
    const save = () =>
      operations.run('save', project.id, workspace.id, () => true, write, target.scope);
    const pending = run();
    owner = 'second';
    expect(await pending).toBeNull();
    expect(await run()).toBeNull();
    expect(await save()).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    owner = 'first';
    const disconnected = run();
    connected = false;
    expect(await disconnected).toBeNull();
    expect(await save()).toBeNull();
    expect(write).not.toHaveBeenCalled();
    connected = true;
    const first = save();
    const duplicate = save();
    const old = run();
    const fresh = run();
    expect(await first).toBe('saved');
    expect(await duplicate).toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
    expect(await old).toBeNull();
    expect(await fresh).toBe('fixture');
  });
});

describe('workspace Git summaries', () => {
  it('reads only the selected checkout and preserves unusual names across staged and unstaged changes', async () => {
    const { root, parent, project, service } = await fixture();
    const dir = path.join(parent, "Work's copy");
    git(root, 'worktree', 'add', '-q', '--track', '-b', 'topic', dir, 'main');
    await fs.writeFile(path.join(dir, 'one'), 'first');
    git(dir, 'add', 'one');
    git(dir, 'commit', '-qm', 'first change');
    const name = 'two\nwith spaces';
    git(dir, 'mv', 'one', name);
    await fs.appendFile(path.join(dir, name), ' and second');
    await fs.writeFile(path.join(dir, '三'), 'untracked');
    const repo = await inspectGitRepository(project, root);
    const ws = repo.workspaces.find((item) => item.path === dir);
    assert(ws);
    const summary = await service.workspaceGit(project, ws, () => true);
    expect(summary).toMatchObject({
      branch: 'topic',
      githubRepo: null,
      upstream: 'main',
      tracking: { ahead: 1, behind: 0 },
      changedFiles: 2,
      files: [
        { path: name, status: 'R', stage: 'partial' },
        { path: '三', status: '?', stage: null },
      ],
    });
    git(root, 'remote', 'add', 'origin', 'git@github.com:example/atlas.git');
    expect((await service.workspaceGit(project, ws, () => true))?.githubRepo).toBe('example/atlas');
    expect(summary?.commitScope).toBe('since-branch-start');
    expect(summary?.commits.map((entry) => entry.subject)).toEqual(['first change']);
    expect(summary?.commits[0].hash).toBe(git(dir, 'rev-parse', 'HEAD'));
    git(dir, 'switch', '--detach');
    expect(await service.workspaceGit(project, ws, () => true)).toBeNull();
    const detached = { ...ws, branch: null };
    expect((await service.workspaceGit(project, detached, () => true))?.branch).toBeNull();
    const other = await checkout(parent, 'other');
    expect(
      await service.workspaceGit(project, { ...ws, path: other, branch: 'main' }, () => true)
    ).toBeNull();
  });

  it('keeps everything added since creation through merges in both directions', async () => {
    const { root, project, service } = await fixture();
    const read = async (page?: WorkspaceCommitPage) => {
      const [ws] = (await inspectGitRepository(project, root)).workspaces;
      return service.workspaceGit(project, ws, () => true, undefined, page);
    };
    expect(await read()).toMatchObject({
      commitScope: 'recent',
      commits: [{ subject: 'initial' }],
    });
    git(root, 'switch', '-c', 'feature');
    expect(await read()).toMatchObject({ commitScope: 'since-branch-start', commits: [] });
    git(root, 'commit', '--allow-empty', '-qm', 'branch change');
    git(root, 'switch', 'main');
    git(root, 'commit', '--allow-empty', '-qm', 'from main');
    git(root, 'switch', 'feature');
    git(root, 'merge', '--no-ff', 'main', '-m', 'sync main');
    const merged = await read();
    expect(merged?.commits.map((c) => c.subject).sort()).toEqual([
      'branch change',
      'from main',
      'sync main',
    ]);
    git(root, 'switch', 'main');
    git(root, 'merge', '--no-ff', 'feature', '-m', 'land feature');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(root, 'switch', 'feature');
    expect((await read())?.commits).toEqual(merged?.commits);
    for (let i = 0; i < 5; i++) git(root, 'commit', '--allow-empty', '-qm', `later ${i}`);
    const first = await read();
    assert(first?.commitPage);
    expect(first.hasMoreCommits).toBe(true);
    expect(first.commits).toHaveLength(5);
    const older = { ...first.commitPage, index: 1 };
    expect(await read(older)).toMatchObject({ commits: merged?.commits, hasMoreCommits: false });
    git(root, 'commit', '--allow-empty', '-qm', 'new head');
    const changed = await read(older);
    expect(changed?.commitPage?.index).toBe(0);
    expect(changed?.commits[0].subject).toBe('new head');
    git(root, 'branch', '-m', 'main', 'trunk');
    git(root, 'reflog', 'expire', '--expire=all', 'refs/heads/feature');
    expect(await read()).toMatchObject({
      commitScope: 'estimated-start',
      commitPage: changed?.commitPage,
    });
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(await read()).toMatchObject({ commitScope: 'missing-start', commits: [] });
  });

  it('discards a Git read that loses access before the response', async () => {
    const { root, project, service, transport } = await fixture();
    const [ws] = (await inspectGitRepository(project, root)).workspaces;
    const remote = transport.getMockImplementation();
    assert(remote);
    let allowed = true;
    transport.mockImplementation(async (...args) => {
      const result = await remote(...args);
      if (args[1].includes('status --porcelain')) allowed = false;
      return result;
    });
    expect(await service.workspaceGit(project, ws, () => allowed)).toBeNull();
    expect(allowed).toBe(false);
  });

  it('distinguishes an unborn branch from truncated status and caps the file preview', () => {
    const headers = '# branch.oid (initial)\0# branch.head trunk\0';
    expect(parseWorkspaceGit(`${headers}\0`)).toMatchObject({
      changedFiles: 0,
      commits: [],
      githubRepo: null,
    });
    expect(
      parseWorkspaceGit(`# benri.origin https://github.com/example/app.git\0${headers}\0`)
        .githubRepo
    ).toBe('example/app');
    expect(
      parseWorkspaceGit(`# benri.origin https://gitlab.com/example/app.git\0${headers}\0`)
        .githubRepo
    ).toBeNull();
    const large = parseWorkspaceGit(`${headers + '? a\0'.repeat(50)}\0`);
    expect(large.changedFiles).toBe(50);
    expect(large.files).toHaveLength(40);
    expect(() => parseWorkspaceGit(headers)).toThrow();
    expect(() => parseWorkspaceGit(`${headers}1 M.\0\0`)).toThrow();
    const head = 'a'.repeat(40);
    const status = `${headers.replace('(initial)', head)}\0`;
    expect(() => parseWorkspaceGit(status)).toThrow();
    const footer = `since-branch-start\0${head}\0`;
    expect(() => parseWorkspaceGit(`${status}${footer}${head}`)).toThrow();
    expect(() => parseWorkspaceGit(`${status}${footer}${'b'.repeat(40)}\0`)).toThrow();
    expect(() => parseWorkspaceGit(`${status}unknown\0${head}\0${head}\0`)).toThrow();
    expect(() => parseWorkspaceGit(`${status}estimated-start\0bad\0${head}\0`)).toThrow();
  });

  it('bounds the page index and only accepts a pair of full commit hashes', () => {
    const range = `${'a'.repeat(40)}..${'b'.repeat(40)}`;
    expect(isWorkspaceCommitPage({ range, index: 1 })).toBe(true);
    for (const index of [-1, 1.5, 2 ** 31, '0', null])
      expect(isWorkspaceCommitPage({ range, index })).toBe(false);
    for (const invalid of ['main..HEAD', `${range} --all`, `${range}..HEAD`, null])
      expect(isWorkspaceCommitPage({ range: invalid, index: 1 })).toBe(false);
  });
});

describe('native Git workspaces', () => {
  it('can start from a project-specific QA state and preserve a non-numeric ID exactly', async () => {
    const f = await fixture(`version: 1
gomind:
  collection: cases
  entityType: case
  taskIdPattern: '^case:team/(.+)$'
  fields:
    title: subject
    status: stage
    comments: false
    updatedAt: false
  statuses:
    queued: [QA]
    done: [Released]
workspaceLink:
  branchPattern: "check/{id}"
  namePattern: "{id}"
workspaceCreate:
  skill:
    arguments: "{id}"
`);
    Object.assign(f.fact, { subject: 'case:team/webLogin', predicate: 'stage', object: 'QA' });
    const { config, tasks } = await f.tasks.syncProject(f.project);
    expect(config?.gomind.statuses).toEqual({
      queued: ['QA'],
      active: [],
      review: [],
      done: ['Released'],
    });
    expect(config?.attention.staleStackStatuses).toEqual(['Released']);
    expect(config?.workspaceCreate.allowedStatuses).toEqual(['QA']);
    assert(config);
    expect(getOpenTasksWithoutWorkspace(tasks, [], config).map((task) => task.id)).toEqual([
      'webLogin',
    ]);
    expect(await f.service.create({ projectId: f.project.id, taskId: 'webLogin' })).toEqual({
      ok: true,
    });
    expect(git(path.join(f.parent, 'worktrees/webLogin'), 'branch', '--show-current')).toBe(
      'check/webLogin'
    );
    expect(f.writes()).toHaveLength(0);
    expect(f.callTool.mock.calls[0][2]).toMatchObject({ collection: 'cases', entity_type: 'case' });
    expect(f.callTool.mock.calls.at(-1)?.[2]).toMatchObject({
      query: 'case:team/webLogin',
      predicates: ['stage'],
    });
  });

  it('creates once from a Todo, refreshes, and rediscovers Git worktrees without Orca after a restart', async () => {
    const f = await fixture();
    const test = await testProjectConnection(f.project);
    expect(test.ok).toBe(true);
    expect(test.details.join(' ')).toContain(f.root);
    const tasks = await f.tasks.syncProject(f.project);
    expect(tasks.error).toBeNull();
    const first = await f.monitor.pollProject(f.project);
    expect(first.overallHealth).toBe('healthy');
    expect(first.workspaces.map((ws) => ws.path)).toEqual([f.root]);
    assert(tasks.config);
    expect(getOpenTasksWithoutWorkspace(tasks.tasks, first.workspaces, tasks.config)).toHaveLength(
      1
    );
    expect((await f.service.create({ ...request, repoId: 'old' })).ok).toBe(false);
    expect(await Promise.all([f.service.create(request), f.service.create(request)])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    const snapshot = f.monitor.getAllSnapshots().p;
    const target = path.join(f.parent, 'worktrees', 'EX-110');
    expect(snapshot.workspaces.find((ws) => ws.path === target)).toMatchObject({
      name: 'EX-110',
      branch: 'ex-110',
      kind: 'git-worktree',
      repoId: null,
    });
    expect(git(target, 'branch', '--show-current')).toBe('ex-110');
    const active = { ...tasks.tasks[0], status: 'in_progress', lifecycle: 'active' as const };
    expect(classifyWorkspaceAttention(snapshot.workspaces[0], active, [], tasks.config).kind).toBe(
      'quiet'
    );
    expect(
      getOpenTasksWithoutWorkspace(tasks.tasks, snapshot.workspaces, tasks.config)
    ).toHaveLength(0);
    expect(f.tasks.getSnapshot(f.project).tasks[0].status).toBe('todo');
    expect(f.writes()).toHaveLength(0);
    expect(await f.service.create(request)).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
    f.monitor.applyRelayHostContainers('p', {
      reason: 'poll',
      containers: [],
      host: null,
      containerRuntime: { available: false, runtime: null, error: null },
    });
    expect(f.monitor.getAllSnapshots().p.overallHealth).toBe('healthy');
    expect(f.monitor.getAllSnapshots().p.gitWorktrees?.error).toBeNull();

    const reopened = new ProjectStore(f.parent).get('p');
    assert(reopened);
    expect(reopened.repositoryPath).toBe(f.root);
    expect(reopened.orcaRepoId).toBeUndefined();
    expect(reopened.orcaMode).toBeUndefined();
    expect(reopened.orcaEnvironment).toBeUndefined();
    const outside = path.join(f.parent, '外部 project');
    git(f.root, 'worktree', 'add', '-q', '--detach', outside);
    const after = await monitorFor(reopened).pollProject(reopened);
    expect(after.workspaces.map((ws) => ws.path).sort()).toEqual([f.root, target, outside].sort());
    expect(after.workspaces.find((ws) => ws.path === outside)?.branch).toBeNull();
    expect(
      f.transport.mock.calls.filter(([, script]) => script.includes('git worktree add'))
    ).toHaveLength(1);
    expect(f.transport.mock.calls.some(([, script]) => script.includes('ORCA_BIN'))).toBe(false);
  });

  it('uses the repository workflow for the base commit, names, worktree root and optional transition', async () => {
    const f = await fixture();
    git(f.root, 'branch', 'stable');
    git(f.root, 'commit', '-q', '--allow-empty', '-m', 'next');
    const workflow =
      yaml +
      [
        'workspaceCreate:',
        '  worktreeRoot: "../Team\'s $(pwd)"',
        '  baseBranch: stable',
        '  statusAfterCreate: in_progress',
        'workspaceLink:',
        '  namePattern: "Ticket {id}"',
        '  branchPattern: "feature/{id_lower}"',
      ].join('\n');
    await fs.writeFile(path.join(f.root, 'benri.yaml'), workflow);
    await f.tasks.syncProject(f.project);
    expect(await f.service.create(request)).toEqual({ ok: true });
    const dir = path.join(f.parent, "Team's $(pwd)", 'Ticket EX-110');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(f.root, 'rev-parse', 'stable'));
    expect(git(dir, 'branch', '--show-current')).toBe('feature/ex-110');
    expect(f.writes()[0][2]).toMatchObject({ new_object: 'in_progress', if_object: 'todo' });
  });

  it('prefers repository benri.yaml over a saved copy even if orca.yaml exists', async () => {
    const f = await fixture(`${yaml}workspaceCreate:\n  enabled: false`);
    await fs.writeFile(path.join(f.root, 'orca.yaml'), '');
    await fs.writeFile(path.join(f.root, 'benri.yaml'), `${yaml}workspaceCreate:\n  provider: git`);
    await f.tasks.syncProject(f.project);
    expect(await f.service.create(request)).toEqual({ ok: true });
    expect(f.monitor.getAllSnapshots().p.gitWorktrees?.error).toBeNull();
    expect(f.transport.mock.calls.some(([, script]) => script.includes('ORCA_BIN'))).toBe(false);
  });

  for (const provider of ['auto', 'orca']) {
    it(`uses Git for legacy ${provider} workflows and ignores external setup files`, async () => {
      const f = await fixture(`${yaml}workspaceCreate:\n  provider: ${provider}\n  runSetup: true`);
      await fs.writeFile(path.join(f.root, 'orca.yaml'), 'scripts: {}');
      await f.tasks.syncProject(f.project);
      expect(await f.service.create(request)).toEqual({ ok: true });
      expect((await inspectGitRepository(f.project, f.root)).workspaces).toHaveLength(2);
      expect(f.transport.mock.calls.some(([, script]) => script.includes('orca'))).toBe(false);
    });
  }
  it('refuses an existing branch, existing directory, path traversal, and invalid references', async () => {
    const f = await fixture();
    const parsed = parseWorkflowYaml(yaml);
    if (!parsed.ok) throw new Error(parsed.error);
    const config = parsed.config;
    const run = () => createGitWorktree(f.project, f.root, 'EX-110', config);
    const existing = path.join(f.parent, 'worktrees', 'EX-110');
    await fs.mkdir(existing, { recursive: true });
    expect(await run()).toMatchObject({
      ok: false,
      error: expect.stringContaining('already exists'),
    });
    expect(git(f.root, 'branch', '--list', 'ex-110')).toBe('');
    config.workspaceLink.namePattern = '../{id}';
    await expect(run()).rejects.toThrow('directory');
    config.workspaceLink.namePattern = 'Team {id}';
    config.workspaceLink.branchPattern = '@{-1}';
    expect((await run()).ok).toBe(false);
    config.workspaceLink.branchPattern = '{id_lower}';
    config.workspaceCreate.baseBranch = 'no-such-branch';
    expect((await run()).ok).toBe(false);
    config.workspaceCreate.baseBranch = null;
    git(f.root, 'branch', 'ex-110');
    expect((await run()).ok).toBe(false);
    expect((await inspectGitRepository(f.project, f.root)).workspaces).toHaveLength(1);
  });

  it('reports an invalid checkout and never discovers a repository in its parent', async () => {
    const f = await fixture();
    const nested = path.join(f.root, 'child');
    await fs.mkdir(nested);
    f.project.repositoryPath = nested;
    expect((await testProjectConnection(f.project)).ok).toBe(false);
    const snapshot = await f.monitor.pollProject(f.project);
    expect(snapshot.overallHealth).toBe('degraded');
    expect(snapshot.gitWorktrees?.error).toContain('root of a Git checkout');
    expect(snapshot.workspaces).toHaveLength(0);
  });

  it('preserves locked and detached paths, skips prunable and bare entries and refuses a partial list', () => {
    const rows = `${[
      'worktree /tmp/bare\0bare',
      'worktree /tmp/with\nnewline\0HEAD aaa\0branch refs/heads/feature/a\0locked because',
      'worktree /tmp/b\0HEAD bbb\0detached',
      'worktree /tmp/stale\0HEAD ccc\0detached\0prunable gone',
    ].join('\0\0')}\0\0`;
    const list = parseGitWorktrees(rows, '/tmp/a');
    expect(list.map(({ path, branch }) => [path, branch])).toEqual([
      ['/tmp/with\nnewline', 'feature/a'],
      ['/tmp/b', null],
    ]);
    expect(() => parseGitWorktrees(rows.slice(0, -1), '/tmp/a')).toThrow('incomplete');
  });
});
