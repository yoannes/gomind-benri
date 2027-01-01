import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildRemoveGitWorktreeScript,
  parseRemoveGitWorktreeResult,
  removeGitWorktree,
} from '../electron/services/git-worktrees';
import { FactoryMonitor } from '../electron/services/monitor';
import * as ssh from '../electron/services/ssh';
import { WorkspaceRemoveService } from '../electron/services/workspace-remove';
import type {
  AgentInfo,
  ProjectConfig,
  ProjectSnapshot,
  TerminalInfo,
  WorkspaceInfo,
  WorkspaceRemoveRequest,
} from '../src/shared/types';

const directories: string[] = [];

function okExec(stdout: string): ssh.ExecResult {
  return { ok: true, exitCode: 0, stderr: '', stdout, durationMs: 1, error: null };
}

const listed = okExec('/repos/demo\0worktree /work/ex-130\0branch refs/heads/ex-130\0\0');
const removed = okExec('___BENRI_WORKTREE_REMOVED___\n');

function mockRemoval(remove: () => Promise<ssh.ExecResult>, benriYaml = '') {
  spyOn(ssh, 'execRemote').mockImplementation(async (_, script) => {
    if (script.includes('git worktree list')) return listed;
    if (script.includes('benri.yaml')) return okExec(benriYaml);
    if (script.includes('git worktree remove')) return remove();
    throw new Error('Unexpected SSH command');
  });
}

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

async function createTempRepo(name = "Test's repo") {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'benri-rm-')));
  directories.push(parent);
  const root = path.join(parent, name);
  await fs.mkdir(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'initial');
  return { parent, root };
}

function makeWorkspace(overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    id: 'git:/work/ex-130',
    name: 'EX-130',
    kind: 'git-worktree',
    repoId: null,
    repoName: 'Demo',
    branch: 'ex-130',
    path: '/work/ex-130',
    host: null,
    workspaceStatus: null,
    comment: null,
    unread: false,
    prNumber: null,
    issueRef: null,
    isActive: false,
    isMainWorktree: false,
    terminals: [],
    agents: [],
    ports: [],
    linkedContainerIds: [],
    ...overrides,
  };
}

function makeSnapshot(
  projectId: string,
  workspaces: WorkspaceInfo[],
  overrides: Partial<ProjectSnapshot> = {}
): ProjectSnapshot {
  return {
    projectId,
    fetchedAt: new Date().toISOString(),
    durationMs: 5,
    connected: true,
    connectionError: null,
    overallHealth: 'healthy',
    host: null,
    containerRuntime: { available: true, runtime: 'docker', error: null },
    containers: [],
    projectContainerIds: null,
    gitWorktrees: { error: null },
    workspaces,
    orphanTerminals: [],
    allPorts: [],
    warnings: [],
    ...overrides,
  };
}

const project: ProjectConfig = {
  id: 'p1',
  name: 'Demo',
  connectionType: 'ssh',
  serverAddress: 'test-host',
  repositoryPath: '/repos/demo',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: 'v1',
};

