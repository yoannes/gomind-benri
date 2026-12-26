import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor } from '../electron/services/monitor';
import {
  isBenriAgentId,
  isBenriTerminalHandle,
  RELAY_VERSION,
  selectedProjectAccounts,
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
  repositoryPath: '/demo',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: 'v1',
  workflowYaml: `${minimal}workspaceCreate:\n  skill:\n    default: start-task\n    agent: claude\n`,
};

const worktree = {
  id: 'git:/work/ex-110',
  repoId: null,
  name: 'EX-110',
  path: '/work/ex-110',
  branch: 'ex-110',
  kind: 'git-worktree' as const,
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
    expect(isBenriAgentId('external_session_123')).toBe(false);
    expect(isBenriTerminalHandle('benri-term-0123abcd')).toBe(true);
    expect(isBenriTerminalHandle('term-123')).toBe(false);

    const cargoToml = await fs.readFile(path.join(process.cwd(), 'relay/Cargo.toml'), 'utf8');
    expect(cargoToml).toContain(`version = "${RELAY_VERSION}"`);
  });

  it('launches detached agents through the relay and rejects stale runtime selections', async () => {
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
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
      if (script.includes('git worktree list --porcelain -z')) {
        return {
          ...okJson({}),
          stdout: '/demo\0worktree /work/ex-110\0HEAD abc123\0branch refs/heads/ex-110\0\0',
        };
      }
      return { ...okJson({}), stdout: '' };
    });
    await tasks.syncProject(baseProject);

    const startBenriAgent = mock(async () => ({
      ok: true as const,
      sessionId: 'benri-agent-a1b2c3d4',
    }));
    const applyWorkspaceAgent = mock(() => {});
    const pollProject = mock(async () => ({ workspaces: [worktree] }) as ProjectSnapshot);
    let relayConnected = true;
    const service = new TaskWorkspaceService(
      () => baseProject,
      tasks,
      {
        pollProject,
        applyCliAgent: mock(() => {}),
        applyWorkspaceAgent,
      },
      {
        listAccounts: mock(async () => ({
          ok: true,
          accounts: [],
          providers: {} as RelayAccountsListResult['providers'],
          error: null,
        })),
        isConnected: () => relayConnected,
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

    const rejected = await service.runSkill({
      projectId: 'p',
      taskId: 'EX-110',
      workspaceId: worktree.id,
      skill: JSON.parse(JSON.stringify({ ...skill, runtime: 'orca' })),
    });
    expect(rejected.ok).toBe(false);
    expect(startBenriAgent).toHaveBeenCalledTimes(1);
  });

  it('merges Benri-native agents and terminals into matching workspaces on poll', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-mon-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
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
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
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

  it('identifies the main checkout and formats multi-hour idle durations', () => {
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

  it('applies newly created Benri terminals and agents to the live snapshot immediately', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-apply-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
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

  it('hides archived Benri terminals from workspace cards', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-arch-'));
    try {
      const project: ProjectConfig = {
        ...baseProject,
        repositoryPath: dir,
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
        if (script.includes('___BENRI_HOST___')) {
          return { ...okJson({}), stdout: '___BENRI_RUNTIME___\nnone\n' };
        }
        return {
          ...okJson({}),
          stdout: `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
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
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('extracts trimmed selected provider accounts from project config', () => {
    expect(
      selectedProjectAccounts({
        claudeAccountId: ' claude-1 ',
        codexAccountId: '   ',
        antigravityAccountId: 'agy-next',
      })
    ).toEqual({
      claude: 'claude-1',
      antigravity: 'agy-next',
    });
    expect(selectedProjectAccounts({})).toEqual({});
  });
});
