import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Electron, test } from '@e2e-dev/electron';
import { expect, type Screen } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { type LoopbackSshServer, startLoopbackSshServer } from '../../stack/ssh-server.ts';

async function createLoopbackProject(
  screen: Screen,
  electron: Electron,
  ssh: LoopbackSshServer,
  repoPath: string,
  name: string
) {
  await screen.getByRole('button', 'Add Your First Project').tap();
  await screen.getByLabel('Project name').fill(name);
  await screen.getByLabel('Server address').fill(ssh.host);
  await screen.getByLabel('Username').fill(ssh.user);
  await screen.getByLabel('Port').fill(String(ssh.port));
  await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);

  await screen.getByRole('button', 'Project').tap();
  await screen.getByLabel('Refresh interval').fill('5');

  await screen.getByRole('button', 'Workspaces').tap();
  await screen.getByLabel('Git repository on the server').fill(repoPath);
  await screen.getByRole('button', 'Add project').tap();

  const card = screen.getByRole('article', 'demo-app-feature');
  await expect(card.getByText('feat/e2e-demo')).toBeVisible({ timeout: 20_000 });
  await screen.getByRole('button', `Project actions for ${name}`).tap();
  await expect(screen.getByText(/Relay v\d+\.\d+\.\d+/)).toBeVisible({ timeout: 20_000 });
  await electron.keyboard.press('Escape');
  return card;
}

