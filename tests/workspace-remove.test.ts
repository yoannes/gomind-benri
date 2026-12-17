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
import { orcaWorktreeSelector } from '../electron/services/orca';
import {
  buildOrcaRemoveWorktreeArgs,
  parseOrcaRemoveWorktreeOutput,
} from '../electron/services/orca-worktree-remove';
import * as ssh from '../electron/services/ssh';
import { WorkspaceRemoveService } from '../electron/services/workspace-remove';
import type {
  OrcaAgentInfo,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProjectSnapshot,
  WorkspaceRemoveRequest,
} from '../src/shared/types';

const directories: string[] = [];

function okExec(result: unknown): ssh.ExecResult {
  return {
    ok: true,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({ ok: true, result }),
    durationMs: 1,
    error: null,
  };
}

function errExec(code: string, message: string, exitCode = 1): ssh.ExecResult {
  return {
    ok: false,
    exitCode,
    stderr: '',
    stdout: JSON.stringify({ ok: false, error: { code, message } }),
    durationMs: 1,
    error: message,
  };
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

function makeWorkspace(overrides: Partial<OrcaWorkspaceInfo> = {}): OrcaWorkspaceInfo {
  return {
    id: 'r::/work/ex-130',
    name: 'EX-130',
    kind: 'worktree',
    repoId: 'r',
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
  workspaces: OrcaWorkspaceInfo[],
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
    orcaRuntime: {
      available: true,
      running: true,
      worktreeListAvailable: true,
      binaryUsed: 'orca',
      version: '1.0.0',
      error: null,
    },
    workspaces,
    orphanTerminals: [],
    allPorts: [],
    warnings: [],
    ...overrides,
  };
}

const orcaProject: ProjectConfig = {
  id: 'p1',
  name: 'Demo',
  connectionType: 'ssh',
  serverAddress: 'test-host',
  orcaMode: 'local-environment',
  orcaEnvironment: 'Paired',
  orcaRepoId: 'r',
  orcaRepoPath: '/repos/demo',
  orcaBinaryPath: '/mock/orca',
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

describe('Orca worktree removal arguments and output parsing', () => {
  it('builds explicit selectors for worktrees, group folders and folder instances', () => {
    expect(
      orcaWorktreeSelector({ id: 'r::/work/ex-130', kind: 'worktree', path: '/work/ex-130' })
    ).toBe('id:r::/work/ex-130');
    expect(orcaWorktreeSelector({ id: 'folder-1', kind: 'folder', path: '/tmp/notes' })).toBe(
      'folder:folder-1'
    );
    expect(
      orcaWorktreeSelector({ id: 'repo-1::/tmp/notes', kind: 'folder', path: '/tmp/notes' })
    ).toBe('id:repo-1::/tmp/notes');
  });

  it('builds CLI flags and enforces option invariants', () => {
    expect(
      buildOrcaRemoveWorktreeArgs(makeWorkspace(), {
        force: true,
        deleteBranch: true,
        runHooks: true,
        allowFailedArchiveHook: true,
      })
    ).toEqual([
      'rm',
      '--worktree',
      'id:r::/work/ex-130',
      '--force',
      '--delete-branch',
      '--run-hooks',
      '--allow-failed-archive-hook',
    ]);

    // Folder workspaces never send --delete-branch
    expect(
      buildOrcaRemoveWorktreeArgs(
        makeWorkspace({ id: 'folder-1', kind: 'folder', path: '/tmp/notes', branch: null }),
        { deleteBranch: true, runHooks: true }
      )
    ).toEqual(['rm', '--worktree', 'folder:folder-1', '--run-hooks']);

    // allowFailedArchiveHook requires runHooks
    expect(() =>
      buildOrcaRemoveWorktreeArgs(makeWorkspace(), { allowFailedArchiveHook: true })
    ).toThrow(/archive hooks/i);

    // Rejects ambiguous/control-char selectors
    expect(() =>
      buildOrcaRemoveWorktreeArgs(makeWorkspace({ id: 'current', kind: 'folder', path: '/tmp' }))
    ).toThrow(/explicit/i);
    expect(() =>
      buildOrcaRemoveWorktreeArgs(makeWorkspace({ id: 'r::/work/\nline', path: '/work/\nline' }))
    ).toThrow(/explicit/i);
  });

  it('classifies structured Orca removal outcomes and error codes', () => {
    expect(
      parseOrcaRemoveWorktreeOutput(
        JSON.stringify({
          ok: true,
          result: {
            branchDeleted: true,
            branchDeleteOutcome: 'deleted',
            archiveHookOverride: true,
          },
        }),
        true,
        null,
        { deleteBranch: true, runHooks: true, allowFailedArchiveHook: true }
      )
    ).toEqual({
      ok: true,
      branchDeleted: true,
      branchDeleteOutcome: 'deleted',
      archiveHookOverride: true,
    });

    expect(
      parseOrcaRemoveWorktreeOutput(
        JSON.stringify({
          ok: true,
          result: { branchDeleted: false, branchDeleteOutcome: 'preserved' },
        }),
        true,
        null,
        { deleteBranch: true }
      )
    ).toMatchObject({
      ok: true,
      branchDeleted: false,
      branchDeleteOutcome: 'preserved',
      warning: expect.stringContaining('not confirm it is merged'),
    });

    expect(
      parseOrcaRemoveWorktreeOutput(
        JSON.stringify({
          ok: false,
          error: { code: 'worktree_archive_hook_failed', message: 'docker compose down exited 1' },
        }),
        false,
        'docker compose down exited 1',
        { runHooks: true }
      )
    ).toEqual({
      ok: false,
      code: 'archive_hook_failed',
      error: 'docker compose down exited 1',
    });

    expect(
      parseOrcaRemoveWorktreeOutput(
        JSON.stringify({
          ok: false,
          error: { code: 'worktree_dirty', message: 'Worktree has uncommitted changes' },
        }),
        false,
        'Worktree has uncommitted changes',
        { force: false }
      )
    ).toMatchObject({ ok: false, code: 'uncommitted_changes' });

    // removing: true + stopsCaller: true is not final confirmation
    expect(
      parseOrcaRemoveWorktreeOutput(
        JSON.stringify({ ok: true, result: { removing: true, stopsCaller: true } }),
        true,
        null
      )
    ).toMatchObject({ ok: false, code: 'unconfirmed' });

    // Lost transport without structured JSON envelope -> unconfirmed
    expect(parseOrcaRemoveWorktreeOutput('', false, 'SSH timed out')).toMatchObject({
      ok: false,
      code: 'unconfirmed',
    });
  });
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
    const res = await removeGitWorktree(orcaProject, root, root, { force: true });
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

    const blocked = await removeGitWorktree(orcaProject, root, wt, { force: false });
    expect(blocked).toMatchObject({ ok: false, code: 'uncommitted_changes' });
    expect((await fs.stat(wt)).isDirectory()).toBe(true);

    const forced = await removeGitWorktree(orcaProject, root, wt, { force: true });
    expect(forced).toEqual({ ok: true });
    await expect(fs.stat(wt)).rejects.toThrow();
  });

  it('deletes merged branches and preserves unmerged branches with a warning', async () => {
    runViaLocalShell();
    const { parent, root } = await createTempRepo();

    // 1. Merged branch -> deleted
    const mergedWt = path.join(parent, 'wt-merged');
    git(root, 'worktree', 'add', '-b', 'feat-merged', mergedWt);
    const mergedRes = await removeGitWorktree(orcaProject, root, mergedWt, {
      deleteBranch: true,
      branch: 'feat-merged',
    });
    expect(mergedRes).toEqual({
      ok: true,
      branchDeleted: true,
      branchDeleteOutcome: 'deleted',
    });
    expect(git(root, 'branch', '--list', 'feat-merged')).toBe('');

    // 2. Unmerged branch -> worktree removed, branch preserved with warning
    const unmergedWt = path.join(parent, 'wt-unmerged');
    git(root, 'worktree', 'add', '-b', 'feat-unmerged', unmergedWt);
    await fs.writeFile(path.join(unmergedWt, 'work.txt'), 'unmerged commit');
    git(unmergedWt, 'add', 'work.txt');
    git(unmergedWt, 'commit', '-q', '-m', 'unmerged change');

    const unmergedRes = await removeGitWorktree(orcaProject, root, unmergedWt, {
      deleteBranch: true,
      branch: 'feat-unmerged',
    });
    expect(unmergedRes).toMatchObject({
      ok: true,
      branchDeleted: false,
      branchDeleteOutcome: 'preserved',
      warning: expect.stringContaining('feat-unmerged'),
    });
    await expect(fs.stat(unmergedWt)).rejects.toThrow();
    expect(git(root, 'branch', '--list', 'feat-unmerged')).toContain('feat-unmerged');
  });
});

