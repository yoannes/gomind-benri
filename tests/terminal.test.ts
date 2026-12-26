import { afterEach, describe, expect, it, mock } from 'bun:test';
import { parseTerminalReceipt, RelayManager } from '../electron/services/relay-manager';
import type { ProjectConfig, TerminalInput, TerminalInputRequest } from '../src/shared/types';

const project: ProjectConfig = {
  id: 'p',
  name: 'Test',
  connectionType: 'ssh',
  serverAddress: '',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: '',
};
const target = { projectId: project.id, subId: 'sub', handle: 'benri-term-1' };
const request: TerminalInputRequest = { ...target, input: { kind: 'line', text: 'echo hello' } };
const receipt = (handle: string, accepted = true) =>
  JSON.stringify({ ok: true, result: { send: { handle, accepted } } });
const manager = new RelayManager({
  onStatus() {},
  onHostContainers() {},
  onStreamEvent() {},
});

function subscribe(ack = receipt(target.handle)) {
  const send = mock(async (_msg: unknown) => ack);
  const relay = {
    getProject: () => project,
    getStatus: () => ({ state: 'connected' }),
    subscribeRemote: mock(() => {}),
    unsubscribeRemote: mock(() => {}),
    stop: mock(() => {}),
    callRpc: send,
  };
  const relays: Map<string, typeof relay> = Reflect.get(manager, 'relays');
  relays.set(project.id, relay);
  manager.subscribeInspector(project, { ...target, kind: 'terminal' });
  return () => send.mock.calls;
}

afterEach(() => {
  manager.stopAll();
  mock.restore();
});

describe('Benri terminal input', () => {
  it('forwards literal input to the subscribed terminal', async () => {
    const sends = subscribe();
    const inputs: TerminalInput[] = [
      { kind: 'line', text: "--help $(pwd) 'hello' 日本語" },
      { kind: 'line', text: '' },
      { kind: 'keys', text: 'a\t\x1b[A\r' },
      { kind: 'interrupt' },
      { kind: 'resize', cols: 100, rows: 30 },
    ];
    for (const input of inputs) {
      expect(await manager.sendTerminalInput(project, { ...target, input })).toEqual({ ok: true });
      expect(sends().at(-1)?.[0]).toEqual({ type: 'terminal_input', subId: target.subId, input });
    }
  });
  it('rejects mismatched targets, malformed commands and closed subscriptions', async () => {
    const sends = subscribe();
    for (const invalid of [{ projectId: 'other' }, { subId: 'old' }, { handle: 'term_2' }]) {
      expect((await manager.sendTerminalInput(project, { ...request, ...invalid })).ok).toBe(false);
    }
    const changed = { ...project, serverAddress: 'other', updatedAt: 'changed' };
    expect((await manager.sendTerminalInput(changed, request)).ok).toBe(false);
    for (const text of ['a\0b', 'a\rb', 'a\nb']) {
      expect(
        (await manager.sendTerminalInput(project, { ...target, input: { kind: 'line', text } })).ok
      ).toBe(false);
    }
    expect(
      (
        await manager.sendTerminalInput(project, {
          ...target,
          input: { kind: 'resize', cols: -1, rows: 30 },
        })
      ).ok
    ).toBe(false);
    manager.unsubscribeInspector(target.subId);
    expect((await manager.sendTerminalInput(project, request)).ok).toBe(false);
    expect(sends()).toHaveLength(0);
  });

  it('never retries an unconfirmed write or dispatches concurrent duplicates', async () => {
    const sends = subscribe('Unstructured error containing a private command');
    const pending = manager.sendTerminalInput(project, request);
    expect((await manager.sendTerminalInput(project, request)).ok).toBe(false);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private command');
    expect(sends()).toHaveLength(1);
  });

  it('requires a positive acknowledgement for the exact terminal', () => {
    for (const raw of [
      receipt('term_2'),
      receipt(target.handle, false),
      '{"ok":true}',
      '{"ok":false}',
      '',
    ]) {
      expect(parseTerminalReceipt(target.handle, raw).ok).toBe(false);
    }
  });
});
