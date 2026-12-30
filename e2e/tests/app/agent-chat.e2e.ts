import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Electron, test } from '@e2e-dev/electron';
import { expect, type Screen } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { type LoopbackSshServer, startLoopbackSshServer } from '../../stack/ssh-server.ts';

async function openProject(
  screen: Screen,
  electron: Electron,
  ssh: LoopbackSshServer,
  repository: string
) {
  const home = path.join(ssh.remoteHome, '..', 'client');
  mkdirSync(home);
  await electron.launch({ env: { BENRI_MAC_DEV_BUNDLE: '1', HOME: home } });
  await screen.getByRole('button', 'Add Your First Project').tap();
  await screen.getByLabel('Project name').fill('Chat demo');
  await screen.getByLabel('Server address').fill(ssh.host);
  await screen.getByLabel('Username').fill(ssh.user);
  await screen.getByLabel('Port').fill(String(ssh.port));
  await screen.getByLabel('Identity key path').fill(ssh.clientKeyPath);
  await screen.getByRole('button', 'Workspaces').tap();
  await screen.getByLabel('Git repository on the server').fill(repository);
  await screen.getByRole('button', 'Add project').tap();
  await screen.getByRole('button', 'Project actions for Chat demo').tap();
  await expect(screen.getByText(/Relay v\d+\.\d+\.\d+/)).toBeVisible({ timeout: 20_000 });
  await electron.keyboard.press('Escape');
}

async function startReview(screen: Screen, prompt: string) {
  await screen.getByRole('article', 'demo-app-feature').getByRole('button', 'Agent').tap();
  await screen.getByLabel('Initial prompt (optional)').fill(prompt);
  await screen.getByLabel('Title (optional)').fill('Local review');
  await screen.getByRole('button', 'Start agent').tap();
  const tab = screen.getByRole('tab', /^Local review · demo-app-feature · /);
  await expect(tab).toBeSelected({ timeout: 15_000 });
  await expect(screen.getByText('Claude is working')).toBeVisible();
  return tab;
}

const reviewUrl = 'https://example.test/pull/42?tab=files&view=full#diff';
const docsUrl = 'https://example.test/Guide_(API)';

async function checkLinks(screen: Screen, electron: Electron) {
  // Replace only the OS handoff. The click still crosses the preload and IPC.
  await electron.evaluate(({ shell }) => {
    const opened: string[] = [];
    const openExternal = async (url: string) => {
      opened.push(url);
      if (opened.length === 1) throw new Error('Browser unavailable');
    };
    Object.defineProperty(shell, 'openExternal', {
      value: Object.assign(openExternal, { opened }),
    });
  });
  const history = screen.getByRole('region', 'Message history');
  const code = history.getByRole('link', reviewUrl);
  await expect(history.getByRole('link')).toHaveCount(4);
  await expect(history.getByRole('link', docsUrl)).toHaveAttribute('href', docsUrl);
  await expect(history.getByRole('link', 'Notes')).toHaveAttribute(
    'href',
    'https://example.test/notes'
  );
  await expect(history.getByRole('link', 'http://example.test/demo')).toBeVisible();
  await expect(history).toContainText('https://example.test/block');
  await expect(history.getByRole('image')).toHaveCount(0);
  await code.tap();
  await expect(history.getByRole('alert')).toContainText('Could not open link');
  await code.tap();
  await expect(history.getByRole('alert')).toHaveCount(0);
  const opened = await electron.evaluate(({ shell }) => Reflect.get(shell.openExternal, 'opened'));
  expect(opened).toEqual([reviewUrl, reviewUrl]);
  await expect(electron).toHaveURL(/\/dist\/index\.html$/);
}

