import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';

test('validates missing repo path, creates a project, and persists across restart', {
  tags: ['app', 'projects'],
  platforms: ['electron'],
}, async ({ app, electron, screen }) => {
  const fakeHome = path.join(tmpdir(), `benri-e2e-projects-${Date.now()}`);
  mkdirSync(fakeHome, { recursive: true });
  try {
    await electron.launch({
      env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: fakeHome },
    });

    // APP-001 (sad): a missing path sends the user to Workspaces without saving.
    await expect(screen.getByText('Monitor Your Software Factory')).toBeVisible();
    await screen.getByRole('button', 'Add Your First Project').tap();
    await screen.getByLabel('Project name').fill('E2E Project');
    await screen.getByLabel('Server address').fill('127.0.0.1');
    await screen.getByLabel('Port').fill('65500');
    await screen.getByRole('button', 'Add project').tap();
    await expect(screen.getByRole('alert')).toContainText(
      'Enter the absolute repository path on the server.'
    );
    await expect(screen.getByRole('button', 'Workspaces')).toHaveAttribute('aria-current', 'page');
    const projectsFile = path.join(electron.userDataDir, 'projects.json');
    expect(existsSync(projectsFile)).toBe(false);

    // APP-001 (happy): supply repo path, save, and verify projects.json on disk
    await screen.getByLabel('Git repository on the server').fill('/tmp/fake-repo');
    await screen.getByRole('button', 'Add project').tap();
    await expect(screen.getByRole('button', /^E2E Project\b/)).toBeVisible();

    expect(existsSync(projectsFile)).toBe(true);
    const saved = JSON.parse(readFileSync(projectsFile, 'utf8')) as Array<{
      name: string;
      repositoryPath: string;
    }>;
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('E2E Project');
    expect(saved[0].repositoryPath).toBe('/tmp/fake-repo');

    // APP-002: persistence survives a full app restart
    await app.restart();
    const project = screen.getByRole('button', /^E2E Project\b/);
    await expect(project).toBeVisible();
    await expect(project).toHaveAttribute('aria-current', 'true');
    await expect(screen.getByText('Monitor Your Software Factory')).toHaveCount(0);

    // APP-011: A disconnected project still offers its own settings and accounts.
    const actions = screen.getByRole('button', 'Project actions for E2E Project');
    await actions.tap();
    await expect(screen.getByRole('button', 'Session history')).toBeVisible();
    await expect(screen.getByRole('button', 'Delete project')).toBeVisible();
    await screen.getByRole('button', 'Accounts').tap();
    await expect(screen.getByRole('button', 'Manage AI providers')).toBeVisible();
    await electron.keyboard.press('Escape');
    await expect(screen.getByRole('button', 'Manage AI providers')).toBeHidden();
    await screen.getByRole('button', 'Project settings').tap();
    await expect(screen.getByLabel('Project name')).toHaveValue('E2E Project');
    await screen.getByRole('button', 'Back to dashboard').tap();
    await expect(project).toBeVisible();
    await expect(screen.getByRole('button', 'Delete project')).toBeHidden();
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