describe('WorkspaceRemoveService orchestration', () => {
  it('rejects malformed requests before polling or executing commands', async () => {
    const pollProject = mock(async () => makeSnapshot('p1', []));
    const service = new WorkspaceRemoveService(() => orcaProject, {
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
        workspaceId: 'r::/work/ex-130',
        runHooks: false,
        allowFailedArchiveHook: true,
      })
    ).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await service.remove(null as unknown as WorkspaceRemoveRequest)).toMatchObject({
      ok: false,
      code: 'invalid_request',
    });
    expect(pollProject).not.toHaveBeenCalled();
  });

  it('protects root workspaces (by flag or configured repo path)', async () => {
    const local = spyOn(ssh, 'execLocal');
    const wsMain = makeWorkspace({
      id: 'r::/repos/demo',
      path: '/repos/demo',
      isMainWorktree: true,
    });
    const wsPathMatch = makeWorkspace({
      id: 'r::/repos/demo-alias',
      path: '/repos/demo/',
      isMainWorktree: false,
    });
    const service = new WorkspaceRemoveService(() => orcaProject, {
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

  it('runs Orca hooks, blocks on hook failure without archiving sessions, and allows override', async () => {
    const benriTerm: OrcaTerminalInfo = {
      handle: 'benri-term-1',
      source: 'benri',
      worktreeId: 'r::/work/ex-130',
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
    const ownedAgent: OrcaAgentInfo = {
      sessionId: 'benri-agent-owned',
      source: 'benri',
      kind: 'chat',
      agentType: 'claude',
      state: 'done',
      title: 'My run',
      worktreeId: 'r::/work/ex-130',
      worktreePath: '/work/ex-130',
      terminalHandle: null,
      paneKey: null,
      lastPrompt: null,
      lastReply: null,
    };
    const otherUserAgent: OrcaAgentInfo = {
      ...ownedAgent,
      sessionId: 'benri-agent-other',
      readOnly: true,
    };
    const ws = makeWorkspace({ terminals: [benriTerm], agents: [ownedAgent, otherUserAgent] });

    const local = spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args.includes('--allow-failed-archive-hook')) {
        return okExec({ removed: true, archiveHookOverride: true });
      }
      return errExec('worktree_archive_hook_failed', 'archive hook failed (exit 1)');
    });
    const removeWorkspace = mock(() => {});
    const archiveBenriSession = mock(async () => ({ ok: true }));
    const service = new WorkspaceRemoveService(
      () => orcaProject,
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

    // 1. Archive hook fails -> nothing archived, card not removed
    const failed = await service.remove({
      projectId: 'p1',
      workspaceId: ws.id,
      runHooks: true,
    });
    expect(failed).toEqual({
      ok: false,
      code: 'archive_hook_failed',
      error: 'archive hook failed (exit 1)',
    });
    expect(archiveBenriSession).not.toHaveBeenCalled();
    expect(removeWorkspace).not.toHaveBeenCalled();

    // 2. Retry with allowFailedArchiveHook -> succeeds, archives owned sessions only, warns about read-only
    const overridden = await service.remove({
      projectId: 'p1',
      workspaceId: ws.id,
      runHooks: true,
      allowFailedArchiveHook: true,
    });
    expect(overridden).toMatchObject({
      ok: true,
      archiveHookOverride: true,
      warning: expect.stringContaining("another user's private Benri session"),
    });
    expect(local.mock.calls[1][1]).toContain('--allow-failed-archive-hook');
    expect(archiveBenriSession.mock.calls.map((c) => c[1]).sort()).toEqual([
      'benri-agent-owned',
      'benri-term-1',
    ]);
    expect(removeWorkspace).toHaveBeenCalledWith(orcaProject, ws.id);
  });

  it('rejects concurrent duplicate removals and aborts when project settings change', async () => {
    const ws = makeWorkspace();
    let currentProject = { ...orcaProject, updatedAt: 'v1' };
    let resolveRm!: (res: ssh.ExecResult) => void;
    const rmCalls: string[][] = [];
    spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      rmCalls.push(args);
      return new Promise((resolve) => {
        resolveRm = resolve;
      });
    });

    const service = new WorkspaceRemoveService(() => currentProject, {
      pollProject: mock(async () => makeSnapshot('p1', [ws])),
      removeWorkspace: mock(() => {}),
    });

    const first = service.remove({ projectId: 'p1', workspaceId: ws.id, runHooks: true });
    const second = await service.remove({ projectId: 'p1', workspaceId: ws.id, runHooks: true });
    expect(second).toMatchObject({ ok: false, code: 'busy' });
    resolveRm(okExec({ removed: true }));
    expect(await first).toEqual({ ok: true });
    expect(rmCalls).toHaveLength(1);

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
    expect(rmCalls).toHaveLength(1);
  });

  it('reconciles lost acknowledgements via one fresh poll without repeating rm', async () => {
    const ws = makeWorkspace();
    let remaining = [ws];
    const rmCalls: string[][] = [];
    spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      rmCalls.push(args);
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
    const service = new WorkspaceRemoveService(() => orcaProject, {
      pollProject: mock(async () => makeSnapshot('p1', remaining)),
      removeWorkspace,
    });

    const reconciled = await service.remove({ projectId: 'p1', workspaceId: ws.id });
    expect(reconciled).toMatchObject({
      ok: true,
      warning: expect.stringContaining('disappeared'),
    });
    expect(rmCalls).toHaveLength(1);
    expect(removeWorkspace).toHaveBeenCalledWith(orcaProject, ws.id);

    // If workspace is still present after unconfirmed drop, do NOT report success or archive sessions
    const archiveBenriSession = mock(async () => ({ ok: true }));
    const removeStillThere = mock(() => {});
    const stillThereService = new WorkspaceRemoveService(
      () => orcaProject,
      {
        pollProject: mock(async () => makeSnapshot('p1', [ws])),
        removeWorkspace: removeStillThere,
      },
      { archiveBenriSession }
    );
    spyOn(ssh, 'execLocal').mockImplementation(async () => ({
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 10,
      error: 'Connection dropped',
    }));
    expect(await stillThereService.remove({ projectId: 'p1', workspaceId: ws.id })).toMatchObject({
      ok: false,
      code: 'unconfirmed',
    });
    expect(archiveBenriSession).not.toHaveBeenCalled();
    expect(removeStillThere).not.toHaveBeenCalled();
  });

  it('delegates direct Git repos with orca.yaml to Orca when tracked and rejects mismatched Orca repos', async () => {
    const { parent, root } = await createTempRepo();
    const wt = path.join(parent, 'wt-orca');
    git(root, 'worktree', 'add', '-b', 'feat-orca', wt);
    await fs.writeFile(path.join(root, 'orca.yaml'), 'scripts:\n  archive: echo bye\n');

    const directProject: ProjectConfig = {
      id: 'p-orca-git',
      name: 'DirectWithOrca',
      connectionType: 'ssh',
      serverAddress: 'test-host',
      repositoryPath: root,
      orcaMode: 'local-environment',
      orcaEnvironment: 'Paired',
      orcaBinaryPath: '/mock/orca',
      pollIntervalSec: 10,
      createdAt: '',
      updatedAt: 'v1',
    };
    const ws = makeWorkspace({
      id: `git:${wt}`,
      kind: 'git-worktree',
      repoId: null,
      path: wt,
      branch: 'feat-orca',
    });
    const realExecLocal = ssh.execLocal;
    spyOn(ssh, 'execRemote').mockImplementation(async (_host, script) =>
      realExecLocal('/bin/sh', ['-c', script])
    );
    const local = spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args[0] === 'repo') return okExec({ repos: [{ id: 'repo-1', kind: 'git', path: root }] });
      if (args[1] === 'list') {
        return okExec({ worktrees: [{ id: `repo-1::${wt}`, repoId: 'repo-1', path: wt }] });
      }
      if (args[1] === 'rm') return okExec({ removed: true });
      throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
    });

    const service = new WorkspaceRemoveService(() => directProject, {
      pollProject: mock(async () =>
        makeSnapshot('p-orca-git', [ws], { gitWorktrees: { error: null, hasOrcaConfig: true } })
      ),
      removeWorkspace: mock(() => {}),
    });

    const delegated = await service.remove({
      projectId: 'p-orca-git',
      workspaceId: ws.id,
      runHooks: true,
    });
    expect(delegated).toEqual({ ok: true });
    const rmCall = local.mock.calls.find(([, args]) => args[1] === 'rm');
    expect(rmCall?.[1]).toEqual([
      'worktree',
      'rm',
      '--worktree',
      `id:repo-1::${wt}`,
      '--run-hooks',
      '--environment',
      'Paired',
      '--json',
    ]);

    // Foreign Orca repo workspace is rejected
    const foreignWs = makeWorkspace({ id: 'other-repo::/work/x', repoId: 'other-repo' });
    const scopedService = new WorkspaceRemoveService(() => orcaProject, {
      pollProject: mock(async () => makeSnapshot('p1', [foreignWs])),
      removeWorkspace: mock(() => {}),
    });
    expect(
      await scopedService.remove({ projectId: 'p1', workspaceId: foreignWs.id })
    ).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('handles direct Git repos with and without orca.yaml cleanly', async () => {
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
      if (script.includes('ORCA_BIN')) {
        return {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: 'Orca CLI not found',
          durationMs: 1,
          error: 'Orca CLI not found',
        };
      }
      return ssh.execLocal('/bin/sh', ['-c', script]);
    });

    // 1. Add orca.yaml -> when runHooks: true and Orca is unavailable, refuse instead of silently skipping hooks
    await fs.writeFile(path.join(root, 'orca.yaml'), 'scripts:\n  archive: echo bye\n');
    const removeWorkspace = mock(() => {});
    const service = new WorkspaceRemoveService(() => directProject, {
      pollProject: mock(async () =>
        makeSnapshot('p-git', [ws], {
          gitWorktrees: { error: null, hasOrcaConfig: true },
          orcaRuntime: {
            available: false,
            running: false,
            worktreeListAvailable: false,
            binaryUsed: null,
            version: null,
            error: null,
          },
        })
      ),
      removeWorkspace,
    });

    const needsOrca = await service.remove({
      projectId: 'p-git',
      workspaceId: ws.id,
      runHooks: true,
    });
    expect(needsOrca).toMatchObject({ ok: false, code: 'provider_unavailable' });
    expect((await fs.stat(wt)).isDirectory()).toBe(true);

    // 2. Unchecking runHooks falls back to Git directly and removes the worktree + merged branch
    const fallback = await service.remove({
      projectId: 'p-git',
      workspaceId: ws.id,
      runHooks: false,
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
    const ws = makeWorkspace({ id: 'r::/work/ex-130', linkedContainerIds: ['c1'] });
    const snapshots: ProjectSnapshot[] = [];
    const monitor = new FactoryMonitor(
      () => [orcaProject],
      (snap) => snapshots.push(snap)
    );
    monitor.setAutoRefresh(false);
    spyOn(ssh, 'execRemote').mockImplementation(async () => ({
      ok: true,
      exitCode: 0,
      stdout: '___BENRI_RUNTIME___\nnone\n',
      stderr: '',
      durationMs: 1,
      error: null,
    }));
    spyOn(ssh, 'execLocal').mockImplementation(async (_bin, args) => {
      if (args[0] === 'status') return okExec({ app: { running: true } });
      if (args[0] === 'worktree' && args[1] === 'list') {
        return okExec({ worktrees: [{ id: ws.id, repoId: 'r', name: 'EX-130', path: ws.path }] });
      }
      return okExec({ items: [] });
    });

    await monitor.pollProject(orcaProject);
    expect(monitor.getAllSnapshots().p1?.workspaces.map((w) => w.id)).toEqual([ws.id]);

    monitor.removeWorkspace(orcaProject, ws.id);
    expect(monitor.getAllSnapshots().p1?.workspaces).toEqual([]);
    expect(snapshots[snapshots.length - 1]?.workspaces).toEqual([]);
  });
});
