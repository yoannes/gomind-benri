import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GomindAuthService } from '../electron/services/gomind-auth';
import { GomindTasksService } from '../electron/services/gomind-tasks';
import { FactoryMonitor } from '../electron/services/monitor';
import { projectSnapshotScopeKey, SnapshotCache } from '../electron/services/snapshot-cache';
import * as ssh from '../electron/services/ssh';
import type {
  GomindAuthStatus,
  ProjectConfig,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  RelayStatus,
} from '../src/shared/types';
import { parseWorkflowYaml } from '../src/shared/workflow';

const MAIN = '/demo/main';

function makeProject(patch: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    id: 'proj-1',
    name: 'Demo',
    connectionType: 'ssh',
    serverAddress: 'example.test',
    repositoryPath: MAIN,
    pollIntervalSec: 30,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...patch,
  };
}

function makeSnapshot(projectId = 'proj-1'): ProjectSnapshot {
  return {
    projectId,
    fetchedAt: '2026-12-30T10:00:00.000Z',
    durationMs: 42,
    connected: true,
    connectionError: null,
    overallHealth: 'healthy',
    relay: {
      state: 'connected',
      version: '2.9.0',
      sha256Short: 'abcdef12',
      installAction: null,
      error: null,
      connectedAt: '2026-12-30T09:59:00.000Z',
    },
    host: {
      hostname: 'build-box',
      os: 'Linux',
      uptimeText: '1d',
      loadAvg: '0.1',
      memUsedMb: 1024,
      memTotalMb: 4096,
      memPercent: 25,
      diskPath: MAIN,
      diskDevice: '/dev/sda1',
      diskMount: '/',
      diskUsedPercent: 40,
      diskSummary: '40G / 100G',
    },
    containerRuntime: { available: true, runtime: 'docker', error: null },
    containers: [
      {
        id: 'c1',
        shortId: 'c1',
        name: 'web',
        image: 'node:22',
        state: 'running',
        statusText: 'Up 1h',
        health: 'healthy',
        runningFor: '1h',
        ports: '3000',
        cpuPercent: 1,
        cpuText: '1%',
        memUsageText: '100MiB',
        memPercent: 2,
        netIo: '0B / 0B',
        blockIo: '0B / 0B',
        pids: 5,
        restartCount: 0,
        oomKilled: false,
        mounts: [],
        labels: {},
        runtime: 'docker',
      },
    ],
    projectContainerIds: ['c1'],
    gitWorktrees: { error: null },
    workspaces: [
      {
        id: `git:${MAIN}`,
        name: 'main',
        kind: 'git-worktree',
        repoId: MAIN,
        repoName: 'main',
        branch: 'main',
        path: MAIN,
        host: null,
        workspaceStatus: null,
        comment: null,
        unread: false,
        prNumber: null,
        issueRef: null,
        isActive: true,
        isMainWorktree: true,
        terminals: [],
        agents: [],
        ports: [],
        linkedContainerIds: ['c1'],
      },
    ],
    autopilotRuns: [],
    projectChats: [],
    orphanTerminals: [],
    allPorts: [],
    warnings: [],
  };
}

function makeRelayStatus(patch: Partial<RelayStatus> = {}): RelayStatus {
  return {
    state: 'connected',
    version: '2.9.0',
    sha256Short: 'abcdef12',
    installAction: null,
    error: null,
    connectedAt: '2026-12-30T10:00:00.000Z',
    ...patch,
  };
}

