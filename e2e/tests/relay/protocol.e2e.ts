import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'e2e';
import { z } from 'zod';
import { type RelayClient, spawnRelayClient } from '../../stack/relay-client.ts';

const repoRoot =
  process.env.BENRI_REPO_ROOT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function cargoRelayVersion(): string {
  const toml = readFileSync(path.join(repoRoot, 'relay', 'Cargo.toml'), 'utf8');
  const match = toml.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error('Could not read relay version from relay/Cargo.toml');
  return match[1];
}

const helloSchema = z.object({
  type: z.literal('hello'),
  version: z.string(),
  runtime: z.literal('rust'),
  arch: z.string().min(1),
  hostname: z.string().min(1),
  os: z.string().min(1),
});

test('relay binary handshake, ping, malformed command handling, PTY lifecycle, and clean shutdown', {
  tags: ['relay'],
  platforms: ['api'],
}, async () => {
  const relay = spawnRelayClient(repoRoot);
  try {
    // RELAY-001: hello banner emits exact wire contract and matches Cargo.toml version
    const hello = await relay.waitFor((ev) => ev.type === 'hello');
    const parsedHello = helloSchema.parse(hello);
    expect(parsedHello.version).toBe(cargoRelayVersion());

    // RELAY-002: ping -> pong round trip
    relay.send({ type: 'ping' });
    const pong = await relay.waitFor((ev) => ev.type === 'pong');
    expect(typeof pong.ts).toBe('number');

    // RELAY-003 (sad): malformed JSON emits an error event without crashing the relay
    relay.sendRaw('{not valid json');
    const errEvent = await relay.waitFor((ev) => ev.type === 'error');
    expect(String(errEvent.message)).toContain('invalid command');

    // RELAY-004 (sad): terminal_input for an unknown subscription rejects cleanly
    const badInput = await relay.rpc({
      type: 'terminal_input',
      subId: 'sub-does-not-exist',
      input: { kind: 'line', text: 'echo nope' },
    });
    expect(badInput.ok).toBe(false);
    expect(String(badInput.error)).toContain('no longer connected');

    // RELAY-005 (sad): terminal_create rejects relative worktree path
    const badCreate = await relay.rpc({
      type: 'benri_terminal_create',
      worktreePath: 'relative/path',
      title: 'Bad',
      command: '',
    });
    expect(badCreate.ok).toBe(false);

    // RELAY-006: create real detached PTY terminal, subscribe, write, stream output, kill, delete
    const created = await relay.rpc({
      type: 'benri_terminal_create',
      worktreePath: relay.workDir,
      title: 'Contract Shell',
      command: '',
      cols: 100,
      rows: 30,
    });
    expect(created.ok).toBe(true);
    const handle = String((created.result as { handle?: string }).handle ?? '');
    expect(handle.startsWith('benri-term-')).toBe(true);

    const subId = 'sub-contract-1';
    relay.send({ type: 'subscribe_terminal', subId, handle, mode: 'pty' });

    let ackOk = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await relay.rpc({
        type: 'terminal_input',
        subId,
        input: { kind: 'line', text: 'echo BENRI_RELAY_CONTRACT_77' },
      });
      if (res.ok) {
        ackOk = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(ackOk).toBe(true);

    const streamEvent = await relay.waitFor(
      (ev) =>
        ev.type === 'terminal_data' &&
        ev.subId === subId &&
        typeof ev.raw === 'string' &&
        ev.raw.includes('BENRI_RELAY_CONTRACT_77'),
      10_000
    );
    expect(streamEvent.handle).toBe(handle);
    expect(streamEvent.mode).toBe('pty');
    expect(streamEvent.source).toBe('benri pty');
    expect(String(streamEvent.raw)).toContain('BENRI_RELAY_CONTRACT_77');

    const listed = await relay.rpc({ type: 'benri_sessions_list', ownerUserId: '' });
    expect(listed.ok).toBe(true);
    const terminals = (listed.result as { terminals?: Array<{ handle: string }> }).terminals ?? [];
    expect(terminals.some((t) => t.handle === handle)).toBe(true);

    relay.send({ type: 'unsubscribe', subId });
    const killed = await relay.rpc({ type: 'benri_terminal_kill', handle });
    expect(killed.ok).toBe(true);
    const deleted = await relay.rpc({
      type: 'benri_session_delete',
      ownerUserId: '',
      id: handle,
    });
    expect(deleted.ok).toBe(true);

    const afterDelete = await relay.rpc({ type: 'benri_sessions_list', ownerUserId: '' });
    const remaining =
      (afterDelete.result as { terminals?: Array<{ handle: string }> }).terminals ?? [];
    expect(remaining.some((t) => t.handle === handle)).toBe(false);

    const exitCode = await relay.close();
    expect(exitCode).toBe(0);
  } finally {
    await relay.close();
  }
});

const ownerUserId = 'owner-a';
const messageId = z.string().regex(/^[a-f0-9]{32}$/);

async function startPrivateAgent(relay: RelayClient) {
  const bin = path.join(relay.homeDir, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  // Only the first turn waits for interruption. Hold the next turn open so a
  // replay targeting the old turn can be tested against a still queued prompt.
  writeFileSync(
    path.join(bin, 'claude'),
    `#!/bin/sh
set -eu
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
[ "$1" = --print ] || exit 1
prompt=$(cat)
printf '%s\\n' "$prompt" >> prompts
if [ "$prompt" = initial ]; then
  echo '{"type":"tool_use","id":"same","name":"Inspect","session_id":"resume-demo"}'
  exec sleep 30
fi
case "$*" in *"--resume resume-demo") ;; *) exit 2 ;; esac
echo '{"type":"tool_result","tool_use_id":"same","name":"Inspect"}'
for i in $(seq 1 150); do
  if [ -f continue ]; then echo '{"type":"result","result":"Finished"}'; exit 0; fi
  sleep 0.1
done
exit 3
`,
    { mode: 0o700 }
  );
  const loginId = 'demo-login';
  const provider = 'claude';
  relay.send({ type: 'account_login_start', loginId, ownerUserId, provider });
  const login = await relay.waitFor(
    (ev) => ev.loginId === loginId && (ev.event === 'completed' || ev.event === 'error')
  );
  expect(login.event).toBe('completed');
  const started = await relay.rpc({
    type: 'benri_agent_start',
    ownerUserId,
    accountId: z.string().min(1).parse(login.accountId),
    provider,
    worktreePath: relay.workDir,
    prompt: 'initial',
  });
  expect(started.ok).toBe(true);
  return z.object({ sessionId: z.string().startsWith('benri-agent-') }).parse(started.result)
    .sessionId;
}

async function queuePrompt(relay: RelayClient, sessionId: string, text: string) {
  const reply = await relay.rpc({ type: 'benri_agent_send', sessionId, ownerUserId, text });
  expect(reply.ok).toBe(true);
  return z.object({ queued: z.literal(true), queueId: messageId }).parse(reply.result).queueId;
}

test('steers only the selected private turn and consumes each queued prompt once', {
  tags: ['relay'],
  platforms: ['api'],
}, async () => {
  const relay = spawnRelayClient(repoRoot);
  let sessionId: string | undefined;
  try {
    sessionId = await startPrivateAgent(relay);
    const subscribe = { type: 'subscribe_agent', sessionId, ownerUserId, subId: 'writer' };
    relay.send(subscribe);
    const working = await relay.waitFor((ev) => ev.subId === 'writer' && !!ev.turnId);
    expect(working.type).toBe('benri_agent_state');
    expect(working.state).toBe('working');
    expect(working.providerSessionId).toBe('resume-demo');
    const turnId = messageId.parse(working.turnId);
    const first = await queuePrompt(relay, sessionId, 'repeat');
    const second = await queuePrompt(relay, sessionId, 'middle');
    const queueId = await queuePrompt(relay, sessionId, 'repeat');
    expect(new Set([first, second, queueId]).size).toBe(3);
    const steer = { type: 'benri_agent_steer', ownerUserId, sessionId, turnId, queueId };

    // RELAY-009: Read-only clients cannot interrupt even with the right IDs.
    relay.send({ ...subscribe, ownerUserId: 'owner-b', subId: 'reader' });
    const reader = await relay.waitFor((ev) => ev.subId === 'reader');
    expect(reader.readOnly).toBe(true);
    expect(reader.turnId).toBeNull();
    for (const invalid of [
      { ownerUserId: 'owner-b' },
      { sessionId: '../other' },
      { turnId: null },
      { queueId: '0'.repeat(32) },
    ]) {
      expect((await relay.rpc({ ...steer, ...invalid })).ok).toBe(false);
    }
    expect(readFileSync(path.join(relay.workDir, 'prompts'), 'utf8')).toBe('initial\n');

    // RELAY-010: Identical messages are targeted by receipt, not their text.
    const accepted = await relay.rpc(steer);
    expect(accepted.ok).toBe(true);
    expect(accepted.result).toEqual({ accepted: true, turnId, queueId });
    const resumed = await relay.waitFor(
      (ev) => ev.subId === 'writer' && !!ev.turnId && ev.turnId !== turnId
    );
    expect(resumed.state).toBe('working');
    expect(resumed.sessionId).toBe(sessionId);
    expect((await relay.rpc({ ...steer, queueId: first })).ok).toBe(false);
    expect((await relay.rpc({ ...steer, turnId: resumed.turnId })).ok).toBe(false);
    writeFileSync(path.join(relay.workDir, 'continue'), '');
    const done = await relay.waitFor((ev) => ev.subId === 'writer' && ev.state === 'done');
    expect(done.turnId).toBeNull();
    const entries = z
      .array(
        z.object({
          queueId: messageId.optional(),
          kind: z.string(),
          state: z.string().optional(),
        })
      )
      .parse(done.entries);
    expect(entries.flatMap((e) => e.queueId ?? [])).toEqual([queueId, first, second]);
    expect(entries.filter((e) => e.kind === 'tool').map((e) => e.state)).toEqual([
      'interrupted',
      'completed',
      'completed',
      'completed',
    ]);
    expect(readFileSync(path.join(relay.workDir, 'prompts'), 'utf8')).toBe(
      'initial\nrepeat\nrepeat\nmiddle\n'
    );
    expect((await relay.rpc(steer)).ok).toBe(false);
  } finally {
    try {
      if (sessionId) await relay.rpc({ type: 'benri_session_delete', ownerUserId, id: sessionId });
    } finally {
      await relay.close();
    }
  }
});
