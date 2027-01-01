import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Electron, test } from '@e2e-dev/electron';
import { expect, type Screen } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { type MockGomindServer, startMockGomindServer } from '../../stack/gomind-mock.ts';
import { type LoopbackSshServer, startLoopbackSshServer } from '../../stack/ssh-server.ts';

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
    parent:
      predicate: parent_task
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
  skill:
    default: plan
    agent: claude
    arguments: "{id_lower}"
`;

function installSkills(repo: string, bin: string) {
  for (const name of ['plan', 'inspect']) {
    const dir = path.join(repo, '.agents', 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Demo ${name}\n---\n`
    );
  }
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  writeFileSync(
    path.join(bin, 'codex'),
    `#!/bin/sh
set -eu
# The relay passes GoMind MCP settings as global -c key=value pairs before exec.
while [ "$#" -ge 2 ] && [ "$1" = -c ]; do
  case "$2" in
    ?*=?*) shift 2 ;;
    *) exit 1 ;;
  esac
done
[ "$#" -gt 0 ] && [ "$1" = exec ] || exit 1
cat >> skill-prompt
echo '{"type":"thread.started","thread_id":"demo-thread"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Inspection finished"}}'
`,
    { mode: 0o700 }
  );
}

async function connectGomindProject(params: {
  electron: Electron;
  screen: Screen;
  fakeHome: string;
  name: string;
  ssh: LoopbackSshServer;
  repoPath: string;
  gomind: MockGomindServer;
}) {
  const { electron, screen, fakeHome, name, ssh, repoPath, gomind } = params;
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
  await screen.getByLabel('Project name').fill(name);
  await screen.getByLabel('Server address').fill(ssh.host);
  await screen.getByLabel('Username').fill(ssh.user);
  await screen.getByLabel('Port').fill(String(ssh.port));
  await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);

  await screen.getByRole('button', 'Workspaces').tap();
  await screen.getByLabel('Git repository on the server').fill(repoPath);

  // APP-006: Connect to local mock GoMind via real PKCE OAuth flow
  await screen.getByRole('button', 'Gomind').tap();
  await screen.getByLabel('Gomind MCP URL').fill(gomind.mcpUrl);
  await screen.getByLabel('Collection (optional)').fill('e2e-tasks');
  await screen.getByRole('button', 'Connect Gomind').tap();
  await expect(screen.getByText('Signed in as E2E Maintainer')).toBeVisible({ timeout: 15_000 });

  await screen.getByRole('button', 'Add project').tap();
}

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
    installSkills(repo.repoPath, ssh.localBinDir);
    await connectGomindProject({
      electron,
      screen,
      fakeHome,
      name: 'GoMind Factory',
      ssh,
      repoPath: repo.repoPath,
      gomind,
    });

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
    const workspace = workspaces.getByRole('button', 'Build hermetic E2E suite · E2E-1');
    await expect(workspace).toContainText('e2e-1');
    await expect(dashboard).toBeVisible();
    await workspace.tap();
    await expect(workspace).toHaveAttribute('aria-current', 'true');
    await expect(dashboard).toBeHidden();
    await expect(
      screen.getByText('No terminals, chats, or Autopilot runs in this workspace.')
    ).toBeVisible();
    await screen.getByRole('button', /^New terminal$/).tap();
    await expect(screen.getByRole('heading', 'New terminal')).toBeVisible();
    await screen.getByRole('button', 'Cancel').tap();
    const sessionTabs = screen.getByRole('tablist', 'Workspace sessions');
    await expect(sessionTabs.getByRole('tab')).toHaveCount(1);
    await expect(sessionTabs.getByRole('tab', 'Overview')).toBeSelected();
    await screen.getByRole('button', /^GoMind Factory\b/).tap();
    await expect(dashboard).toBeVisible();
    await expect(workspace).toHaveAttribute('aria-current', 'false');

    // Run a non-default skill through the session bar on this existing checkout.
    await screen.getByRole('button', 'Project actions for GoMind Factory').tap();
    await expect(screen.getByText(/Relay v\d+\.\d+\.\d+/)).toBeVisible({ timeout: 20_000 });
    await electron.keyboard.press('Escape');
    await workspace.tap();
    await screen.getByRole('button', 'New session in E2E-1').tap();
    const skillTab = screen.getByRole('tab', 'Run skill');
    const skill = screen.getByRole('combobox', 'Skill');
    const agent = screen.getByRole('combobox', 'Agent');
    const args = screen.getByLabel('Arguments');
    await skillTab.tap();
    await expect(skill).toHaveValue('plan');
    await expect(agent).toHaveValue('claude');
    await skill.selectOption('inspect');
    await agent.selectOption('Codex');
    await args.fill('custom argument');
    await screen.getByRole('tab', 'Terminal').tap();
    await skillTab.tap();
    await expect(args).toHaveValue('custom argument');
    await screen.getByRole('button', 'Run skill').tap();
    await expect(screen.getByRole('tab', /^inspect · E2E-1 · /)).toBeSelected({ timeout: 20_000 });
    await expect(screen.getByText('Inspection finished')).toBeVisible({ timeout: 15_000 });
    expect(existsSync(path.join(expectedWorktree, '.agents/skills/inspect/SKILL.md'))).toBe(true);
    const prompt = path.join(expectedWorktree, 'skill-prompt');
    const expected =
      'Follow .agents/skills/inspect/SKILL.md in this workspace.\n\ninspect custom argument';
    expect(readFileSync(prompt, 'utf8')).toBe(expected);

    // The dashboard shares the picker, but task arguments are never remembered.
    await screen.getByRole('button', /^GoMind Factory\b/).tap();
    const launch = dashboard.getByRole('button', 'Run skill');
    await launch.tap();
    await expect(skill).toHaveValue('inspect');
    await expect(agent).toHaveValue('codex');
    await expect(args).toHaveValue('');
    await skill.selectOption('plan');
    await screen.getByRole('button', 'Cancel').tap();
    await launch.tap();
    await expect(skill).toHaveValue('inspect');

    // Remove a skill between discovery and submit. No second agent should run.
    await skill.selectOption('plan');
    renameSync(path.join(repo.repoPath, '.agents/skills/plan'), path.join(root, 'removed'));
    await screen.getByRole('dialog').getByRole('button', 'Run skill').tap();
    await expect(screen.getByRole('button', 'Retry skill')).toBeVisible({ timeout: 15_000 });
    await launch.tap();
    await expect(skill).toHaveValue('inspect');
    expect(readFileSync(prompt, 'utf8')).toBe(expected);
  } finally {
    await gomind.close();
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('links parent and child tasks across no-workspace list, workspace cards, sidebar, and overview', {
  tags: ['app', 'gomind', 'workspaces'],
  platforms: ['electron'],
}, async ({ electron, screen }) => {
  const root = path.join(tmpdir(), `benri-e2e-subtasks-${Date.now()}`);
  const fakeHome = path.join(root, 'client-home');
  mkdirSync(fakeHome, { recursive: true });

  const ssh = await startLoopbackSshServer(root);
  const repo = createGitRepoFixture(ssh.remoteHome, { workflowYaml: WORKFLOW_YAML });
  const gomind = await startMockGomindServer({
    collection: 'e2e-tasks',
    initialFacts: [
      { subject: 'task:E2E-10', predicate: 'title', object: 'Parent feature' },
      { subject: 'task:E2E-10', predicate: 'status', object: 'in_progress' },
      { subject: 'task:E2E-10', predicate: 'assignee', object: 'e2e@example.test' },
      { subject: 'task:E2E-10-1', predicate: 'title', object: 'Child task one' },
      { subject: 'task:E2E-10-1', predicate: 'status', object: 'todo' },
      { subject: 'task:E2E-10-1', predicate: 'assignee', object: 'e2e@example.test' },
      { subject: 'task:E2E-10-1', predicate: 'parent_task', object: 'task:E2E-10' },
      { subject: 'task:E2E-10-2', predicate: 'title', object: 'Child task two' },
      { subject: 'task:E2E-10-2', predicate: 'status', object: 'done' },
      { subject: 'task:E2E-10-2', predicate: 'assignee', object: 'e2e@example.test' },
      { subject: 'task:E2E-10-2', predicate: 'parent_task', object: 'E2E-10' },
    ],
  });

  try {
    await connectGomindProject({
      electron,
      screen,
      fakeHome,
      name: 'Child Demo',
      ssh,
      repoPath: repo.repoPath,
      gomind,
    });

    // APP-020: Unlinked child nests under its parent and matches parent-title search.
    await expect(screen.getByRole('button', /No workspace\s*2/)).toBeVisible({ timeout: 20_000 });
    await screen.getByRole('button', /No workspace\s*2/).tap();
    const taskList = screen.getByRole('list', 'Matching Gomind tasks');
    await expect(taskList).toContainText('Parent feature', { timeout: 10_000 });
    await expect(taskList).toContainText('Child task one');
    await expect(taskList).not.toContainText('Child task two');
    await expect(electron.locator('.task-list-child')).toContainText('Child task one');
    const search = screen.getByRole('searchbox', 'Search tasks without a workspace');
    await search.fill('Parent feature');
    await expect(taskList).toContainText('Child task one');
    await search.fill('');

    // Creating the parent workspace shows subtask progress and leaves the child unlinked.
    await screen.getByRole('button', 'Create workspace for E2E-10').tap();
    const parentWorktree = path.join(ssh.remoteHome, 'repos', 'worktrees', 'E2E-10');
    const parentCard = screen.getByRole('article', 'E2E-10');
    await expect(parentCard.getByText('e2e-10')).toBeVisible({ timeout: 20_000 });
    expect(existsSync(parentWorktree)).toBe(true);
    await expect(parentCard).toContainText('1/2 subtasks');

    // Once the parent has a workspace, the expanded list keeps it as a read-only parent reference
    // above its unlinked child, while the collapsed overview preview shows a parent breadcrumb.
    const toggle = screen.getByRole('button', /No workspace\s*1/);
    await expect(toggle).toBeVisible({ timeout: 15_000 });
    const parentRef = taskList.getByRole('article', 'Task E2E-10');
    await expect(parentRef).toContainText('Parent');
    await expect(parentRef).toContainText('Parent feature');
    await expect(screen.getByRole('button', 'Create workspace for E2E-10')).toHaveCount(0);
    await expect(electron.locator('.task-list-child')).toContainText('Child task one');
    await toggle.tap();
    await expect(electron.locator('.task-list-child')).toHaveCount(0);
    await expect(electron.locator('.task-list-parent')).toContainText('E2E-10');
    await expect(electron.locator('.task-list-parent')).toContainText('Parent feature');
    await screen.getByRole('button', 'Create workspace for E2E-10-1').tap();

    // Child workspace creates its own checkout without prefix collision and shows parent metadata.
    const childWorktree = path.join(ssh.remoteHome, 'repos', 'worktrees', 'E2E-10-1');
    const childCard = screen.getByRole('article', 'E2E-10-1');
    await expect(childCard.getByText('e2e-10-1')).toBeVisible({ timeout: 20_000 });
    expect(existsSync(childWorktree)).toBe(true);
    await expect(childCard).toContainText('E2E-10');
    await expect(childCard).toContainText('Parent feature');

    const workspaces = screen.getByRole('list', 'Workspaces in Child Demo');
    const parentRow = workspaces.getByRole('button', 'Parent feature · E2E-10');
    const childRow = workspaces.getByRole('button', 'Child task one · E2E-10-1');
    await expect(parentRow).toBeVisible();
    await expect(parentRow).not.toHaveAttribute('aria-description', /Subtask of/);
    await expect(childRow).toContainText('E2E-10');
    await expect(childRow).toHaveAttribute(
      'aria-description',
      /Subtask of E2E-10 · Parent feature/
    );

    // Overview shows the subtasks list on the parent and the parent link on the child.
    await parentRow.tap();
    const overview = screen.getByRole('tabpanel', 'Overview');
    await expect(overview.getByRole('heading', 'Subtasks (1/2 done)')).toBeVisible();
    await expect(overview).toContainText('E2E-10-1');
    await expect(overview).toContainText('Child task one');
    await expect(overview).toContainText('E2E-10-2');
    await expect(overview).toContainText('Child task two');

    await childRow.tap();
    await expect(electron.locator('.overview-relations dt')).toHaveText('Parent');
    await expect(electron.locator('.overview-relations dd')).toHaveText('E2E-10');
    await expect(overview.getByRole('heading', /^Subtasks/)).toHaveCount(0);
  } finally {
    await gomind.close();
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