async function waitForCacheFile(userDataDir: string, timeoutMs = 10_000): Promise<string> {
  const dir = path.join(userDataDir, 'snapshot-cache');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(dir)) {
      const found = readdirSync(dir).find((name) => name.endsWith('.snapshot.json'));
      if (found) return path.join(dir, found);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for snapshot cache file in ${dir}`);
}

test('preserves open terminal and dashboard state on disconnect, hydrates across offline restart, and recovers live', {
  tags: ['app', 'relay', 'projects', 'terminals'],
  platforms: ['electron'],
}, async ({ app, electron, screen }) => {
  const root = path.join(tmpdir(), `benri-e2e-cache-happy-${Date.now()}`);
  const fakeHome = path.join(root, 'client-home');
  mkdirSync(fakeHome, { recursive: true });
  const ssh = await startLoopbackSshServer(root);
  const repo = createGitRepoFixture(ssh.remoteHome);

  try {
    await electron.launch({ env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: fakeHome } });
    const projectName = 'Cached Factory';
    const card = await createLoopbackProject(screen, electron, ssh, repo.repoPath, projectName);

    // Open a live PTY terminal and populate scrollback before dropping the connection.
    await card.getByRole('button', 'Terminal').tap();
    await screen.getByLabel('Title').fill('Feature shell');
    await screen.getByRole('button', 'Open terminal').tap();

    const terminalTab = screen.getByRole('tab', /^Feature shell · demo-app-feature · /);
    await expect(terminalTab).toBeSelected({ timeout: 15_000 });
    const xterm = electron.locator('.xterm-rows');
    await expect(xterm).toBeVisible({ timeout: 15_000 });
    await electron.locator('.xterm-helper-textarea').tap();
    await electron.keyboard.type('echo BENRI_STALE_SCROLLBACK_OK');
    await electron.keyboard.press('Enter');
    await expect(xterm).toContainText('BENRI_STALE_SCROLLBACK_OK', { timeout: 15_000 });

    const cacheFile = await waitForCacheFile(electron.userDataDir);
    expect(existsSync(cacheFile)).toBe(true);

    // APP-021 (happy): Drop SSH and confirm open terminal & scrollback stay mounted, read-only.
    ssh.setRejectAuth(true);
    ssh.dropConnections();

    await expect(screen.getByText(/Disconnected — showing last synced state/)).toBeVisible({
      timeout: 20_000,
    });
    await expect(terminalTab).toBeSelected();
    await expect(xterm).toContainText('BENRI_STALE_SCROLLBACK_OK');
    await expect(screen.getByRole('button', /^Remove$/)).toBeDisabled();
    await expect(screen.getByRole('button', 'New session in demo-app-feature')).toBeDisabled();
    await expect(screen.getByRole('button', 'Ctrl+C')).toHaveCount(0);

    const workspaces = screen.getByRole('list', `Workspaces in ${projectName}`);
    await expect(workspaces).toHaveAttribute('data-stale', 'true');
    await expect(workspaces.getByRole('button', 'demo-app-feature')).toBeVisible();

    // Dashboard still shows the preserved workspace card with offline banner and actions paused.
    await screen.getByRole('button', /^Cached Factory\b/).tap();
    await expect(card).toBeVisible();
    await expect(card.getByText('feat/e2e-demo')).toBeVisible();
    await expect(card.getByRole('button', 'Terminal')).toHaveCount(0);
    await expect(screen.getByRole('alert')).toContainText('Cannot connect to remote server');
    await expect(screen.getByRole('alert')).toContainText('Showing last synced state');

    // APP-021 (offline restart): Restart while still offline and verify disk cache hydrates UI.
    await app.restart();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('feat/e2e-demo')).toBeVisible();
    await expect(workspaces).toHaveAttribute('data-stale', 'true');
    await expect(screen.getByRole('alert')).toContainText('Showing last synced state', {
      timeout: 20_000,
    });
    await screen.getByRole('button', `Project actions for ${projectName}`).tap();
    await expect(screen.getByRole('region', projectName).getByText(/^Cached \d/)).toBeVisible();
    await electron.keyboard.press('Escape');

    // Re-enable SSH and verify automatic recovery back to live interactive mode.
    ssh.setRejectAuth(false);
    await expect(card.getByRole('button', 'Terminal')).toBeVisible({ timeout: 25_000 });
    await expect(workspaces).not.toHaveAttribute('data-stale', 'true');
    await card.getByRole('button', 'Screen for Feature shell').tap();
    await expect(screen.getByRole('button', 'Ctrl+C')).toBeVisible({ timeout: 15_000 });
    await electron.locator('.xterm-helper-textarea').tap();
    await electron.keyboard.type('echo BENRI_RECOVERED_LIVE');
    await electron.keyboard.press('Enter');
    await expect(xterm).toContainText('BENRI_RECOVERED_LIVE', { timeout: 15_000 });
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('recovers cleanly from a corrupt snapshot cache and invalidates cached state when target changes', {
  tags: ['app', 'relay', 'projects'],
  platforms: ['electron'],
}, async ({ app, electron, screen }) => {
  const root = path.join(tmpdir(), `benri-e2e-cache-sad-${Date.now()}`);
  const fakeHome = path.join(root, 'client-home');
  mkdirSync(fakeHome, { recursive: true });
  const ssh = await startLoopbackSshServer(root);
  const repo = createGitRepoFixture(ssh.remoteHome);

  try {
    await electron.launch({ env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: fakeHome } });
    const projectName = 'Corrupt Cache Demo';
    const card = await createLoopbackProject(screen, electron, ssh, repo.repoPath, projectName);
    const cacheFile = await waitForCacheFile(electron.userDataDir);

    // APP-021 (sad): Corrupt the snapshot cache while server is unreachable, then restart.
    ssh.setRejectAuth(true);
    ssh.dropConnections();
    writeFileSync(cacheFile, '{corrupt-snapshot-json', 'utf8');

    await app.restart();
    await expect(screen.getByRole('button', /^Corrupt Cache Demo\b/)).toBeVisible({
      timeout: 15_000,
    });
    await expect(screen.getByText('Workspaces are unavailable while disconnected.')).toBeVisible({
      timeout: 20_000,
    });
    await expect(card).toHaveCount(0);

    // Bring SSH back: Benri recovers live workspaces and rewrites a valid snapshot cache.
    ssh.setRejectAuth(false);
    await expect(card.getByText('feat/e2e-demo')).toBeVisible({ timeout: 25_000 });
    const deadline = Date.now() + 10_000;
    let validCache = false;
    while (Date.now() < deadline) {
      try {
        const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as { version?: number };
        if (parsed.version === 1) {
          validCache = true;
          break;
        }
      } catch {
        // Still waiting for debounced rewrite.
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    expect(validCache).toBe(true);

    // APP-021 (edge): Changing the connection target invalidates and removes the old cache.
    await screen.getByRole('button', `Project actions for ${projectName}`).tap();
    await screen.getByRole('button', 'Project settings').tap();
    await screen.getByRole('button', 'Server').tap();
    await screen.getByLabel('Port').fill('65500');
    await screen.getByRole('button', 'Save changes').tap();

    await expect(screen.getByText('Workspaces are unavailable while disconnected.')).toBeVisible({
      timeout: 20_000,
    });
    await expect(card).toHaveCount(0);
    expect(existsSync(cacheFile)).toBe(false);
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
