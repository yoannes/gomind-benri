import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor } from '../electron/services/monitor';
import {
  closeOrcaTerminal,
  createOrcaTerminal,
  createOrcaWorkspaceAgent,
  orcaWorktreeSelector,
  parseOrcaSnapshot,
} from '../electron/services/orca';
import {
  isBenriAgentId,
  isBenriTerminalHandle,
  RELAY_VERSION,
} from '../electron/services/relay-manager';
import * as ssh from '../electron/services/ssh';
import { TaskWorkspaceService } from '../electron/services/task-workspace';
import { skillPrompt } from '../src/shared/skills';
import type { ProjectConfig, ProjectSnapshot, RelayAccountsListResult } from '../src/shared/types';
import { formatIdleDuration } from '../src/shared/workflow';

const minimal = 'version: 1\ngomind:\n  collection: demo\n';

const baseProject: ProjectConfig = {
  id: 'p',
  name: 'Demo',
  connectionType: 'ssh',
  serverAddress: 'example',
  orcaMode: 'local-environment',
  orcaEnvironment: 'Paired host',
  orcaRepoId: 'r',
  orcaBinaryPath: '/mock/orca',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: 'v1',
  workflowYaml: `${minimal}workspaceCreate:\n  skill:\n    default: start-task\n    agent: claude\n`,
};

const worktree = {
  id: 'r::/work/ex-110',
  repoId: 'r',
  name: 'EX-110',
  path: '/work/ex-110',
  branch: 'ex-110',
  kind: 'worktree' as const,
  repoName: 'demo',
  host: null,
  workspaceStatus: null,
  comment: null,
  unread: false,
  prNumber: null,
  issueRef: null,
  isActive: false,
  terminals: [],
  agents: [],
  ports: [],
  linkedContainerIds: [],
};

const okJson = (result: unknown): ssh.ExecResult => ({
  ok: true,
  exitCode: 0,
  stderr: '',
  stdout: JSON.stringify({ ok: true, result }),
  durationMs: 1,
  error: null,
});

afterEach(() => mock.restore());

