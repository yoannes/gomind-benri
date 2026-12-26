import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import { FactoryMonitor } from '../electron/services/monitor';
import { applyLiveSessions, type BenriSessions } from '../electron/services/session-merge';
import * as ssh from '../electron/services/ssh';
import type { AutopilotRunInfo } from '../src/shared/autopilot';
import type { AgentInfo, ProjectConfig, ProjectSnapshot, TerminalInfo } from '../src/shared/types';

const MAIN = '/demo/main';
const FEATURE = '/demo/feature';

function agent(sessionId: string, patch: Partial<AgentInfo> = {}): AgentInfo {
  return {
    sessionId,
    source: 'benri',
    kind: 'chat',
    agentType: 'claude',
    state: 'idle',
    title: sessionId,
    worktreeId: null,
    worktreePath: FEATURE,
    terminalHandle: null,
    paneKey: null,
    lastPrompt: null,
    lastReply: null,
    ...patch,
  };
}

function terminal(handle: string, patch: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    handle,
    source: 'benri',
    worktreeId: null,
    worktreePath: FEATURE,
    title: handle,
    paneTitle: null,
    tabTitle: null,
    status: 'running',
    agentIdentity: null,
    agentState: null,
    agentSessionId: null,
    lastPrompt: null,
    lastReply: null,
    preview: null,
    cwd: FEATURE,
    command: '/bin/sh',
    tabId: null,
    leafId: null,
    ...patch,
  };
}