function makeWorkflow() {
  const parsed = parseWorkflowYaml(
    `version: 1
gomind:
  collection: work
  indexSubject: work:index
  entityType: task
  taskIdPattern: "WORK-\\\\d+"
  fields:
    title: { predicate: title }
    status: { predicate: status }
  statuses:
    queued: [Todo]
    active: [In Progress]
    review: [Review]
    done: [Done]
`
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.config;
}

describe('SnapshotCache storage invariants', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benri-snap-cache-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    mock.restore();
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists sanitized snapshots with 0600 permissions and hydrates them as stale', () => {
    const dir = tempDir();
    const project = makeProject();
    const scope = projectSnapshotScopeKey(project, 'user-a');
    const cache = new SnapshotCache(dir, 50);

    cache.saveProjectSnapshot(project.id, scope, makeSnapshot(project.id));
    cache.flush();

    const filePath = path.join(
      dir,
      'snapshot-cache',
      `${crypto.createHash('sha256').update(project.id).digest('hex')}.snapshot.json`
    );
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);

    const reloaded = new SnapshotCache(dir, 50);
    const hydrated = reloaded.loadProjectSnapshot(project.id, scope);
    expect(hydrated).not.toBeNull();
    expect(hydrated).toMatchObject({
      projectId: project.id,
      fetchedAt: '2026-12-30T10:00:00.000Z',
      connected: false,
      stale: true,
      overallHealth: 'loading',
      relay: null,
      connectionError: null,
    });
    expect(hydrated?.workspaces).toHaveLength(1);
    expect(hydrated?.containers).toHaveLength(1);

    // Different owner or target does not read the cached snapshot.
    expect(
      reloaded.loadProjectSnapshot(project.id, projectSnapshotScopeKey(project, 'user-b'))
    ).toBeNull();
    expect(
      reloaded.loadProjectSnapshot(
        project.id,
        projectSnapshotScopeKey(makeProject({ serverAddress: 'other.test' }), 'user-a')
      )
    ).toBeNull();
  });

  it('rejects corrupt JSON, symlinks, and unsupported versions without clobbering newer files', () => {
    const dir = tempDir();
    const cacheDir = path.join(dir, 'snapshot-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const project = makeProject();
    const scope = projectSnapshotScopeKey(project, null);
    const hash = crypto.createHash('sha256').update(project.id).digest('hex');
    const snapFile = path.join(cacheDir, `${hash}.snapshot.json`);

    fs.writeFileSync(snapFile, '{not-json', 'utf8');
    expect(new SnapshotCache(dir, 0).loadProjectSnapshot(project.id, scope)).toBeNull();

    const outside = path.join(dir, 'outside.json');
    fs.writeFileSync(outside, '{}', 'utf8');
    fs.rmSync(snapFile);
    fs.symlinkSync(outside, snapFile);
    expect(new SnapshotCache(dir, 0).loadProjectSnapshot(project.id, scope)).toBeNull();
    fs.rmSync(snapFile);

    const futurePayload = JSON.stringify({
      version: 99,
      projectId: project.id,
      scopeHash: crypto.createHash('sha256').update(scope).digest('hex'),
      data: makeSnapshot(project.id),
    });
    fs.writeFileSync(snapFile, futurePayload, 'utf8');
    const cache = new SnapshotCache(dir, 0);
    expect(cache.loadProjectSnapshot(project.id, scope)).toBeNull();
    cache.saveProjectSnapshot(project.id, scope, makeSnapshot(project.id));
    cache.flush();
    expect(fs.readFileSync(snapFile, 'utf8')).toBe(futurePayload);
  });

  it('prunes cache files for deleted projects', () => {
    const dir = tempDir();
    const cache = new SnapshotCache(dir, 0);
    const p1 = makeProject({ id: 'keep' });
    const p2 = makeProject({ id: 'remove' });
    cache.saveProjectSnapshot(p1.id, projectSnapshotScopeKey(p1, null), makeSnapshot(p1.id));
    cache.saveProjectSnapshot(p2.id, projectSnapshotScopeKey(p2, null), makeSnapshot(p2.id));
    cache.flush();

    cache.prune([p1.id]);
    expect(cache.loadProjectSnapshot(p1.id, projectSnapshotScopeKey(p1, null))).not.toBeNull();
    expect(cache.loadProjectSnapshot(p2.id, projectSnapshotScopeKey(p2, null))).toBeNull();
  });

  it('cancels pending writes on delete and skips oversized payloads', async () => {
    const dir = tempDir();
    const cache = new SnapshotCache(dir, 25);
    const project = makeProject({ id: 'racy' });
    const scope = projectSnapshotScopeKey(project, null);

    cache.saveProjectSnapshot(project.id, scope, makeSnapshot(project.id));
    cache.deleteProjectSnapshot(project.id);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(cache.loadProjectSnapshot(project.id, scope)).toBeNull();

    const huge = makeSnapshot(project.id);
    huge.warnings = ['x'.repeat(5 * 1024 * 1024)];
    cache.saveProjectSnapshot(project.id, scope, huge);
    cache.flush();
    expect(cache.loadProjectSnapshot(project.id, scope)).toBeNull();
  });
});

