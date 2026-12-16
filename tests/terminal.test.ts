import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { parseTerminalReceipt } from '../electron/services/orca';
import { RelayManager } from '../electron/services/relay-manager';
import * as ssh from '../electron/services/ssh';
import type { ProjectConfig, TerminalInput, TerminalInputRequest } from '../src/shared/types';

const project: ProjectConfig = {
  id: 'p',
  name: 'Test',
  connectionType: 'ssh',
  serverAddress: '',
  orcaMode: 'local-environment',
  orcaEnvironment: 'Paired host',
  orcaBinaryPath: '/mock/Orca CLI',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: '',
};
const target = { projectId: project.id, subId: 'sub', handle: 'term_1' };
const request: TerminalInputRequest = { ...target, input: { kind: 'line', text: 'echo hello' } };
const receipt = (handle: string, accepted = true) =>
  JSON.stringify({ ok: true, result: { send: { handle, accepted } } });
const manager = new RelayManager({
  onStatus() {},
  onHostContainers() {},
  onStreamEvent() {},
});

function subscribe(ack = receipt(target.handle)) {
  const local = spyOn(ssh, 'execLocal').mockImplementation(async (_, args) => ({
    ok: true,
    exitCode: 0,
    stderr: '',
    durationMs: 1,
    error: null,
    stdout:
      args[1] === 'send' ? ack : '{"ok":true,"result":{"terminal":{"status":"running","tail":[]}}}',
  }));
  manager.subscribeInspector(project, { ...target, kind: 'terminal' });
  return () => local.mock.calls.filter(([, args]) => args[1] === 'send');
}

afterEach(() => {
  manager.stopAll();
  mock.restore();
});

describe('Orca terminal input', () => {
  it('passes one literal argument to the paired CLI and distinguishes Enter, keys and interrupt', async () => {
    const sends = subscribe();
    const text = "--help $(pwd) 'hello' 日本語";
    const cases: [TerminalInput, string[]][] = [
      [{ kind: 'line', text }, [`--text=${text}`, '--enter']],
      [{ kind: 'line', text: '' }, ['--enter']],
      [{ kind: 'keys', text: 'a\t\x1b[A\r' }, ['--text=a\t\x1b[A\r']],
      [{ kind: 'interrupt' }, ['--interrupt']],
    ];
    for (const [input, flags] of cases) {
      expect(await manager.sendTerminalInput(project, { ...target, input })).toEqual({ ok: true });
      const last = sends().at(-1);
      assert(last);
      const [bin, args] = last;
      expect(bin).toBe(project.orcaBinaryPath);
      expect(args).toEqual([
        'terminal',
        'send',
        '--terminal',
        target.handle,
        '--json',
        ...flags,
        '--environment',
        project.orcaEnvironment,
      ]);
    }
    expect(sends()).toHaveLength(cases.length);
  });

  it('rejects mismatched targets, malformed commands and closed subscriptions', async () => {
    const sends = subscribe();
    for (const invalid of [{ projectId: 'other' }, { subId: 'old' }, { handle: 'term_2' }]) {
      expect((await manager.sendTerminalInput(project, { ...request, ...invalid })).ok).toBe(false);
    }
    const changed = { ...project, orcaEnvironment: 'Another host', updatedAt: 'changed' };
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
          input: { kind: 'resize', cols: 100, rows: 30 },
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
