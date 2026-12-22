import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { startLoopbackSshServer } from '../../stack/ssh-server.ts';

test('connects over loopback SSH, deploys real benri-relay, discovers Git worktrees, and runs a live PTY terminal', {
  tags: ['app', 'relay', 'terminals'],
  platforms: ['electron'],
}, async ({ electron, screen }) => {
  const root = path.join(tmpdir(), `benri-e2e-relay-${Date.now()}`);
  const fakeHome = path.join(root, 'client-home');
  mkdirSync(fakeHome, { recursive: true });
  const ssh = await startLoopbackSshServer(root);
  const repo = createGitRepoFixture(ssh.remoteHome);

  try {
    await electron.launch({
      env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: fakeHome },
    });

    await screen.getByRole('button', 'Add Your First Project').tap();
    await screen.getByLabel('Project name').fill('Loopback Factory');
    await screen.getByLabel('Server address').fill(ssh.host);
    await screen.getByLabel('Username').fill(ssh.user);
    await screen.getByLabel('Port').fill(String(ssh.port));
    await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);

    await screen.getByRole('button', 'Workspaces').tap();
    await screen.getByLabel('Git repository on the server').fill(repo.repoPath);

    // APP-003: Test connection succeeds over real OpenSSH without installing the relay
    await screen.getByRole('button', 'Test connection').tap();
    await expect(screen.getByRole('status')).toContainText('Connected to', { timeout: 15_000 });
    const relayBin = path.join(ssh.remoteHome, '.local', 'share', 'benri', 'benri-relay');
    expect(existsSync(relayBin)).toBe(false);

    // APP-004: Save installs compiled benri-relay, handshakes hello, and discovers Git worktrees
    await screen.getByRole('button', 'Add project').tap();
    const card = screen.getByRole('article', 'demo-app-feature');
    await expect(card.getByText('feat/e2e-demo')).toBeVisible({ timeout: 20_000 });
    const workspaces = screen.getByRole('list', 'Workspaces in Loopback Factory');
    const feature = workspaces.getByRole('button', 'demo-app-feature');
    await expect(feature).toContainText('feat/e2e-demo');
    const actions = screen.getByRole('button', 'Project actions for Loopback Factory');
    await actions.tap();
    await expect(screen.getByText(/Relay v\d+\.\d+\.\d+/)).toBeVisible({ timeout: 20_000 });
    await electron.keyboard.press('Escape');
    await expect(screen.getByRole('button', 'Session history')).toBeHidden();
    expect(existsSync(relayBin)).toBe(true);

    // APP-005: Open detached Benri PTY terminal, run a command, and observe streamed output
    await card.getByRole('button', 'Terminal').tap();
    await expect(screen.getByRole('heading', 'New terminal')).toBeVisible();
    await expect(screen.getByRole('tab', 'Run skill')).toHaveCount(0);
    await screen.getByLabel('Title').fill('Feature shell');
    await screen.getByRole('button', 'Open terminal').tap();

    const terminal = screen.getByRole('tab', /^Feature shell · demo-app-feature · /);
    await expect(terminal).toBeSelected({ timeout: 15_000 });
    await expect(screen.getByRole('tab', 'Dashboard')).toHaveCount(0);
    await expect(card).toBeHidden();
    const xterm = electron.locator('.xterm-rows');
    await expect(xterm).toBeVisible({ timeout: 15_000 });
    await expect(screen.getByRole('button', 'Ctrl+C')).toBeVisible();
    await electron.locator('.xterm-helper-textarea').tap();
    await electron.keyboard.type('probe=42; echo BENRI_E2E_LIVE_PTY_$probe');
    await electron.keyboard.press('Enter');
    await expect(xterm).toContainText('BENRI_E2E_LIVE_PTY_42', { timeout: 15_000 });

    // APP-013: Dismissing a tab keeps the shell alive, including its local variables.
    await screen
      .getByRole('button', 'Close tab and remove this terminal: Feature shell in demo-app-feature')
      .tap();
    await screen.getByRole('button', 'Close tab only').tap();
    await expect(terminal).toHaveCount(0);
    await expect(card).toBeHidden();
    await screen
      .getByRole('tabpanel', 'Overview')
      .getByRole('button', /^Feature shell\b/)
      .tap();
    await expect(terminal).toBeSelected();
    await expect(screen.getByRole('button', 'Ctrl+C')).toBeVisible();
    await electron.locator('.xterm-helper-textarea').tap();
    await electron.keyboard.type('echo REOPENED_$probe');
    await electron.keyboard.press('Enter');
    await expect(xterm).toContainText('REOPENED_42', { timeout: 15_000 });

    await screen.getByRole('button', /^Loopback Factory\b/).tap();
    await expect(card).toBeVisible();
    await expect(screen.getByRole('tablist', 'Workspace sessions')).toHaveCount(0);
    await expect(feature).toHaveAttribute('aria-description', /1 session\b/);
    await feature.tap();
    await terminal.tap();
    await expect(terminal).toBeSelected();
    await screen.getByRole('button', /^Remove$/).tap();
    await screen.getByRole('button', 'Remove terminal').tap();
    await expect(terminal).toHaveCount(0);
    await expect(
      screen.getByText('No terminals, chats, or Autopilot runs in this workspace.')
    ).toBeVisible();
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