describe('FactoryMonitor stale-on-disconnect and disk hydration', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benri-mon-cache-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    mock.restore();
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves previous workspaces on poll failure and hydrates personal projects across restart', async () => {
    const dir = tempDir();
    const project = makeProject();
    let online = true;
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
      if (!online) {
        return {
          ok: false,
          exitCode: 255,
          stderr: 'Connection timed out',
          durationMs: 5,
          error: 'Connection timed out',
          stdout: '',
        };
      }
      return {
        ok: true,
        exitCode: 0,
        stderr: '',
        durationMs: 1,
        error: null,
        stdout: script.includes('___BENRI_HOST___')
          ? '___BENRI_HOST___\nHOSTNAME=build-box\nOS=Linux\n___BENRI_RUNTIME___\nnone\n'
          : `${MAIN}\0worktree ${MAIN}\0branch refs/heads/main\0\0`,
      };
    });

    const cache1 = new SnapshotCache(dir, 50);
    const monitor1 = new FactoryMonitor(
      () => [project],
      () => {},
      undefined,
      { cache: cache1, getOwnerUserId: () => 'user-a' }
    );
    monitor1.setAutoRefresh(false);

    const live = await monitor1.pollProject(project, true);
    expect(live.connected).toBe(true);
    expect(live.stale).toBeUndefined();
    expect(live.workspaces.map((ws) => ws.path)).toEqual([MAIN]);

    // Drop the connection: next poll keeps previous workspaces and fetchedAt marked stale.
    online = false;
    const dropped = await monitor1.pollProject(project, true);
    expect(dropped.connected).toBe(false);
    expect(dropped.stale).toBe(true);
    expect(dropped.overallHealth).toBe('offline');
    expect(dropped.fetchedAt).toBe(live.fetchedAt);
    expect(dropped.workspaces.map((ws) => ws.path)).toEqual([MAIN]);
    expect(dropped.host?.hostname).toBe('build-box');
    monitor1.stop();

    // Restart with a fresh monitor and cache instance: hydrates immediately before any poll.
    const cache2 = new SnapshotCache(dir, 50);
    const monitor2 = new FactoryMonitor(
      () => [project],
      () => {},
      undefined,
      { cache: cache2, getOwnerUserId: () => 'user-a' }
    );
    monitor2.setAutoRefresh(false);
    monitor2.hydrateFromCache();

    const hydrated = monitor2.getAllSnapshots()[project.id];
    expect(hydrated).toMatchObject({
      connected: false,
      stale: true,
      overallHealth: 'loading',
      fetchedAt: live.fetchedAt,
    });
    expect(hydrated?.workspaces.map((ws) => ws.path)).toEqual([MAIN]);

    // Switching owner clears stale data and disk cache.
    let currentOwner: string | null = 'user-a';
    const monitor3 = new FactoryMonitor(
      () => [project],
      () => {},
      undefined,
      { cache: cache2, getOwnerUserId: () => currentOwner }
    );
    monitor3.setAutoRefresh(false);
    monitor3.hydrateFromCache();
    expect(monitor3.getAllSnapshots()[project.id]?.workspaces).toHaveLength(1);
    currentOwner = 'user-b';
    monitor3.onProjectOwnerChanged(project.id);
    expect(monitor3.getAllSnapshots()[project.id]).toBeUndefined();
    expect(
      cache2.loadProjectSnapshot(project.id, projectSnapshotScopeKey(project, 'user-a'))
    ).toBeNull();
  });

  it('keeps shared project data across transient reconnects, never persists to disk, and wipes on access denial or owner switch', async () => {
    const dir = tempDir();
    const project = makeProject({
      sharedRelay: { gitName: 'Demo', gitEmail: 'demo@example.test', editor: '', timezone: '' },
    });
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => ({
      ok: true,
      exitCode: 0,
      stderr: '',
      durationMs: 1,
      error: null,
      stdout: script.includes('___BENRI_HOST___')
        ? '___BENRI_HOST___\nHOSTNAME=shared-box\nOS=Linux\n___BENRI_RUNTIME___\nnone\n'
        : `${MAIN}\0worktree ${MAIN}\0branch refs/heads/main\0\0`,
    }));

    const cache = new SnapshotCache(dir, 0);
    const monitor = new FactoryMonitor(
      () => [project],
      () => {},
      undefined,
      { cache }
    );
    monitor.setAutoRefresh(false);

    monitor.applyRelayStatus(project.id, makeRelayStatus({ sharedOwner: 'ssh-1001' }));
    const live = await monitor.pollProject(project, true);
    expect(live.connected).toBe(true);
    expect(live.workspaces.map((ws) => ws.path)).toEqual([MAIN]);
    cache.flush();

    // Shared projects are never persisted to disk.
    expect(
      cache.loadProjectSnapshot(project.id, projectSnapshotScopeKey(project, null))
    ).toBeNull();

    // Transient SSH drop keeps previous workspaces as stale.
    monitor.applyRelayStatus(
      project.id,
      makeRelayStatus({
        state: 'reconnecting',
        sharedOwner: undefined,
        sharedFailure: 'ssh',
        error: 'SSH dropped',
      })
    );
    const reconnecting = monitor.getAllSnapshots()[project.id];
    expect(reconnecting).toMatchObject({
      connected: false,
      stale: true,
      overallHealth: 'offline',
    });
    expect(reconnecting?.workspaces.map((ws) => ws.path)).toEqual([MAIN]);

    // Access revocation wipes everything immediately.
    monitor.applyRelayStatus(
      project.id,
      makeRelayStatus({
        state: 'error',
        sharedOwner: undefined,
        sharedFailure: 'access',
        error: 'Access denied',
      })
    );
    const denied = monitor.getAllSnapshots()[project.id];
    expect(denied).toMatchObject({
      connected: false,
      overallHealth: 'offline',
      workspaces: [],
    });
    expect(denied?.stale).toBeUndefined();

    // Same-owner reconnect preserves stale data while polling; different owner wipes first.
    monitor.applyRelayStatus(project.id, makeRelayStatus({ sharedOwner: 'ssh-1001' }));
    await monitor.pollProject(project, true);
    monitor.applyRelayStatus(
      project.id,
      makeRelayStatus({
        state: 'reconnecting',
        sharedOwner: undefined,
        sharedFailure: 'ssh',
        error: 'SSH dropped',
      })
    );
    monitor.applyRelayStatus(project.id, makeRelayStatus({ sharedOwner: 'ssh-1001' }));
    expect(monitor.getAllSnapshots()[project.id]).toMatchObject({
      connected: false,
      stale: true,
      overallHealth: 'loading',
    });
    expect(monitor.getAllSnapshots()[project.id]?.workspaces.map((ws) => ws.path)).toEqual([MAIN]);

    await monitor.pollProject(project, true);
    monitor.applyRelayStatus(project.id, makeRelayStatus({ sharedOwner: 'ssh-1002' }));
    expect(monitor.getAllSnapshots()[project.id]).toMatchObject({
      connected: false,
      overallHealth: 'loading',
      workspaces: [],
    });
    expect(monitor.getAllSnapshots()[project.id]?.stale).toBeUndefined();
    await monitor.pollProject(project);
    monitor.stop();
  });

  it('invalidates cached state when project target changes or project is deleted', async () => {
    const dir = tempDir();
    let projects = [makeProject()];
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => ({
      ok: true,
      exitCode: 0,
      stderr: '',
      durationMs: 1,
      error: null,
      stdout: script.includes('___BENRI_HOST___')
        ? '___BENRI_HOST___\nHOSTNAME=build-box\nOS=Linux\n___BENRI_RUNTIME___\nnone\n'
        : `${MAIN}\0worktree ${MAIN}\0branch refs/heads/main\0\0`,
    }));

    const cache = new SnapshotCache(dir, 0);
    const monitor = new FactoryMonitor(
      () => projects,
      () => {},
      undefined,
      { cache }
    );
    monitor.setAutoRefresh(false);
    await monitor.pollProject(projects[0], true);
    cache.flush();

    const oldScope = projectSnapshotScopeKey(projects[0], null);
    expect(cache.loadProjectSnapshot(projects[0].id, oldScope)).not.toBeNull();

    // Changing serverAddress clears in-memory snapshot and removes old disk cache.
    projects = [
      makeProject({ serverAddress: 'new-host.test', updatedAt: '2026-12-02T00:00:00.000Z' }),
    ];
    monitor.syncSchedules();
    expect(monitor.getAllSnapshots()[projects[0].id]).toBeUndefined();
    expect(cache.loadProjectSnapshot(projects[0].id, oldScope)).toBeNull();

    // Repopulate and verify deletion clears both memory and disk even with autoRefresh off.
    await monitor.pollProject(projects[0], true);
    cache.flush();
    const newScope = projectSnapshotScopeKey(projects[0], null);
    expect(cache.loadProjectSnapshot(projects[0].id, newScope)).not.toBeNull();

    projects = [];
    monitor.syncSchedules();
    expect(monitor.getAllSnapshots()).toEqual({});
    expect(cache.loadProjectSnapshot('proj-1', newScope)).toBeNull();
  });
});

