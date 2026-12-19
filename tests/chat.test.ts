import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { sendAgentMessage } from '../electron/services/orca';
import { parseAgentDelivery, parseAgentTranscriptJson } from '../electron/services/orca-chat';
import { relayStreamEvent } from '../electron/services/relay-events';
import * as ssh from '../electron/services/ssh';
import type { AgentMessageRequest, ProjectConfig } from '../src/shared/types';

const project: ProjectConfig = {
  id: 'project',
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
const request: AgentMessageRequest = {
  projectId: project.id,
  sessionId: 'session-1',
  now: false,
  text: "--now\nDon't expand $HOME or `pwd` or $(pwd).\n日本語",
};
const response: ssh.ExecResult = {
  ok: true,
  stdout: '{"ok":true,"result":{"accepted":true,"queued":true}}',
  stderr: '',
  exitCode: 0,
  durationMs: 5,
  error: null,
};

afterEach(() => mock.restore());

describe('Orca chat payloads', () => {
  it('keeps structured choices and only treats explicit requests as pending', () => {
    const parse = (entries: unknown) =>
      parseAgentTranscriptJson('demo', JSON.stringify({ ok: true, result: { entries } }));
    const question = {
      kind: 'question',
      pending: true,
      questions: [
        { question: 'Format?', options: ['Text', null, { label: 'PDF', description: 'Print' }] },
        { question: 'Scope?' },
      ],
    };
    const chat = parse([question, { kind: 'approval', pending: 'false' }]);
    expect(chat.state).toBe('waiting');
    expect(chat.entries[0]).toMatchObject({
      text: 'Format?\nScope?',
      questions: [
        {
          question: 'Format?',
          options: [{ label: 'Text' }, { label: 'PDF', description: 'Print' }],
        },
        { question: 'Scope?', options: [] },
      ],
    });
    expect(chat.entries[1].pending).toBe(false);
    expect(parse([question, { kind: 'approval', pending: true }]).state).toBe('blocked');
    expect(parse({}).ok).toBe(false);
  });

  it('distinguishes submitted, queued and unknown delivery receipts for prefixed sessions', () => {
    function receipt(delivery: string) {
      const result = { status: 'accepted', receipt: { delivery, orcaSessionId: 'demo' } };
      const stdout = JSON.stringify({ ok: true, result });
      return parseAgentDelivery({ ...response, stdout }, 'orca_session_id:demo');
    }
    expect(receipt('admitted_submitted')).toEqual({ ok: true, queued: false });
    expect(receipt('admitted_queued')).toEqual({ ok: true, queued: true });
    expect(receipt('unknown').ok).toBe(false);
  });
});

describe('Orca chat replies', () => {
  it('uses the selected session and paired environment and queues by default', async () => {
    const local = spyOn(ssh, 'execLocal').mockResolvedValue(response);
    expect(await sendAgentMessage(project, request)).toEqual({ ok: true, queued: true });
    expect(local).toHaveBeenCalledTimes(1);
    expect(local.mock.calls[0][0]).toBe(project.orcaBinaryPath);
    expect(local.mock.calls[0][1]).toEqual([
      'agent',
      'send',
      '--id=session-1',
      `--text=${request.text}`,
      '--json',
      '--environment',
      'Paired host',
    ]);
  });

  it('preserves the entire message as one argument over SSH and opts into steering explicitly', async () => {
    // Run the generated remote script against an isolated shell function, without SSH.
    const remote = spyOn(ssh, 'execRemote').mockResolvedValue(response);
    await sendAgentMessage(
      { ...project, orcaMode: 'remote-ssh', orcaBinaryPath: 'mock_orca' },
      { ...request, now: true }
    );
    expect(remote).toHaveBeenCalledTimes(1);
    const script = `mock_orca() { printf "%s\\0" "$@"; }\n${remote.mock.calls[0][1]}`;
    const result = await ssh.execLocal('/bin/sh', ['-c', script]);
    expect(result.stdout.split('\0')).toEqual([
      'agent',
      'send',
      '--id=session-1',
      `--text=${request.text}`,
      '--json',
      '--now',
      '',
    ]);
  });

  it('rejects empty text, missing sessions and mismatched projects before dispatch', async () => {
    const local = spyOn(ssh, 'execLocal').mockResolvedValue(response);
    for (const invalid of [
      { text: ' \n' },
      { text: 'a\0b' },
      { sessionId: '' },
      { projectId: 'other' },
    ]) {
      expect((await sendAgentMessage(project, { ...request, ...invalid })).ok).toBe(false);
    }
    expect(local).not.toHaveBeenCalled();
  });

  it('reports refusals and ambiguous delivery without retrying or leaking the command', async () => {
    const local = spyOn(ssh, 'execLocal')
      .mockResolvedValueOnce({
        ...response,
        ok: false,
        stdout: '{"ok":false,"error":{"message":"Chat closed"}}',
      })
      .mockResolvedValueOnce({
        ...response,
        ok: false,
        stdout: '',
        error: `Command failed ${request.text}`,
      })
      .mockResolvedValueOnce({ ...response, stdout: '{"ok":true,"result":{"accepted":false}}' })
      .mockResolvedValueOnce({ ...response, stdout: '{"unexpected":"response"}' });
    expect(await sendAgentMessage(project, request)).toEqual({ ok: false, error: 'Chat closed' });
    const unknown = await sendAgentMessage(project, request);
    expect(unknown.ok).toBe(false);
    expect(JSON.stringify(unknown)).not.toContain('Command failed');
    expect((await sendAgentMessage(project, request)).ok).toBe(false);
    expect((await sendAgentMessage(project, request)).ok).toBe(false);
    expect(local).toHaveBeenCalledTimes(4);
  });
});

describe('Benri chat MCP status', () => {
  it('keeps valid servers from a /mcp turn and drops malformed ones', () => {
    const event = relayStreamEvent({
      type: 'benri_agent_state',
      subId: 'sub',
      state: 'done',
      entries: [
        { kind: 'message', role: 'assistant', text: '2 MCP servers', servers: [{ name: 'x' }] },
        {
          kind: 'mcp',
          servers: [
            { name: ' tracker ', status: 'needs-auth', source: 'project' },
            { name: 'docs', status: 7 },
            { status: 'failed' },
            'bogus',
            { name: 'n'.repeat(500), status: 'connected' },
          ],
        },
        { kind: 'mcp', servers: 'bogus' },
      ],
    });
    const entries = event?.entries ?? [];
    expect(entries[0].servers).toBeUndefined();
    expect(entries[1].servers).toEqual([
      { name: 'tracker', status: 'needs-auth', source: 'project' },
      { name: 'docs', status: 'unknown', source: null },
      { name: 'n'.repeat(200), status: 'connected', source: null },
    ]);
    expect(entries[2].servers).toBeUndefined();
  });
});
