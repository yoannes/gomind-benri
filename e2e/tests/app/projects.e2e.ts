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

    // APP-001 (sad): saving without a repository path or Orca jumps to Workspaces with an alert
    await expect(screen.getByText('Monitor Your Software Factory')).toBeVisible();
    await screen.getByRole('button', 'Add Your First Project').tap();
    await screen.getByLabel('Project name').fill('E2E Project');
    await screen.getByLabel('Server address').fill('127.0.0.1');
    await screen.getByLabel('Port').fill('65500');
    await screen.getByRole('button', 'Add project').tap();
    await expect(screen.getByRole('alert')).toContainText(
      'Enter the absolute repository path on the server or choose Orca projects.'
    );

    // APP-001 (happy): supply repo path, save, and verify projects.json on disk
    await screen.getByLabel('Git repository on the server').fill('/tmp/fake-repo');
    await screen.getByRole('button', 'Add project').tap();
    await expect(screen.getByRole('button', /E2E Project/)).toBeVisible();

    const projectsFile = path.join(electron.userDataDir, 'projects.json');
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
    await expect(screen.getByRole('button', /E2E Project/)).toBeVisible();
    await expect(screen.getByText('Monitor Your Software Factory')).toHaveCount(0);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