describe('GomindTasksService disk hydration', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benri-tasks-cache-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    mock.restore();
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hydrates cached tasks for the signed-in account and ignores cache when signed out', () => {
    const dir = tempDir();
    const project = makeProject({
      gomind: { mcpUrl: 'https://mcp.example.test', collection: 'work' },
    });
    const connectedAuth: GomindAuthStatus = {
      connected: true,
      sessionOnly: false,
      mcpUrl: 'https://mcp.example.test',
      collection: 'work',
      clientId: 'client-1',
      user: { id: 'user-a', email: 'a@example.test', name: 'Alice', orgId: null, orgName: null },
      expiresAt: null,
      hasRefreshToken: true,
      scopes: [],
      serverName: null,
      serverVersion: null,
      toolCount: null,
      tools: [],
      lastVerifiedAt: null,
      error: null,
    };
    const scopeKey = JSON.stringify([
      project.updatedAt,
      project.gomind,
      connectedAuth.connected,
      connectedAuth.mcpUrl,
      connectedAuth.clientId,
      connectedAuth.user?.id,
    ]);
    const cache = new SnapshotCache(dir, 0);
    const cachedTasks: ProjectTasksSnapshot = {
      projectId: project.id,
      collection: 'work',
      configured: true,
      config: makeWorkflow(),
      tasks: [
        {
          id: 'WORK-1',
          subject: 'task:WORK-1',
          title: 'Keep offline state',
          status: 'In Progress',
          lifecycle: 'active',
          assignee: 'Alice',
          priority: null,
          labels: [],
          prUrl: null,
          updatedAt: null,
          dependsOn: [],
          commentSubjects: [],
          latestComment: null,
        },
      ],
      fetchedAt: '2026-12-30T10:00:00.000Z',
      syncing: false,
      error: null,
    };
    cache.saveTasksSnapshot(project.id, scopeKey, cachedTasks);
    cache.flush();

    let authStatus = connectedAuth;
    const authStub = { getStatus: () => authStatus } as unknown as GomindAuthService;

    const tasksService = new GomindTasksService(
      () => [project],
      authStub,
      () => {},
      cache
    );
    tasksService.hydrateFromCache();
    const loaded = tasksService.getSnapshot(project);
    expect(loaded.stale).toBe(true);
    expect(loaded.tasks.map((t) => t.id)).toEqual(['WORK-1']);

    // When signed out, cached tasks are not hydrated.
    authStatus = { ...connectedAuth, connected: false, user: null };
    const signedOutService = new GomindTasksService(
      () => [project],
      authStub,
      () => {},
      cache
    );
    signedOutService.hydrateFromCache();
    expect(signedOutService.getSnapshot(project).tasks).toEqual([]);
  });

  it('keeps hydrated tasks when offline repo benri.yaml read fails on startup', async () => {
    const dir = tempDir();
    const project = makeProject({
      gomind: { mcpUrl: 'https://mcp.example.test', collection: 'work' },
    });
    const connectedAuth: GomindAuthStatus = {
      connected: true,
      sessionOnly: false,
      mcpUrl: 'https://mcp.example.test',
      collection: 'work',
      clientId: 'client-1',
      user: { id: 'user-a', email: 'a@example.test', name: 'Alice', orgId: null, orgName: null },
      expiresAt: null,
      hasRefreshToken: true,
      scopes: [],
      serverName: null,
      serverVersion: null,
      toolCount: null,
      tools: [],
      lastVerifiedAt: null,
      error: null,
    };
    const scopeKey = JSON.stringify([
      project.updatedAt,
      project.gomind,
      connectedAuth.connected,
      connectedAuth.mcpUrl,
      connectedAuth.clientId,
      connectedAuth.user?.id,
    ]);
    const cache = new SnapshotCache(dir, 0);
    cache.saveTasksSnapshot(project.id, scopeKey, {
      projectId: project.id,
      collection: 'work',
      configured: true,
      config: makeWorkflow(),
      tasks: [
        {
          id: 'WORK-7',
          subject: 'task:WORK-7',
          title: 'Survive offline boot',
          status: 'In Progress',
          lifecycle: 'active',
          assignee: 'Alice',
          priority: null,
          labels: [],
          prUrl: null,
          updatedAt: null,
          dependsOn: [],
          commentSubjects: [],
          latestComment: null,
        },
      ],
      fetchedAt: '2026-12-30T10:00:00.000Z',
      syncing: false,
      error: null,
    });
    cache.flush();

    spyOn(ssh, 'execRemote').mockResolvedValue({
      ok: false,
      exitCode: 255,
      stderr: 'Connection refused',
      durationMs: 5,
      error: 'Connection refused',
      stdout: '',
    });

    const authStub = { getStatus: () => connectedAuth } as unknown as GomindAuthService;
    const service = new GomindTasksService(
      () => [project],
      authStub,
      () => {},
      cache
    );
    service.setAutoRefresh(false);
    service.hydrateFromCache();

    const synced = await service.syncProject(project);
    expect(synced.configured).toBe(true);
    expect(synced.stale).toBe(true);
    expect(synced.tasks.map((task) => task.id)).toEqual(['WORK-7']);
    expect(synced.error).toContain('Connection refused');
  });
});
