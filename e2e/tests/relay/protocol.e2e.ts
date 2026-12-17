import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'e2e';
import { z } from 'zod';
import { spawnRelayClient } from '../../stack/relay-client.ts';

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