function run(runId: string, patch: Partial<AutopilotRunInfo> = {}): AutopilotRunInfo {
  return {
    runId,
    flowId: 'review',
    flowName: 'Review',
    worktreePath: FEATURE,
    ownerUserId: null,
    readOnly: false,
    archived: false,
    status: 'running',
    currentStepIndex: 0,
    context: null,
    error: null,
    steps: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function snapshot(): ProjectSnapshot {
  const workspaces = parseGitWorktrees(
    `worktree ${MAIN}\0branch refs/heads/main\0\0worktree ${FEATURE}\0branch refs/heads/feature\0\0`,
    MAIN
  );
  const feature = workspaces[1];
  feature.agents = [
    agent('cli-1', { source: undefined, kind: 'cli', worktreeId: feature.id }),
    agent('benri-agent-old', { state: 'working', worktreeId: feature.id }),
  ];
  feature.terminals = [terminal('benri-term-old', { worktreeId: feature.id })];
  const oldRun = run('run-old', { worktreeId: feature.id });
  feature.autopilot = oldRun;
  return {
    projectId: 'demo',
    fetchedAt: '',
    durationMs: 10,
    connected: true,
    connectionError: null,
    overallHealth: 'healthy',
    host: null,
    containerRuntime: { available: false, runtime: null, error: null },
    containers: [],
    projectContainerIds: null,
    workspaces,
    autopilotRuns: [oldRun],
    orphanTerminals: [terminal('benri-term-gone', { worktreePath: '/elsewhere' })],
    allPorts: [],
    warnings: [],
  };
}

const ids = (items: Array<{ sessionId?: string | null; handle?: string }>) =>
  items.map((item) => item.sessionId ?? item.handle);

describe('applyLiveSessions', () => {
  it('replaces Benri sessions and Autopilot runs and keeps CLI agents', () => {
    const current = snapshot();
    const next = applyLiveSessions(
      current,
      {
        ok: true,
        agents: [
          agent('benri-agent-new', { state: 'working' }),
          agent('benri-agent-archived', { archived: true }),
        ],
        terminals: [
          terminal('benri-term-new'),
          terminal('benri-term-orphan', { worktreePath: '/x' }),
        ],
      },
      { ok: true, runs: [run('run-new', { currentStepIndex: 1, updatedAt: 2 })] }
    );
    const feature = next?.workspaces[1];
    expect(ids(feature?.agents ?? [])).toEqual(['cli-1', 'benri-agent-new']);
    expect(feature?.agents[1].worktreeId).toBe(feature?.id ?? '');
    expect(ids(feature?.terminals ?? [])).toEqual(['benri-term-new']);
    expect(ids(next?.orphanTerminals ?? [])).toEqual(['benri-term-orphan']);
    expect(feature?.autopilot?.runId).toBe('run-new');
    expect(next?.autopilotRuns?.map((item) => item.runId)).toEqual(['run-new']);
    // The input snapshot stays untouched for renderers still holding it.
    expect(ids(current.workspaces[1].agents)).toEqual(['cli-1', 'benri-agent-old']);
  });

  it('keeps the previous value of a listing that failed', () => {
    const current = snapshot();
    const failed = { ok: false, agents: [], terminals: [] };
    const next = applyLiveSessions(current, failed, { ok: true, runs: [] });
    expect(ids(next?.workspaces[1].agents ?? [])).toEqual(['cli-1', 'benri-agent-old']);
    expect(next?.workspaces[1].autopilot).toBeNull();
    expect(next?.autopilotRuns).toEqual([]);
    expect(applyLiveSessions(current, failed, { ok: false, runs: [] })).toBeNull();
  });

  it('reports no change when only terminal output, timestamps or order moved', () => {
    const current = snapshot();
    const same = {
      ok: true,
      agents: [agent('benri-agent-old', { state: 'working' })],
      terminals: [
        terminal('benri-term-old', { preview: 'new output', updatedAt: 9 }),
        terminal('benri-term-gone', { worktreePath: '/elsewhere' }),
      ],
    };
    const runs = { ok: true, runs: [run('run-old')] };
    expect(applyLiveSessions(current, same, runs)).toBeNull();
    const finished = { ...same, agents: [agent('benri-agent-old', { state: 'done' })] };
    expect(applyLiveSessions(current, finished, runs)?.workspaces[1].agents[1].state).toBe('done');

    const two = { ...same, terminals: [terminal('benri-term-a'), terminal('benri-term-b')] };
    const listed = applyLiveSessions(current, two, runs);
    if (!listed) throw new Error('expected the new terminals to be applied');
    const reordered = {
      ...same,
      terminals: [terminal('benri-term-b', { updatedAt: 5 }), terminal('benri-term-a')],
    };
    expect(applyLiveSessions(listed, reordered, runs)).toBeNull();
  });
});

describe('FactoryMonitor live session refresh', () => {
  afterEach(() => {
    jest.useRealTimers();
    mock.restore();
  });

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it('keeps shared data private before authentication and discards a poll from a revoked grant', async () => {
    const project: ProjectConfig = {
      id: 'demo',
      name: 'Demo',
      connectionType: 'tailscale',
      serverAddress: 'example.test',
      repositoryPath: MAIN,
      sharedRelay: { gitName: 'Demo', gitEmail: 'demo@example.test', editor: '', timezone: '' },
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: 'v1',
    };
    const status = {
      version: null,
      sha256Short: null,
      installAction: null,
      error: null,
      connectedAt: null,
    };
    const updates: ProjectSnapshot[] = [];
    const monitor = new FactoryMonitor(
      () => [project],
      (next) => updates.push(next)
    );
    monitor.setAutoRefresh(false);
    const transport = spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => ({
      ok: true,
      exitCode: 0,
      stderr: '',
      durationMs: 1,
      error: null,
      stdout: script.includes('___BENRI_HOST___')
        ? '___BENRI_RUNTIME___\nnone\n'
        : `${MAIN}\0worktree ${MAIN}\0branch refs/heads/main\0\0`,
    }));
    monitor.applyRelayStatus(project.id, { ...status, state: 'connecting' });
    await monitor.refreshAll();
    expect(transport).not.toHaveBeenCalled();
    expect(monitor.getAllSnapshots().demo.overallHealth).toBe('loading');
    const denied = { ...status, state: 'error' as const, error: 'Access denied' };
    monitor.applyRelayStatus(project.id, denied);
    expect(updates.at(-1)).toMatchObject({ connectionError: denied.error, connected: false });

    let finish: (sessions: BenriSessions) => void = () => {};
    monitor.setBenriSessionsProvider(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    monitor.applyRelayStatus(project.id, {
      ...status,
      state: 'connected',
      sharedOwner: 'ssh-1001',
    });
    const pending = monitor.pollProject(project);
    await flush();
    monitor.applyRelayStatus(project.id, denied);
    monitor.applyRelayHostContainers(project.id, {
      reason: 'poll',
      host: null,
      containers: [],
      containerRuntime: { available: true, runtime: 'docker', error: null },
    });
    finish({
      ok: true,
      agents: [agent('old', { worktreePath: MAIN, projectChat: true })],
      terminals: [],
    });
    expect((await pending).connected).toBe(false);
    expect(updates.every((update) => !update.connected)).toBe(true);
    expect(monitor.getAllSnapshots().demo).toMatchObject({
      relay: denied,
      workspaces: [],
      projectChats: [],
      overallHealth: 'offline',
    });

    monitor.setBenriSessionsProvider(async () => ({ ok: true, agents: [], terminals: [] }));
    monitor.applyRelayStatus(project.id, {
      ...status,
      state: 'connected',
      sharedOwner: 'ssh-1002',
    });
    await flush();
    expect(updates.at(-1)?.workspaces.map((workspace) => workspace.path)).toEqual([MAIN]);
    expect(updates.at(-1)?.projectChats).toEqual([]);
  });

  it('drops a listing that finishes after a launch, applies the next and stops when paused', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-live-'));
    try {
      const project: ProjectConfig = {
        id: 'p',
        name: 'Demo',
        connectionType: 'ssh',
        serverAddress: 'example.test',
        repositoryPath: dir,
        pollIntervalSec: 30,
        createdAt: '',
        updatedAt: 'v1',
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => ({
        ok: true,
        exitCode: 0,
        stderr: '',
        durationMs: 1,
        error: null,
        stdout: script.includes('___BENRI_HOST___')
          ? '___BENRI_RUNTIME___\nnone\n'
          : `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
      }));
      const listing = (...agents: AgentInfo[]): BenriSessions => ({
        ok: true,
        agents,
        terminals: [],
      });
      let provide = async () => listing();
      let calls = 0;
      const monitor = new FactoryMonitor(
        () => [project],
        () => {}
      );
      monitor.setAutoRefresh(false);
      monitor.setBenriSessionsProvider(() => {
        calls++;
        return provide();
      });
      monitor.applyRelayStatus(project.id, {
        state: 'connected',
        version: null,
        sha256Short: null,
        installAction: null,
        error: null,
        connectedAt: null,
      });
      await monitor.pollProject(project, true);
      const agentsNow = () =>
        (monitor.getAllSnapshots()[project.id]?.workspaces[0]?.agents ?? []).map(
          (item) => `${item.sessionId}:${item.state}`
        );

      jest.useFakeTimers();
      monitor.setAutoRefresh(true);
      let finishStale: (value: BenriSessions) => void = () => {};
      provide = () =>
        new Promise((resolve) => {
          finishStale = resolve;
        });
      jest.advanceTimersByTime(2_000);
      const launched = agent('benri-agent-launched', { worktreePath: dir, state: 'working' });
      monitor.applyWorkspaceAgent(project, { ...launched, worktreeId: `git:${dir}` });
      finishStale(listing(agent('benri-agent-stale', { worktreePath: dir })));
      await flush();
      expect(agentsNow()).toEqual(['benri-agent-launched:working']);

      provide = async () => listing({ ...launched, state: 'done' });
      jest.advanceTimersByTime(2_000);
      await flush();
      expect(agentsNow()).toEqual(['benri-agent-launched:done']);

      monitor.setAutoRefresh(false);
      const callsWhenPaused = calls;
      jest.advanceTimersByTime(10_000);
      await flush();
      expect(calls).toBe(callsWhenPaused);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not let an in-flight poll resurrect an agent removed meanwhile', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-poll-close-'));
    try {
      const project: ProjectConfig = {
        id: 'p',
        name: 'Demo',
        connectionType: 'ssh',
        serverAddress: 'example.test',
        repositoryPath: dir,
        pollIntervalSec: 30,
        createdAt: '',
        updatedAt: 'v1',
      };
      spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => ({
        ok: true,
        exitCode: 0,
        stderr: '',
        durationMs: 1,
        error: null,
        stdout: script.includes('___BENRI_HOST___')
          ? '___BENRI_RUNTIME___\nnone\n'
          : `${dir}\0worktree ${dir}\0HEAD abc123\0branch refs/heads/main\0\0`,
      }));
      const kept = agent('benri-agent-keep', { worktreePath: dir, state: 'done', owned: true });
      const closed = agent('benri-agent-close', { worktreePath: dir, state: 'done', owned: true });
      let provide: () => Promise<BenriSessions> = async () => ({
        ok: true,
        agents: [kept, closed],
        terminals: [],
      });
      const monitor = new FactoryMonitor(
        () => [project],
        () => {}
      );
      monitor.setAutoRefresh(false);
      monitor.setBenriSessionsProvider(() => provide());
      await monitor.pollProject(project, true);

      let finishStalePoll: (value: BenriSessions) => void = () => {};
      provide = () =>
        new Promise((resolve) => {
          finishStalePoll = resolve;
        });
      const stalePoll = monitor.pollProject(project);
      await flush();
      monitor.removeWorkspaceAgent(project, 'benri-agent-close');
      finishStalePoll({ ok: true, agents: [kept, closed], terminals: [] });
      await stalePoll;
      expect(
        (monitor.getAllSnapshots()[project.id]?.workspaces[0]?.agents ?? []).map((a) => a.sessionId)
      ).toEqual(['benri-agent-keep']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