describe('Benri-native sessions', () => {
  it('identifies Benri agent and terminal IDs and keeps relay version in sync with Cargo.toml', async () => {
    expect(isBenriAgentId('benri-agent-0123abcd')).toBe(true);
    expect(isBenriAgentId('orca_session_123')).toBe(false);
    expect(isBenriTerminalHandle('benri-term-0123abcd')).toBe(true);
    expect(isBenriTerminalHandle('term-123')).toBe(false);

    const cargoToml = await fs.readFile(path.join(process.cwd(), 'relay/Cargo.toml'), 'utf8');
    expect(cargoToml).toContain(`version = "${RELAY_VERSION}"`);
  });

  it('defaults to Benri-native detached agents on Orca workspaces when relay is connected, while keeping Orca optional', async () => {
    const fact = { subject: 'task:EX-110', predicate: 'status', object: 'todo', ref: 'ref1' };
    const callTool = mock(async (_id: string, tool: string) => ({
      parsed: { facts: tool === 'recall' ? [{ ...fact }] : [] },
    }));
    const auth = {
      getStatus: () => ({ connected: true }),
      ensureUserInfo: async () => null,
      callTool,
    };
    const tasks = new GomindTasksService(
      () => [baseProject],
      auth as unknown as GomindAuthService,
      () => {}
    );
    tasks.setAutoRefresh(false);
    await tasks.syncProject(baseProject);

    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
      if (script.includes('git worktree list --porcelain -z')) {
        return {
          ...okJson({}),
          stdout: '/demo\0orca\0worktree /demo\0HEAD abc123\0branch refs/heads/main\0\0',
        };
      }
      return okJson({});
    });
    const local = spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args[0] === 'repo') return okJson({ repos: [{ id: 'r', kind: 'git', path: '/demo' }] });
      if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [worktree] });
      if (args[0] === 'agent' && args[1] === 'launch') {
        return okJson({
          outcome: { kind: 'structured', handle: 'orca_session_id:99' },
          prompt: { outcome: 'journaled' },
        });
      }
      throw new Error(`Unexpected local CLI call: ${args.join(' ')}`);
    });

    const startBenriAgent = mock(async () => ({
      ok: true as const,
      sessionId: 'benri-agent-a1b2c3d4',
    }));
    const applyWorkspaceAgent = mock(() => {});
    const pollProject = mock(async () => ({ workspaces: [worktree] }) as ProjectSnapshot);
    let relayConnected = true;
    let darwinHost = false;
    const service = new TaskWorkspaceService(
      () => baseProject,
      tasks,
      {
        pollProject,
        applyCliAgent: mock(() => {}),
        applyWorkspaceAgent,
        observeOrcaRepo: mock(() => {}),
      },
      {
        listAccounts: mock(async () => ({
          ok: true,
          accounts: [],
          providers: {} as RelayAccountsListResult['providers'],
          error: null,
        })),
        isConnected: () => relayConnected,
        allowsOrcaAgent: () => relayConnected && darwinHost,
        startBenriAgent,
      }
    );

    const skill = { name: 'start-task', agent: 'claude', arguments: 'ex-110' };

    // 1. Default launch uses Benri-native detached worker and updates the live card immediately
    const resDefault = await service.runSkill({
      projectId: 'p',
      taskId: 'EX-110',
      workspaceId: worktree.id,
      skill,
    });
    expect(resDefault).toEqual({
      ok: true,
      sessionId: 'benri-agent-a1b2c3d4',
      session: expect.objectContaining({
        source: 'benri',
        kind: 'chat',
        title: skill.name,
        worktreeId: worktree.id,
        sessionId: 'benri-agent-a1b2c3d4',
      }),
    });
    expect(startBenriAgent).toHaveBeenCalledTimes(1);
    expect(applyWorkspaceAgent).toHaveBeenCalledTimes(1);
    expect(startBenriAgent.mock.calls[0][0]).toEqual({
      projectId: 'p',
      provider: 'claude',
      worktreePath: '/work/ex-110',
      title: 'start-task',
      prompt: skillPrompt(skill),
      accountId: undefined,
    });
    expect(local.mock.calls.filter(([, args]) => args[1] === 'launch')).toHaveLength(0);

    // 2. Explicit runtime: 'benri' fails clearly instead of falling back to ephemeral CLI when relay is offline
    relayConnected = false;
    const resOffline = await service.runSkill({
      projectId: 'p',
      taskId: 'EX-110',
      workspaceId: worktree.id,
      skill: { ...skill, runtime: 'benri' },
    });
    expect(resOffline.ok).toBe(false);
    relayConnected = true;

    // 3. Linux skills cannot launch outside the sandbox via explicit Orca selection.
    const rejected = await service.runSkill({
      projectId: 'p',
      taskId: 'EX-110',
      workspaceId: worktree.id,
      skill: { ...skill, runtime: 'orca' },
    });
    expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('Bubblewrap') });
    expect(local.mock.calls.filter(([, args]) => args[1] === 'launch')).toHaveLength(0);
    expect(startBenriAgent).toHaveBeenCalledTimes(1);

    // 4. Explicit Orca launch on a macOS server still routes through Orca.
    darwinHost = true;
    const resOrca = await service.runSkill({
      projectId: 'p',
      taskId: 'EX-110',
      workspaceId: worktree.id,
      skill: { ...skill, runtime: 'orca' },
    });
    expect(resOrca).toEqual({
      ok: true,
      session: expect.objectContaining({
        source: 'orca',
        kind: 'chat',
        title: skill.name,
        worktreeId: worktree.id,
        sessionId: '99',
      }),
    });
    expect(local.mock.calls.filter(([, args]) => args[1] === 'launch')).toHaveLength(1);
  });

  it('merges Benri-native agents and terminals into matching workspaces on poll', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-mon-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
        orcaMode: undefined,
        orcaEnvironment: undefined,
        orcaRepoId: undefined,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0git\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
        };
      });

      const monitor = new FactoryMonitor(
        () => [project],
        () => {}
      );
      monitor.setAutoRefresh(false);
      monitor.setBenriSessionsProvider(async () => ({
        ok: true,
        agents: [
          {
            sessionId: 'benri-agent-11112222',
            providerSessionId: 'claude-sid-999',
            source: 'benri',
            readOnly: true,
            kind: 'chat',
            agentType: 'claude',
            state: 'done',
            title: 'start-task',
            worktreeId: null,
            worktreePath: dir,
            terminalHandle: null,
            paneKey: null,
            lastPrompt: 'Run start-task',
            lastReply: 'Finished cleanly',
          },
        ],
        terminals: [
          {
            handle: 'benri-term-33334444',
            source: 'benri',
            worktreeId: null,
            worktreePath: dir,
            title: 'repo shell',
            paneTitle: null,
            tabTitle: null,
            status: 'running',
            agentIdentity: null,
            agentState: null,
            agentSessionId: null,
            lastPrompt: null,
            lastReply: null,
            preview: 'ready $',
            cwd: dir,
            command: '/bin/zsh',
            tabId: null,
            leafId: null,
          },
          {
            handle: 'benri-term-orphan01',
            source: 'benri',
            worktreeId: null,
            worktreePath: '/some/other/dir',
            title: 'other shell',
            paneTitle: null,
            tabTitle: null,
            status: 'running',
            agentIdentity: null,
            agentState: null,
            agentSessionId: null,
            lastPrompt: null,
            lastReply: null,
            preview: null,
            cwd: '/some/other/dir',
            command: '/bin/sh',
            tabId: null,
            leafId: null,
          },
        ],
      }));

      const snapshot = await monitor.pollProject(project, true);
      expect(snapshot.workspaces).toHaveLength(1);
      expect(snapshot.workspaces[0].agents).toHaveLength(1);
      expect(snapshot.workspaces[0].agents[0]).toMatchObject({
        sessionId: 'benri-agent-11112222',
        providerSessionId: 'claude-sid-999',
        source: 'benri',
        readOnly: true,
        worktreeId: `git:${dir}`,
      });
      expect(snapshot.workspaces[0].terminals).toHaveLength(1);
      expect(snapshot.workspaces[0].terminals[0]).toMatchObject({
        handle: 'benri-term-33334444',
        source: 'benri',
        worktreeId: `git:${dir}`,
      });
      expect(snapshot.orphanTerminals.map((t) => t.handle)).toEqual(['benri-term-orphan01']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('derives workspace lastActivityAt from the most recent agent activity timestamp', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-idle-'));
    try {
      const olderSecs = Math.floor(Date.parse('2026-12-15T08:00:00.000Z') / 1000);
      const newerSecs = Math.floor(Date.parse('2026-12-15T10:30:00.000Z') / 1000);
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
        orcaMode: undefined,
        orcaEnvironment: undefined,
        orcaRepoId: undefined,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0git\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
        };
      });

      const monitor = new FactoryMonitor(
        () => [project],
        () => {}
      );
      monitor.setAutoRefresh(false);
      monitor.setBenriSessionsProvider(async () => ({
        ok: true,
        agents: [
          {
            sessionId: 'benri-agent-older',
            source: 'benri',
            kind: 'chat',
            agentType: 'claude',
            state: 'done',
            title: 'Older run',
            worktreeId: null,
            worktreePath: dir,
            terminalHandle: null,
            paneKey: null,
            lastPrompt: null,
            lastReply: 'Old reply',
            updatedAt: olderSecs,
          },
          {
            sessionId: 'benri-agent-newer',
            source: 'benri',
            kind: 'chat',
            agentType: 'codex',
            state: 'done',
            title: 'Newer run',
            worktreeId: null,
            worktreePath: dir,
            terminalHandle: null,
            paneKey: null,
            lastPrompt: null,
            lastReply: 'New reply',
            updatedAt: newerSecs,
          },
        ],
        terminals: [],
      }));

      const snapshot = await monitor.pollProject(project, true);
      expect(snapshot.workspaces[0].lastActivityAt).toBe('2026-12-15T10:30:00.000Z');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('extracts Orca agent updatedAt timestamps and formats multi-hour idle durations cleanly', () => {
    const updatedAtMs = Date.parse('2026-12-15T09:15:00.000Z');
    const parsed = parseOrcaSnapshot(
      {
        binaryUsed: 'orca',
        statusRaw: JSON.stringify({ ok: true, result: { running: true } }),
        psRaw: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                worktreeId: 'r::/repo/wt',
                repoId: 'r',
                path: '/repo/wt',
                branch: 'ex-104',
                isMainWorktree: true,
                lastActivityAt: updatedAtMs - 60_000,
                agents: [
                  {
                    orcaSessionId: 'sess-1',
                    kind: 'chat',
                    agentType: 'codex',
                    state: 'done',
                    updatedAt: updatedAtMs,
                  },
                ],
              },
            ],
          },
        }),
        worktreesRaw: JSON.stringify({ ok: true, result: { worktrees: [] } }),
        terminalsRaw: JSON.stringify({ ok: true, result: { terminals: [] } }),
        agentsRaw: JSON.stringify({ ok: true, result: { agents: [] } }),
        portsRaw: JSON.stringify({ ok: true, result: { ports: [] } }),
      },
      []
    );

    expect(parsed.workspaces).toHaveLength(1);
    expect(parsed.workspaces[0].isMainWorktree).toBe(true);
    expect(parsed.workspaces[0].agents[0].updatedAt).toBe(updatedAtMs / 1000);
    expect(parsed.workspaces[0].lastActivityAt).toBe(new Date(updatedAtMs - 60_000).toISOString());

    const gitWorktrees = parseGitWorktrees(
      'worktree /repo\0HEAD abc\0branch refs/heads/main\0\0worktree /repo-wt/ex-1\0HEAD def\0branch refs/heads/ex-1\0\0',
      '/repo'
    );
    expect(gitWorktrees.map((w) => [w.path, w.isMainWorktree])).toEqual([
      ['/repo', true],
      ['/repo-wt/ex-1', false],
    ]);

    expect(formatIdleDuration(39)).toBe('39m');
    expect(formatIdleDuration(120)).toBe('2h');
    expect(formatIdleDuration(135)).toBe('2h 15m');
    expect(formatIdleDuration(2880)).toBe('2d');
    expect(formatIdleDuration(3120)).toBe('2d 4h');
  });

  it('creates Orca terminals and Orca workspace agents (chat and terminal surfaces) via Orca CLI', async () => {
    expect(
      orcaWorktreeSelector({ id: 'r::/work/ex-110', kind: 'worktree', path: '/work/ex-110' })
    ).toBe('id:r::/work/ex-110');
    expect(orcaWorktreeSelector({ id: 'folder-1', kind: 'folder', path: '/tmp/notes' })).toBe(
      'folder:folder-1'
    );
    expect(
      orcaWorktreeSelector({ id: 'git:/work/ex-110', kind: 'git-worktree', path: '/work/ex-110' })
    ).toBe('path:/work/ex-110');

    const local = spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args[0] === 'terminal' && args[1] === 'create') {
        return okJson({
          terminal: {
            handle: 'term_abc',
            title: 'Dev server',
            status: 'running',
            cwd: '/work/ex-110',
          },
        });
      }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('claude')) {
        return okJson({
          outcome: { kind: 'structured', handle: 'orca_session_id:sess-777' },
          prompt: { outcome: 'journaled' },
        });
      }
      if (args[0] === 'agent' && args[1] === 'launch' && args.includes('omp')) {
        return okJson({
          outcome: { kind: 'terminal', handle: 'term_omp_1' },
        });
      }
      throw new Error(`Unexpected call: ${args.join(' ')}`);
    });

    const termRes = await createOrcaTerminal(baseProject, worktree, {
      title: 'Dev server',
      command: 'pnpm dev',
    });
    expect(termRes).toMatchObject({
      ok: true,
      terminal: { handle: 'term_abc', source: 'orca', title: 'Dev server', status: 'running' },
    });
    expect(local.mock.calls[0][1]).toEqual([
      'terminal',
      'create',
      '--worktree',
      'id:r::/work/ex-110',
      '--title',
      'Dev server',
      '--command',
      'pnpm dev',
      '--environment',
      'Paired host',
      '--json',
    ]);

    const chatRes = await createOrcaWorkspaceAgent(baseProject, worktree, 'claude', 'Fix the bug');
    expect(chatRes).toMatchObject({
      ok: true,
      surface: 'chat',
      agent: { sessionId: 'sess-777', source: 'orca', agentType: 'claude', state: 'working' },
    });

    const tuiRes = await createOrcaWorkspaceAgent(baseProject, worktree, 'omp');
    expect(tuiRes).toMatchObject({
      ok: true,
      surface: 'terminal',
      terminal: { handle: 'term_omp_1', source: 'orca', agentIdentity: 'omp', status: 'running' },
    });
  });

  it('applies newly created Benri terminals and agents to the live snapshot immediately', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-apply-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
        orcaMode: undefined,
        orcaEnvironment: undefined,
        orcaRepoId: undefined,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0git\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
        };
      });

      const updates: ProjectSnapshot[] = [];
      const monitor = new FactoryMonitor(
        () => [project],
        (snap) => updates.push(snap)
      );
      monitor.setAutoRefresh(false);
      await monitor.pollProject(project, true);

      const wsId = `git:${dir}`;
      monitor.applyWorkspaceTerminal(project, {
        handle: 'benri-term-live0001',
        source: 'benri',
        worktreeId: wsId,
        worktreePath: dir,
        title: 'test',
        paneTitle: null,
        tabTitle: null,
        status: 'running',
        agentIdentity: null,
        agentState: null,
        agentSessionId: null,
        lastPrompt: null,
        lastReply: null,
        preview: null,
        cwd: dir,
        command: 'l',
        tabId: null,
        leafId: null,
      });

      monitor.applyWorkspaceAgent(project, {
        sessionId: 'benri-agent-live0001',
        source: 'benri',
        kind: 'chat',
        agentType: 'claude',
        state: 'working',
        title: 'Quick fix',
        worktreeId: wsId,
        worktreePath: dir,
        terminalHandle: null,
        paneKey: null,
        lastPrompt: 'Check tests',
        lastReply: null,
      });

      const latest = monitor.getAllSnapshots()[project.id];
      expect(latest.workspaces[0].terminals.map((t) => t.handle)).toContain('benri-term-live0001');
      expect(latest.workspaces[0].agents.map((a) => a.sessionId)).toContain('benri-agent-live0001');
      expect(updates.length).toBeGreaterThanOrEqual(3);

      monitor.removeWorkspaceTerminal(project, 'benri-term-live0001');
      expect(monitor.getAllSnapshots()[project.id].workspaces[0].terminals).toHaveLength(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('hides archived Benri terminals from workspace cards and closes Orca terminals via CLI', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-arch-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
        orcaMode: undefined,
        orcaEnvironment: undefined,
        orcaRepoId: undefined,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0git\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
        };
      });

      const monitor = new FactoryMonitor(
        () => [project],
        () => {}
      );
      monitor.setAutoRefresh(false);
      monitor.setBenriSessionsProvider(async () => ({
        ok: true,
        agents: [],
        terminals: [
          {
            handle: 'benri-term-active01',
            source: 'benri',
            archived: false,
            worktreeId: null,
            worktreePath: dir,
            title: 'active',
            paneTitle: null,
            tabTitle: null,
            status: 'running',
            agentIdentity: null,
            agentState: null,
            agentSessionId: null,
            lastPrompt: null,
            lastReply: null,
            preview: null,
            cwd: dir,
            command: null,
            tabId: null,
            leafId: null,
          },
          {
            handle: 'benri-term-archived01',
            source: 'benri',
            archived: true,
            worktreeId: null,
            worktreePath: dir,
            title: 'archived',
            paneTitle: null,
            tabTitle: null,
            status: 'exited',
            agentIdentity: null,
            agentState: null,
            agentSessionId: null,
            lastPrompt: null,
            lastReply: null,
            preview: null,
            cwd: dir,
            command: null,
            tabId: null,
            leafId: null,
          },
        ],
      }));

      const snapshot = await monitor.pollProject(project, true);
      expect(snapshot.workspaces[0].terminals.map((t) => t.handle)).toEqual([
        'benri-term-active01',
      ]);

      const local = spyOn(ssh, 'execLocal').mockResolvedValue(okJson({ closed: true }));
      const closeRes = await closeOrcaTerminal(baseProject, 'term_abc');
      expect(closeRes).toEqual({ ok: true });
      expect(local.mock.calls[0][1]).toEqual([
        'terminal',
        'close',
        '--terminal',
        'term_abc',
        '--environment',
        'Paired host',
        '--json',
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
