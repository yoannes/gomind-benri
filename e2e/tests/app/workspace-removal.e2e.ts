import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { startLoopbackSshServer } from '../../stack/ssh-server.ts';

test('remembers removal options only after success and only in the same project', {
  tags: ['app', 'workspaces', 'projects'],
  platforms: ['electron'],
}, async ({ app, electron, screen }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'benri-removal-'));
  const ssh = await startLoopbackSshServer(root);
  try {
    const home = path.join(root, 'client');
    mkdirSync(home);
    const repo = createGitRepoFixture(ssh.remoteHome);
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: repo.repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const next = path.join(ssh.remoteHome, 'repos', 'next');
    git('worktree', 'add', '-b', 'feat/next', next);
    writeFileSync(path.join(repo.worktreePath, 'unsaved.txt'), 'Keep until confirmed');
    // Show the hooks option but leave Git in charge of these unregistered worktrees.
    writeFileSync(path.join(repo.repoPath, 'orca.yaml'), '{}');
    for (const bin of ['orca', 'orca-ide']) {
      writeFileSync(
        path.join(ssh.localBinDir, bin),
        `#!/bin/sh
echo '{"ok":true,"result":{"repos":[]}}'
`,
        { mode: 0o700 }
      );
    }
    await electron.launch({ env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: home } });
    async function saveProject(name: string) {
      await screen.getByLabel('Project name').fill(name);
      await screen.getByLabel('Server address').fill(ssh.host);
      await screen.getByLabel('Username').fill(ssh.user);
      await screen.getByLabel('Port').fill(String(ssh.port));
      await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);
      await screen.getByRole('button', 'Workspaces').tap();
      await screen.getByLabel('Git repository on the server').fill(repo.repoPath);
      await screen.getByRole('button', 'Add project').tap();
      await expect(screen.getByRole('button', new RegExp(`^${name}`))).toHaveAttribute(
        'aria-current',
        'true'
      );
    }
    await screen.getByRole('button', 'Add Your First Project').tap();
    await saveProject('Alpha');
    const remove = screen.getByRole('button', 'Remove workspace demo-app-feature');
    const removeNext = screen.getByRole('button', 'Remove workspace next');
    const dialog = screen.getByRole('dialog', 'Remove workspace?');
    const hooks = dialog.getByRole('checkbox', /^Run archive hooks/);
    const branch = dialog.getByRole('checkbox', /^Delete local branch/);
    const force = dialog.getByRole('checkbox', /^Force remove/);
    async function expectOptions(saved: boolean) {
      await expect(hooks).toBeChecked({ checked: !saved });
      await expect(branch).toBeChecked({ checked: saved });
      await expect(force).toBeChecked({ checked: saved });
    }

    // A failed removal must neither delete local edits nor change defaults.
    await expect(remove).toBeVisible({ timeout: 20_000 });
    await remove.tap();
    await expectOptions(false);
    await hooks.tap();
    await branch.tap();
    await dialog.getByRole('button', 'Remove workspace').tap();
    await expect(dialog).toHaveCount(0);
    await expect(screen.getByRole('alert')).toContainText(/modified|untracked|dirty/i, {
      timeout: 15_000,
    });
    expect(existsSync(path.join(repo.worktreePath, 'unsaved.txt'))).toBe(true);
    await remove.tap();
    await expectOptions(false);

    await hooks.tap();
    await branch.tap();
    await force.tap();
    await dialog.getByRole('button', 'Force remove workspace').tap();
    await expect(dialog).toHaveCount(0);
    await expect(screen.getByRole('article', 'demo-app-feature')).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(remove).toHaveCount(0);
    expect(existsSync(repo.worktreePath)).toBe(false);
    expect(git('branch', '--list', 'feat/e2e-demo')).toBe('');
    expect(git('branch', '--list', 'feat/next')).toContain('feat/next');

    // A canceled edit does not override the successful choices on restart.
    await removeNext.tap();
    await expectOptions(true);
    await force.tap();
    await electron.keyboard.press('Escape');
    await app.restart();
    await expect(removeNext).toBeVisible({ timeout: 20_000 });
    await removeNext.tap();
    await expectOptions(true);
    await expect(dialog.getByRole('button', 'Force remove workspace')).toBeVisible();
    await electron.keyboard.press('Escape');

    await screen.getByRole('button', /^Add$/).tap();
    await saveProject('Beta');
    await expect(removeNext).toBeVisible({ timeout: 20_000 });
    await removeNext.tap();
    await expectOptions(false);
    await electron.keyboard.press('Escape');
    expect(existsSync(next)).toBe(true);
    expect(existsSync(path.join(repo.repoPath, 'README.md'))).toBe(true);
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