test('steers a queued Benri message from the live chat and opens web links externally', {
  tags: ['app', 'terminals', 'relay'],
  platforms: ['electron'],
}, async ({ screen, electron }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'benri-agent-'));
  const ssh = await startLoopbackSshServer(root);
  try {
    const repo = createGitRepoFixture(ssh.remoteHome);
    const text = [
      `Check (\`${reviewUrl}\`). [Notes](https://example.test/notes) or http://example.test/demo.`,
      '[Local](file:///example) [Unsafe](javascript:alert) ![Diagram](https://example.test/image)',
      '`curl https://example.test/command`',
      '```\nhttps://example.test/block\n```',
    ].join('\n\n');
    writeFileSync(
      path.join(ssh.localBinDir, 'claude'),
      `#!/bin/sh
set -eu
[ "$1" = --print ] || exit 1
cat >> prompts
printf '\\n' >> prompts
case "$*" in
  *"--resume local-demo") echo '{"type":"result","result":"Steering complete"}'; exit 0 ;;
esac
echo '{"type":"system","session_id":"local-demo"}'
printf '%s\\n' '${JSON.stringify({ type: 'message', text })}'
echo '{"type":"tool_use","name":"Inspect","id":"probe"}'
while [ -d "$HOME" ]; do sleep 1; done
`,
      { mode: 0o700 }
    );
    await openProject(screen, electron, ssh, repo.repoPath);
    const initial = `Read (${docsUrl}).`;
    await startReview(screen, initial);
    await expect(screen.getByRole('button', 'demo-app-feature')).toHaveAttribute(
      'aria-description',
      /1 session · Claude · Working/
    );
    await checkLinks(screen, electron);

    const composer = screen.getByLabel('Message Claude');
    await composer.fill('Change direction');
    await screen.getByRole('button', 'Queue message').tap();
    const pending = screen.getByRole('region', 'Pending messages');
    await expect(pending).toContainText('Queued for next turn');
    const steer = pending.getByRole('button', 'Steer');
    await expect(steer).toBeEnabled();
    await composer.fill('Unsent draft');
    await screen.getByRole('button', 'Pause live updates').tap();
    await expect(steer).toHaveCount(0);
    await expect(pending).toContainText('Change direction');
    await screen.getByRole('button', 'Resume live updates').first().tap();
    await steer.tap();
    await expect(screen.getByText('Steering complete')).toBeVisible({ timeout: 15_000 });
    await expect(pending).toHaveCount(0);
    await expect(screen.getByText('1 interrupted')).toBeVisible();
    await expect(screen.getByText('Change direction')).toHaveCount(1);
    await expect(screen.getByRole('button', 'Stop agent')).toHaveCount(0);
    await expect(composer).toHaveValue('Unsent draft');
    expect(readFileSync(path.join(repo.worktreePath, 'prompts'), 'utf8')).toBe(
      `${initial}\nChange direction\n`
    );
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function installReviewAgent(ssh: LoopbackSshServer) {
  // Hold the initial turn and first follow-up until the UI has observed their queues.
  writeFileSync(
    path.join(ssh.localBinDir, 'claude'),
    `#!/bin/sh
set -eu
[ "$1" = --print ] || exit 1
wait_for() {
  for i in $(seq 1 300); do
    [ -d "$HOME" ] || exit 1
    [ -f "$1" ] && return
    sleep 0.1
  done
  exit 2
}
prompt=$(cat)
printf '%s\\n' "$prompt" >> prompts
if [ "$prompt" = "Review changes" ]; then
  echo '{"type":"tool_use","name":"Inspect","id":"probe","session_id":"review-demo"}'
  wait_for fail-review
  echo '{"type":"result","is_error":true,"result":"Review unavailable"}'
  exit 1
fi
case "$*" in *"--resume review-demo") ;; *) exit 3 ;; esac
case "$prompt" in
  "Retry review") echo '{"type":"result","result":"Review complete"}' ;;
  "Check formatting") wait_for finish-format; echo '{"type":"result","result":"Formatting checked"}' ;;
  "Summarize changes") echo '{"type":"result","result":"Summary complete"}' ;;
  *) exit 4 ;;
esac
`,
    { mode: 0o700 }
  );
}

test('keeps drafts and queued messages across navigation and resumes in order after a failed turn', {
  tags: ['app', 'terminals', 'workspaces'],
  platforms: ['electron'],
}, async ({ screen, electron }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'benri-review-'));
  const ssh = await startLoopbackSshServer(root);
  try {
    const repo = createGitRepoFixture(ssh.remoteHome);
    installReviewAgent(ssh);
    await openProject(screen, electron, ssh, repo.repoPath);
    const chatTab = await startReview(screen, 'Review changes');
    const workspace = screen.getByRole('button', 'demo-app-feature');
    await expect(workspace).toHaveAttribute(
      'aria-description',
      /feat\/e2e-demo · .*1 session · Claude · Working/
    );
    await expect(
      electron.locator('.sidebar-workspace-agents [title="Claude · Working"] svg')
    ).toBeVisible();

    const pending = screen.getByRole('region', 'Pending messages');
    const composer = screen.getByLabel('Message Claude');
    const queue = screen.getByRole('button', 'Queue message');
    await composer.fill('Check formatting');
    await queue.tap();
    await expect(pending).toContainText('Queued for next turn');
    await composer.fill('Summarize changes');
    await queue.tap();
    await expect(pending.getByText('Queued for next turn')).toHaveCount(2);
    await composer.fill('Retry review');
    await screen.getByRole('button', /^Chat demo\b/).tap();
    await expect(chatTab).toHaveCount(0);
    await workspace.tap();
    await chatTab.tap();
    await expect(composer).toHaveValue('Retry review');
    await expect(pending).toContainText('Check formatting');
    await expect(pending).toContainText('Summarize changes');

    // A failed turn must not consume either prompt or send the draft.
    const history = screen.getByRole('region', 'Message history');
    const prompts = path.join(repo.worktreePath, 'prompts');
    writeFileSync(path.join(repo.worktreePath, 'fail-review'), '');
    await expect(history).toContainText('Review unavailable', { timeout: 12_000 });
    const send = screen.getByRole('button', 'Send message');
    await expect(send).toBeEnabled();
    await expect(pending.getByText('Queued for next turn')).toHaveCount(2);
    await expect(pending.getByRole('button', 'Steer')).toHaveCount(0);
    await expect(composer).toHaveValue('Retry review');
    expect(readFileSync(prompts, 'utf8')).toBe('Review changes\n');

    await send.tap();
    await expect(history.getByText('Check formatting')).toHaveCount(1, { timeout: 12_000 });
    await expect(pending).not.toContainText('Check formatting');
    await expect(pending).toContainText('Summarize changes');
    await composer.fill('Still typing');
    writeFileSync(path.join(repo.worktreePath, 'finish-format'), '');
    await expect(history).toContainText('Summary complete', { timeout: 12_000 });
    await expect(pending).toHaveCount(0);
    await expect(history.getByText('Check formatting')).toHaveCount(1);
    await expect(history.getByText('Summarize changes')).toHaveCount(1);
    await expect(composer).toHaveValue('Still typing');
    expect(readFileSync(prompts, 'utf8')).toBe(
      'Review changes\nRetry review\nCheck formatting\nSummarize changes\n'
    );
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
