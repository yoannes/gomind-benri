import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { startMockGomindServer } from '../../stack/gomind-mock.ts';
import { startLoopbackSshServer } from '../../stack/ssh-server.ts';

const WORKFLOW_YAML = `version: 1
gomind:
  collection: "e2e-tasks"
  entityType: task
  taskIdPattern: '^task:(.+)$'
  fields:
    title:
      predicate: title
    status:
      predicate: status
    assignee:
      predicate: assignee
  statuses:
    queued: [backlog, todo]
    active: [in_progress]
    review: [in_review]
    done: [done]
workspaceLink:
  branchPattern: "{id_lower}"
  namePattern: "{id}"
workspaceCreate:
  enabled: true
  provider: git
  worktreeRoot: ../worktrees
`;

test('signs into local mock GoMind via OAuth PKCE, syncs tasks, and creates a real Git task workspace', {
  tags: ['app', 'gomind', 'workspaces'],
  platforms: ['electron'],
}, async ({ electron, screen }) => {
  const root = path.join(tmpdir(), `benri-e2e-gomind-${Date.now()}`);
  const fakeHome = path.join(root, 'client-home');
  mkdirSync(fakeHome, { recursive: true });

  const ssh = await startLoopbackSshServer(root);
  const repo = createGitRepoFixture(ssh.remoteHome, { workflowYaml: WORKFLOW_YAML });
  const gomind = await startMockGomindServer({
    collection: 'e2e-tasks',
    initialFacts: [
      { subject: 'task:E2E-1', predicate: 'title', object: 'Build hermetic E2E suite' },
      { subject: 'task:E2E-1', predicate: 'status', object: 'todo' },
      { subject: 'task:E2E-1', predicate: 'assignee', object: 'e2e@example.test' },
    ],
  });

  try {
    await electron.launch({
      env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: fakeHome },
    });

    // Intercept shell.openExternal and disable OS Keychain modal on macOS E2E runs
    const patched = await electron.evaluate(({ safeStorage, shell }) => {
      const openFn = async (url: string) => {
        await fetch(url, { redirect: 'follow' });
      };
      Object.defineProperty(shell, 'openExternal', {
        value: openFn,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(safeStorage, 'isAsyncEncryptionAvailable', {
        value: async () => false,
        configurable: true,
        writable: true,
      });
      return shell.openExternal === openFn;
    });
    expect(patched).toBe(true);

    await screen.getByRole('button', 'Add Your First Project').tap();
    await screen.getByLabel('Project name').fill('GoMind Factory');
    await screen.getByLabel('Server address').fill(ssh.host);
    await screen.getByLabel('Username').fill(ssh.user);
    await screen.getByLabel('Port').fill(String(ssh.port));
    await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);

    await screen.getByRole('button', 'Workspaces').tap();
    await screen.getByLabel('Git repository on the server').fill(repo.repoPath);

    // APP-006: Connect to local mock GoMind via real PKCE OAuth flow
    await screen.getByRole('button', 'Gomind').tap();
    await screen.getByLabel('Gomind MCP URL').fill(gomind.mcpUrl);
    await screen.getByLabel('Collection (optional)').fill('e2e-tasks');
    await screen.getByRole('button', 'Connect Gomind').tap();
    await expect(screen.getByText('Signed in as E2E Maintainer')).toBeVisible({ timeout: 15_000 });

    await screen.getByRole('button', 'Add project').tap();

    // APP-007: Task from mock GoMind appears in the "No workspace" popover and creates a real Git worktree
    await expect(screen.getByRole('button', /No workspace\s*1/)).toBeVisible({ timeout: 20_000 });
    await screen.getByRole('button', /No workspace\s*1/).tap();
    await expect(screen.getByText('Build hermetic E2E suite')).toBeVisible({ timeout: 10_000 });
    await screen.getByRole('button', 'Create workspace for E2E-1').tap();

    const expectedWorktree = path.join(ssh.remoteHome, 'repos', 'worktrees', 'E2E-1');
    const dashboard = screen.getByRole('article', 'E2E-1');
    await expect(dashboard.getByText('e2e-1')).toBeVisible({ timeout: 20_000 });
    expect(existsSync(expectedWorktree)).toBe(true);

    // APP-012: An empty workspace stays selected until the project is selected again.
    const workspaces = screen.getByRole('list', 'Workspaces in GoMind Factory');
    const workspace = workspaces.getByRole('button', 'E2E-1');
    await expect(workspace).toContainText('e2e-1');
    await expect(dashboard).toBeVisible();
    await workspace.tap();
    await expect(workspace).toHaveAttribute('aria-current', 'true');
    await expect(dashboard).toBeHidden();
    await expect(screen.getByText('No terminals or chats in this workspace.')).toBeVisible();
    await screen.getByRole('button', /^New terminal$/).tap();
    await expect(screen.getByRole('heading', 'New terminal')).toBeVisible();
    await screen.getByRole('button', 'Cancel').tap();
    await expect(screen.getByRole('tablist', 'Workspace sessions')).toHaveCount(0);
    await screen.getByRole('button', /^GoMind Factory\b/).tap();
    await expect(dashboard).toBeVisible();
    await expect(workspace).toHaveAttribute('aria-current', 'false');
  } finally {
    await gomind.close();
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