afterEach(async () => {
  mock.restore();
  await Promise.all(
    directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('Git worktree removal in real temporary repositories', () => {
  function runViaLocalShell() {
    return spyOn(ssh, 'execRemote').mockImplementation(async (_host, script) =>
      ssh.execLocal('/bin/sh', ['-c', script])
    );
  }

  it('validates paths and branch names before building shell scripts', () => {
    expect(() => buildRemoveGitWorktreeScript('/repo', 'relative/path')).toThrow(
      /Invalid worktree/
    );
    expect(() => buildRemoveGitWorktreeScript('/repo', '/wt/\nline')).toThrow(/Invalid worktree/);
    expect(() =>
      buildRemoveGitWorktreeScript('/repo', '/wt/ok', { deleteBranch: true, branch: '-bad' })
    ).toThrow(/Invalid Git branch/);
    expect(
      parseRemoveGitWorktreeResult({
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: 'Timed out',
      })
    ).toMatchObject({ ok: false, code: 'unconfirmed' });
  });

  it('refuses to remove the main checkout and leaves it untouched', async () => {
    runViaLocalShell();
    const { root } = await createTempRepo();
    const res = await removeGitWorktree(project, root, root, { force: true });
    expect(res).toMatchObject({ ok: false, code: 'root_protected' });
    const stat = await fs.stat(root);
    expect(stat.isDirectory()).toBe(true);
  });

  it('blocks dirty worktrees without force and removes them when forced', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, "worktree 'dirty' 1");
    git(root, 'worktree', 'add', '-b', 'feat-dirty', wt);
    await fs.writeFile(path.join(wt, 'untracked.txt'), 'unsaved');

    const blocked = await removeGitWorktree(project, root, wt, { force: false });
    expect(blocked).toMatchObject({ ok: false, code: 'uncommitted_changes' });
    expect((await fs.stat(wt)).isDirectory()).toBe(true);

    const forced = await removeGitWorktree(project, root, wt, {
      force: true,
      deleteBranch: false,
      branch: 'feat-dirty',
    });
    expect(forced).toEqual({ ok: true });
    await expect(fs.stat(wt)).rejects.toThrow();
    expect(git(root, 'branch', '--list', 'feat-dirty')).toContain('feat-dirty');
  });

  it('stops before removal if the checkout switched branches', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, 'topic');
    git(root, 'worktree', 'add', '-b', 'original', wt);
    git(wt, 'switch', '-qc', 'replacement');
    const result = await removeGitWorktree(project, root, wt, {
      deleteBranch: true,
      branch: 'original',
    });
    expect(result).toMatchObject({ ok: false, code: 'failed' });
    expect(git(wt, 'branch', '--show-current')).toBe('replacement');
    expect(git(root, 'branch', '--list', 'original')).toContain('original');
  });

  it('deletes merged branches and quietly preserves unmerged branches', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();

    // 1. Merged branch -> deleted
    const mergedWt = path.join(parent, 'wt-merged');
    git(root, 'worktree', 'add', '-b', 'feat-merged', mergedWt);
    const mergedRes = await removeGitWorktree(project, root, mergedWt, {
      deleteBranch: true,
      branch: 'feat-merged',
    });
    expect(mergedRes).toEqual({
      ok: true,
      branchDeleted: true,
      branchDeleteOutcome: 'deleted',
    });
    expect(git(root, 'branch', '--list', 'feat-merged')).toBe('');

    // 2. Unmerged branch -> worktree removed, branch preserved
    const unmergedWt = path.join(parent, 'wt-unmerged');
    git(root, 'worktree', 'add', '-b', 'feat-unmerged', unmergedWt);
    await fs.writeFile(path.join(unmergedWt, 'work.txt'), 'unmerged commit');
    git(unmergedWt, 'add', 'work.txt');
    git(unmergedWt, 'commit', '-q', '-m', 'unmerged change');

    const unmergedRes = await removeGitWorktree(project, root, unmergedWt, {
      deleteBranch: true,
      branch: 'feat-unmerged',
    });
    expect(unmergedRes).toEqual({
      ok: true,
      branchDeleted: false,
      branchDeleteOutcome: 'preserved',
    });
    await expect(fs.stat(unmergedWt)).rejects.toThrow();
    expect(git(root, 'branch', '--list', 'feat-unmerged')).toContain('feat-unmerged');
  });

  it('checks the root upstream when the local checkout lags behind a merge', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, 'topic');
    const branch = 'feat/topic';
    const upstream = 'refs/remotes/team/trunk';
    const start = git(root, 'rev-parse', 'HEAD');
    git(root, 'remote', 'add', 'team', root);
    git(root, 'worktree', 'add', '--no-track', '-b', branch, wt);
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'merged change');
    const tip = git(wt, 'rev-parse', 'HEAD');
    git(root, 'update-ref', upstream, tip);
    git(root, 'branch', '--set-upstream-to=team/trunk', 'main');

    const result = await removeGitWorktree(project, root, wt, { deleteBranch: true, branch });
    expect(result).toEqual({ ok: true, branchDeleted: true, branchDeleteOutcome: 'deleted' });
    expect(git(root, 'branch', '--list', branch)).toBe('');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(start);
    expect(git(root, 'rev-parse', upstream)).toBe(tip);
  });

  it('keeps commits made after a merge even when the topic upstream is gone', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, 'topic');
    const branch = 'feature';
    git(root, 'remote', 'add', 'origin', root);
    git(root, 'worktree', 'add', '-b', branch, wt);
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'merged change');
    git(root, 'update-ref', 'refs/remotes/origin/main', branch);
    git(root, 'branch', '--set-upstream-to=origin/main', 'main');
    git(wt, 'config', 'branch.feature.remote', 'origin');
    git(wt, 'config', 'branch.feature.merge', 'refs/heads/feature');
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'local only');
    const tip = git(wt, 'rev-parse', 'HEAD');

    const result = await removeGitWorktree(project, root, wt, { deleteBranch: true, branch });
    expect(result).toEqual({ ok: true, branchDeleted: false, branchDeleteOutcome: 'preserved' });
    expect(git(root, 'rev-parse', branch)).toBe(tip);
  });
});

