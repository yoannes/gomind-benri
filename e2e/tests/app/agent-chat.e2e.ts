import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Electron, test } from '@e2e-dev/electron';
import { expect, type Screen } from 'e2e';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import { type LoopbackSshServer, startLoopbackSshServer } from '../../stack/ssh-server.ts';

const questions = [
  { question: 'Which format?', options: [{ label: 'HTML', description: 'Portable report' }] },
  { question: 'Which scope?', options: [{ label: 'Only changed files' }] },
];

function installOrca(ssh: LoopbackSshServer) {
  const worktreeId = 'sample::preview';
  const paneKey = 'structured-agent-session-demo:11111111-2222-4333-8444-555555555555';
  const agent = {
    kind: 'chat',
    orcaSessionId: 'sample-chat',
    agentType: 'antigravity',
    title: 'Format review',
    state: 'waiting',
    paneKey,
    worktreeId,
  };
  const workspace = {
    id: worktreeId,
    name: 'Preview',
    path: path.join(ssh.remoteHome, 'preview'),
    branch: 'feat/report',
  };
  const transcript = path.join(ssh.remoteHome, 'chat.json');
  const update = (entries: unknown[]) => {
    writeFileSync(transcript, JSON.stringify({ ok: true, result: { ...agent, entries } }));
  };
  update([
    { kind: 'tool', name: 'ask_question', state: 'running' },
    { kind: 'question', pending: true, text: questions.map((q) => q.question).join('\n') },
  ]);

  // The CLI supplies flattened question text. Its bundled runtime supplies
  // options and the existing queue, bound to the same chat, pane and worktree.
  const cli = path.join(ssh.remoteHome, '.local', 'out', 'cli');
  mkdirSync(path.join(cli, 'runtime'), { recursive: true });
  symlinkSync(process.execPath, path.join(ssh.localBinDir, 'node'));
  writeFileSync(path.join(ssh.remoteHome, '.local', 'VERSION'), '1');
  writeFileSync(path.join(cli, 'cli-main.js'), '');
  const page = {
    sessionId: 'demo',
    items: [{ body: { kind: 'question', resolution: { state: 'pending' }, questions } }],
    queuedMessages: [{ body: { blocks: [{ type: 'text', text: 'Earlier follow-up' }] } }],
  };
  writeFileSync(
    path.join(cli, 'runtime', 'client.js'),
    `
exports.RuntimeClient = class {
  async call(method, args) {
    if (method === 'agent.show' && args.id === 'sample-chat')
      return { ok: true, result: ${JSON.stringify({ ...agent, places: [{ paneKey, worktreeId }] })} };
    if (method === 'agentSession.history' && args.sessionId === 'demo')
      return { ok: true, result: { ok: true, page: ${JSON.stringify(page)} } };
    throw Error('Unexpected request');
  }
};
`
  );
  writeFileSync(
    path.join(ssh.localBinDir, 'orca-ide'),
    `#!/bin/sh
case "$1 $2" in
  "worktree list") echo '${JSON.stringify([workspace])}' ;;
  "agent list") echo '${JSON.stringify([agent])}' ;;
  "agent read") cat "$HOME/chat.json" ;;
  "agent send")
    printf '%s\\n' "$*" >> "$HOME/sends"
    target=sample-chat
    if [ "$4" = "--text=Wrong receipt" ]; then target=different-chat; fi
    printf '{"ok":true,"result":{"status":"accepted","receipt":{"delivery":"admitted_queued","orcaSessionId":"%s"}}}\\n' "$target"
    ;;
  *) echo '{"ok":true,"result":[]}' ;;
esac
`,
    { mode: 0o700 }
  );
  return update;
}

async function openProject(
  screen: Screen,
  electron: Electron,
  ssh: LoopbackSshServer,
  repository?: string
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
  if (repository) {
    await screen.getByLabel('Git repository on the server').fill(repository);
  } else {
    await screen.getByRole('button', 'Orca projects').tap();
    await screen.getByLabel('Remote Orca CLI path').fill(path.join(ssh.localBinDir, 'orca-ide'));
  }
  await screen.getByRole('button', 'Add project').tap();
  await screen.getByRole('button', 'Project actions for Chat demo').tap();
  await expect(screen.getByText(/Relay v\d+\.\d+\.\d+/)).toBeVisible({ timeout: 20_000 });
  await electron.keyboard.press('Escape');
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
    await screen.getByRole('article', 'demo-app-feature').getByRole('button', 'Agent').tap();
    const initial = `Read (${docsUrl}).`;
    await screen.getByLabel('Initial prompt').fill(initial);
    await screen.getByLabel('Title (optional)').fill('Local review');
    await screen.getByRole('button', 'Start agent').tap();
    await expect(screen.getByRole('tab', /^Local review · /)).toBeSelected({ timeout: 15_000 });
    await expect(screen.getByText('Claude is working')).toBeVisible();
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

test('shows Orca questions, reconciles queued follow-ups and keeps drafts on ambiguous delivery', {
  tags: ['app', 'terminals', 'workspaces'],
  platforms: ['electron'],
}, async ({ screen, electron }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'benri-orca-'));
  const ssh = await startLoopbackSshServer(root);
  try {
    const update = installOrca(ssh);
    await openProject(screen, electron, ssh);
    const workspace = screen.getByRole('button', 'Preview');
    await expect(workspace).toHaveAttribute(
      'aria-description',
      /feat\/report · .*1 session · Antigravity · Needs input/
    );
    await expect(
      electron.locator('.sidebar-workspace-agents [title="Antigravity · Needs input"] svg')
    ).toBeVisible();
    await workspace.tap();
    const chatTab = screen.getByRole('tab', /^Format review · Preview · /);
    await chatTab.tap();
    const card = screen.getByRole('region', 'Waiting for your answer');
    await expect(card).toContainText('Which format?');
    await expect(card).toContainText('Portable report', { timeout: 12_000 });
    await expect(card.getByRole('button', 'Previous question')).toBeDisabled();
    await card.getByRole('button', 'Next question').tap();
    await expect(card).toContainText('2 of 2');
    await expect(card).toContainText('Only changed files');
    await expect(card.getByRole('button', 'Next question')).toBeDisabled();
    await expect(screen.getByText('ask_question')).toHaveCount(0);

    const pending = screen.getByRole('region', 'Pending messages');
    await expect(pending).toContainText('Earlier follow-up');
    const composer = screen.getByLabel('Message Antigravity');
    const queue = screen.getByRole('button', 'Queue message');
    await composer.fill('Wrong receipt');
    await queue.tap();
    await expect(screen.getByRole('alert')).toContainText('Delivery unconfirmed');
    await expect(composer).toHaveValue('Wrong receipt');
    await expect(pending).not.toContainText('Wrong receipt');
    await composer.fill('New follow-up');
    await queue.tap();
    await expect(pending.getByText('Queued in Orca')).toHaveCount(2);
    await expect(pending).toContainText('New follow-up');
    await expect(pending.getByRole('button', 'Steer')).toHaveCount(0);
    await composer.fill('Still typing');
    await screen.getByRole('button', /^Chat demo\b/).tap();
    await workspace.tap();
    await chatTab.tap();
    await expect(composer).toHaveValue('Still typing');
    await expect(pending).toContainText('New follow-up');
    const sent = readFileSync(path.join(ssh.remoteHome, 'sends'), 'utf8').trim().split('\n');
    expect(sent).toEqual([
      'agent send --id=sample-chat --text=Wrong receipt --json',
      'agent send --id=sample-chat --text=New follow-up --json',
    ]);

    update([
      { kind: 'question', pending: false, text: 'Which format?' },
      { kind: 'message', role: 'user', text: 'Earlier follow-up' },
      { kind: 'message', role: 'user', text: 'New follow-up' },
      { kind: 'approval', pending: true, text: 'Write report?' },
    ]);
    const approval = screen.getByRole('region', 'Approval needed');
    await expect(approval).toContainText('Write report?', { timeout: 12_000 });
    await expect(pending).toHaveCount(0);
    await expect(card).toHaveCount(0);
    const history = screen.getByRole('region', 'Message history');
    await expect(history.getByText('New follow-up')).toHaveCount(1);
    await expect(history).toContainText('Which format?');
    // An older CLI without matching history still shows the plain question.
    update([{ kind: 'question', pending: true, text: 'Another question?' }]);
    await expect(card).toContainText('Another question?', { timeout: 12_000 });
    await expect(approval).toHaveCount(0);
    await expect(card).not.toContainText('Portable report');
    await expect(composer).toHaveValue('Still typing');
  } finally {
    await ssh.close();
    rmSync(root, { recursive: true, force: true });
  }
});