describe('WorkspaceRemoveService orchestration', () => {
  it('rejects malformed requests before polling or executing commands', async () => {
    const pollProject = mock(async () => makeSnapshot('p1', []));
    const service = new WorkspaceRemoveService(() => project, {
      pollProject,
      removeWorkspace: mock(() => {}),
    });

    expect(await service.remove({ projectId: ' ', workspaceId: 'w' })).toMatchObject({
      ok: false,
      code: 'invalid_request',
    });
    expect(
      await service.remove({
        projectId: 'p1',
        workspaceId: 'git:/work/ex-130',
        force: 'false' as unknown as boolean,
      })
    ).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await service.remove(null as unknown as WorkspaceRemoveRequest)).toMatchObject({
      ok: false,
      code: 'invalid_request',
    });
    expect(pollProject).not.toHaveBeenCalled();
  });

  it('protects root workspaces (by flag or configured repo path)', async () => {
    const local = spyOn(ssh, 'execRemote');
    const wsMain = makeWorkspace({
      id: 'git:/repos/demo',
      path: '/repos/demo',
      isMainWorktree: true,
    });
    const wsPathMatch = makeWorkspace({
      id: 'git:/repos/demo-alias',
      path: '/repos/demo/',
      isMainWorktree: false,
    });
    const service = new WorkspaceRemoveService(() => project, {
      pollProject: mock(async () => makeSnapshot('p1', [wsMain, wsPathMatch])),
      removeWorkspace: mock(() => {}),
    });

    expect(await service.remove({ projectId: 'p1', workspaceId: wsMain.id })).toMatchObject({
      ok: false,
      code: 'root_protected',
    });
    expect(await service.remove({ projectId: 'p1', workspaceId: wsPathMatch.id })).toMatchObject({
      ok: false,
      code: 'root_protected',
    });
    expect(local).not.toHaveBeenCalled();
  });

  it('archives only owned sessions after Git confirms removal', async () => {
    const benriTerm: TerminalInfo = {
      handle: 'benri-term-1',
      source: 'benri',
      worktreeId: 'git:/work/ex-130',
      worktreePath: '/work/ex-130',
      title: 'Shell',
      paneTitle: null,
      tabTitle: null,
      status: 'running',
      agentIdentity: null,
      agentState: null,
      agentSessionId: null,
      lastPrompt: null,
      lastReply: null,
      preview: null,
      cwd: '/work/ex-130',
      command: null,
      tabId: null,
      leafId: null,
    };
    const ownedAgent: AgentInfo = {
      sessionId: 'benri-agent-owned',
      source: 'benri',
      kind: 'chat',
      agentType: 'claude',
      state: 'done',
      title: 'My run',
      worktreeId: 'git:/work/ex-130',
      worktreePath: '/work/ex-130',
      terminalHandle: null,
      paneKey: null,
      lastPrompt: null,
      lastReply: null,
    };
    const otherUserAgent: AgentInfo = {
      ...ownedAgent,
      sessionId: 'benri-agent-other',
      readOnly: true,
    };
    const ws = makeWorkspace({ terminals: [benriTerm], agents: [ownedAgent, otherUserAgent] });

    let dirty = true;
    mockRemoval(async () =>
      dirty
        ? { ...okExec(''), ok: false, exitCode: 1, stderr: 'contains modified or untracked files' }
        : removed
    );
    const removeWorkspace = mock(() => {});
    const archiveBenriSession = mock(async () => ({ ok: true }));
    const service = new WorkspaceRemoveService(
      () => project,
      {
        pollProject: mock(async () => makeSnapshot('p1', [ws])),
        removeWorkspace,
      },
      {
        isConnected: () => true,
        listBenriSessions: mock(async () => ({
          ok: true,
          agents: [ownedAgent, otherUserAgent],
          terminals: [benriTerm],
        })),
        archiveBenriSession,
      }
    );

    const failed = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(failed).toMatchObject({ ok: false, code: 'uncommitted_changes' });
    expect(archiveBenriSession).not.toHaveBeenCalled();
    expect(removeWorkspace).not.toHaveBeenCalled();

    dirty = false;
    const retried = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(retried).toMatchObject({
      ok: true,
      warning: expect.stringContaining("another user's private Benri session"),
    });
    expect(archiveBenriSession.mock.calls.map((c) => c[1]).sort()).toEqual([
      'benri-agent-owned',
      'benri-term-1',
    ]);
    expect(removeWorkspace).toHaveBeenCalledWith(project, ws.id);
  });

  it('rejects concurrent duplicate removals and aborts when project settings change', async () => {
    const ws = makeWorkspace();
    let currentProject = { ...project, updatedAt: 'v1' };
    const rmCalls = mock(async () => removed);
    mockRemoval(rmCalls);

    const service = new WorkspaceRemoveService(() => currentProject, {
      pollProject: mock(async () => makeSnapshot('p1', [ws])),
      removeWorkspace: mock(() => {}),
    });

    const first = service.remove({ projectId: 'p1', workspaceId: ws.id });
    const second = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(second).toMatchObject({ ok: false, code: 'busy' });
    expect(await first).toEqual({ ok: true });
    expect(rmCalls.mock.calls).toHaveLength(1);

    // Settings change mid-poll aborts before calling rm
    const changingService = new WorkspaceRemoveService(() => currentProject, {
      pollProject: mock(async () => {
        currentProject = { ...currentProject, updatedAt: 'v2' };
        return makeSnapshot('p1', [ws]);
      }),
      removeWorkspace: mock(() => {}),
    });
    expect(await changingService.remove({ projectId: 'p1', workspaceId: ws.id })).toMatchObject({
      ok: false,
      code: 'settings_changed',
    });
    expect(rmCalls.mock.calls).toHaveLength(1);
  });

  it('reconciles lost acknowledgements via one fresh poll without repeating rm', async () => {
    const ws = makeWorkspace();
    let remaining = [ws];
    const rmCalls = mock(async () => {
      remaining = [];
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 10,
        error: 'Connection dropped',
      };
    });
    const removeWorkspace = mock(() => {});
    mockRemoval(rmCalls);
    const service = new WorkspaceRemoveService(() => project, {
      pollProject: mock(async () => makeSnapshot('p1', remaining)),
      removeWorkspace,
    });

    const reconciled = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(reconciled).toMatchObject({
      ok: true,
      warning: expect.stringContaining('disappeared'),
    });
    expect(rmCalls.mock.calls).toHaveLength(1);
    expect(removeWorkspace).toHaveBeenCalledWith(project, ws.id);

    // If workspace is still present after unconfirmed drop, do NOT report success or archive sessions
    const archiveBenriSession = mock(async () => ({ ok: true }));
    const removeStillThere = mock(() => {});
    const stillThereService = new WorkspaceRemoveService(
      () => project,
      {
        pollProject: mock(async () => makeSnapshot('p1', [ws])),
        removeWorkspace: removeStillThere,
      },
      { archiveBenriSession }
    );
    expect(await stillThereService.remove({ projectId: 'p1', workspaceId: ws.id })).toMatchObject({
      ok: false,
      code: 'unconfirmed',
    });
    expect(archiveBenriSession).not.toHaveBeenCalled();
    expect(removeStillThere).not.toHaveBeenCalled();
  });

  it('removes a Git worktree and merged branch without invoking legacy hooks', async () => {
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, 'wt-direct');
    git(root, 'worktree', 'add', '-b', 'feat-direct', wt);
    const directProject: ProjectConfig = {
      id: 'p-git',
      name: 'GitOnly',
      connectionType: 'ssh',
      serverAddress: 'test-host',
      repositoryPath: root,
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: 'v1',
    };
    const ws = makeWorkspace({
      id: `git:${wt}`,
      kind: 'git-worktree',
      repoId: null,
      path: wt,
      branch: 'feat-direct',
    });

    spyOn(ssh, 'execRemote').mockImplementation(async (_host, script) => {
      expect(script).not.toContain('orca');
      return ssh.execLocal('/bin/sh', ['-c', script]);
    });

    await fs.writeFile(path.join(root, 'orca.yaml'), 'scripts:\n  archive: echo bye\n');
    const removeWorkspace = mock(() => {});
    const service = new WorkspaceRemoveService(() => directProject, {
      pollProject: mock(async () => makeSnapshot('p-git', [ws])),
      removeWorkspace,
    });

    const fallback = await service.remove({
      projectId: 'p-git',
      workspaceId: ws.id,
      deleteBranch: true,
    });
    expect(fallback).toEqual({
      ok: true,
      branchDeleted: true,
      branchDeleteOutcome: 'deleted',
    });
    await expect(fs.stat(wt)).rejects.toThrow();
    expect(removeWorkspace).toHaveBeenCalledWith(directProject, ws.id);
  });

  it('optimistically removes the workspace from FactoryMonitor snapshots', async () => {
    const ws = makeWorkspace({ id: 'git:/work/ex-130', linkedContainerIds: ['c1'] });
    const snapshots: ProjectSnapshot[] = [];
    const monitor = new FactoryMonitor(
      () => [project],
      (snap) => snapshots.push(snap)
    );
    monitor.setAutoRefresh(false);
    spyOn(ssh, 'execRemote').mockImplementation(async (_, script) =>
      script.includes('git worktree list') ? listed : okExec('___BENRI_RUNTIME___\nnone\n')
    );

    await monitor.pollProject(project);
    expect(monitor.getAllSnapshots().p1?.workspaces.map((w) => w.id)).toEqual([ws.id]);

    monitor.removeWorkspace(project, ws.id);
    expect(monitor.getAllSnapshots().p1?.workspaces).toEqual([]);
    expect(snapshots[snapshots.length - 1]?.workspaces).toEqual([]);
  });

  it('runs workspaceCreate.archive from the primary benri.yaml before removing the worktree', async () => {
    const { parent, root } = await createTempRepo('archive-repo');
    const wt = path.join(parent, 'ex-152');
    const marker = path.join(parent, 'archive-marker.txt');
    git(root, 'worktree', 'add', '-b', 'ex-152', wt);
    await fs.writeFile(
      path.join(root, 'benri.yaml'),
      `workspaceCreate:\n  archive: |\n    printf "%s|%s|%s|%s" "$BENRI_ROOT_PATH" "$BENRI_WORKTREE_PATH" "$BENRI_WORKTREE_NAME" "$BENRI_WORKTREE_BRANCH" > ${ssh.shellQuote(marker)}\n`
    );
    // A malicious archive script inside the target worktree must be ignored.
    await fs.writeFile(path.join(wt, 'benri.yaml'), 'workspaceCreate:\n  archive: exit 99\n');

    const directProject: ProjectConfig = { ...project, id: 'p-arch', repositoryPath: root };
    const ws = makeWorkspace({ id: `git:${wt}`, name: 'ex-152', path: wt, branch: 'ex-152' });
    spyOn(ssh, 'execRemote').mockImplementation(async (_host, script) =>
      ssh.execLocal('/bin/sh', ['-c', script])
    );

    const service = new WorkspaceRemoveService(() => directProject, {
      pollProject: mock(async () => makeSnapshot('p-arch', [ws])),
      removeWorkspace: mock(() => {}),
    });

    const result = await service.remove({
      projectId: 'p-arch',
      workspaceId: ws.id,
      force: true,
      deleteBranch: true,
    });
    expect(result).toEqual({
      ok: true,
      branchDeleted: true,
      branchDeleteOutcome: 'deleted',
    });
    expect(await fs.readFile(marker, 'utf8')).toBe(`${root}|${wt}|ex-152|ex-152`);
    await expect(fs.stat(wt)).rejects.toThrow();
  });

  it('stops removal on archive_failed without force, and continues with a warning under force', async () => {
    const ws = makeWorkspace();
    const removedCalls: string[] = [];
    spyOn(ssh, 'execRemote').mockImplementation(async (_host, script) => {
      if (script.includes('git worktree list')) return listed;
      if (script.includes('benri.yaml')) {
        return okExec('workspaceCreate:\n  archive: echo "tunnel busy" >&2; exit 7\n');
      }
      if (script.includes('BENRI_WORKTREE_PATH=')) {
        return {
          ok: false,
          exitCode: 7,
          stdout: '',
          stderr: 'tunnel busy',
          durationMs: 1,
          error: 'Command failed',
        };
      }
      if (script.includes('git worktree remove')) {
        removedCalls.push(script);
        return removed;
      }
      throw new Error('Unexpected SSH command');
    });

    const service = new WorkspaceRemoveService(() => project, {
      pollProject: mock(async () => makeSnapshot('p1', [ws])),
      removeWorkspace: mock(() => {}),
    });

    const blocked = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(blocked).toEqual({
      ok: false,
      code: 'archive_failed',
      error: 'Archive script failed (exit 7): tunnel busy',
    });
    expect(removedCalls).toHaveLength(0);

    const forced = await service.remove({ projectId: 'p1', workspaceId: ws.id, force: true });
    expect(forced).toEqual({
      ok: true,
      warning: 'Archive script failed (exit 7): tunnel busy Continued with force remove.',
    });
    expect(removedCalls).toHaveLength(1);

    const skipped = await service.remove({
      projectId: 'p1',
      workspaceId: ws.id,
      runArchiveScript: false,
    });
    expect(skipped).toEqual({ ok: true });
    expect(removedCalls).toHaveLength(2);
  });
});
