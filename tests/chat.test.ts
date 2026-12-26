import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mcpAuthorization } from '../electron/services/mcp-login';
import { sendAgentMessage } from '../electron/services/orca';
import { parseAgentDelivery, parseAgentTranscriptJson } from '../electron/services/orca-chat';
import { ProjectChatService } from '../electron/services/project-chat-tools';
import { relayStreamEvent } from '../electron/services/relay-events';
import { mergeSessions } from '../electron/services/session-merge';
import * as ssh from '../electron/services/ssh';
import { chatTurns } from '../src/renderer/components/chat-activity';
import { emptyDraft, updateDraft } from '../src/renderer/components/chat-draft';
import {
  quoteTextToNode,
  serializeChatDoc,
  splitMessageSegments,
  textToChatDoc,
} from '../src/renderer/components/chat-markdown';
import { splitMcpHistory } from '../src/renderer/components/chat-mcp';
import type {
  AgentMessageRequest,
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProjectSnapshot,
} from '../src/shared/types';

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

describe('Agent activity in the transcript', () => {
  const prompt = { kind: 'message', role: 'user', text: 'Review this' };
  const reply = (text: string) => ({ kind: 'message', role: 'assistant', text });
  const tool = (state: string) => ({ kind: 'tool', name: 'shell', state });

  it('keeps the latest text per prompt visible as tools run and follow-ups arrive', () => {
    const live = [prompt, reply('Checking'), tool('failed'), tool('running')];
    const [running] = chatTurns(live);
    expect(running.updates).toBe(0);
    expect(running.blocks.map((block) => block.type)).toEqual(['message', 'tools']);
    const [first, next] = chatTurns([
      ...live,
      reply('Fixed'),
      prompt,
      reply('Reviewing again'),
      tool('interrupted'),
    ]);
    expect(first.key).toBe(running.key);
    expect(next.key).not.toBe(first.key);
    expect(first.updates).toBe(1);
    expect(first.blocks.map((block) => block.type)).toEqual(['update', 'tools', 'message']);
    expect(first.tools.map((item) => item.state)).toEqual(['failed', 'running']);
    expect(next.blocks.map((block) => block.type)).toEqual(['message', 'tools']);
    expect(next.tools.map((item) => item.state)).toEqual(['interrupted']);
  });

  it('preserves notices, resolved requests and the latest response in partial history', () => {
    const entries = [
      tool('completed'),
      reply('Checking'),
      { kind: 'approval', text: 'Allow changes?' },
      { kind: 'question', text: 'Which branch?' },
      { ...reply('Access needed'), state: 'blocked' },
      { kind: 'message', role: 'system', text: 'Denied' },
      reply('Cannot continue'),
      reply('   '),
      { kind: 'tool', name: 'ask_question', state: 'running' },
      { kind: 'question', text: 'Retry?', pending: true },
    ];
    const [turn] = chatTurns(entries);
    expect(turn.tools).toHaveLength(1);
    expect(turn.updates).toBe(1);
    expect(turn.blocks.flatMap((block) => (block.type === 'message' ? [block.text] : []))).toEqual([
      'Allow changes?',
      'Which branch?',
      'Access needed',
      'Denied',
      'Cannot continue',
    ]);
  });

  it('does not add activity for a plain answer or merge adjacent prompts', () => {
    expect(chatTurns([])).toEqual([]);
    const turns = chatTurns([prompt, prompt, reply('Done')]);
    expect(turns.map((turn) => turn.keys)).toEqual([[], []]);
    expect(turns[0].blocks).toHaveLength(0);
    expect(turns[1].blocks).toHaveLength(1);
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

  it('keeps saved bare MCP checks out of the conversation and preserves the latest status', () => {
    const original = { kind: 'message', role: 'assistant', text: 'The review is complete.' };
    const check = { kind: 'message', role: 'user', text: ' /mcp ' };
    const summary = { kind: 'message', role: 'assistant', text: '1 MCP server: 1 connected.' };
    const followUp = { kind: 'message', role: 'user', text: '/mcp reconnect tracker' };
    const reply = { kind: 'message', role: 'assistant', text: 'Reconnected.' };
    const unavailable = { kind: 'message', role: 'system', text: 'Could not check MCP.' };
    const servers = [{ name: 'tracker', status: 'connected', source: 'project' }];
    const snapshot = { kind: 'mcp', servers };
    const data = splitMcpHistory([
      original,
      check,
      summary,
      snapshot,
      followUp,
      reply,
      check,
      unavailable,
    ]);
    expect(data.history).toEqual([original, followUp, reply]);
    expect(data.status).toEqual({
      entryCount: 8,
      latest: { index: 3, servers },
      command: { index: 6, replied: true },
    });
    expect(data.mcpTurn).toBe(true);
    expect(splitMcpHistory([check, snapshot, followUp]).mcpTurn).toBe(false);
    expect(splitMcpHistory([check, { kind: 'mcp', servers: [] }]).status.latest?.servers).toEqual(
      []
    );
  });
});

describe('Claude MCP browser authorization', () => {
  const params = new URLSearchParams({
    client_id: 'example',
    state: 's'.repeat(43),
    response_type: 'code',
    redirect_uri: 'http://localhost:55305/callback',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
  });
  const link = `https://example.test/authorize?${params.toString()}`;

  it('only accepts a single PKCE challenge with a loopback callback and state', () => {
    expect(mcpAuthorization(link)?.callback?.port).toBe(55305);
    expect(mcpAuthorization(link.replace('localhost', '127.0.0.1'))?.callback?.hostname).toBe(
      '127.0.0.1'
    );
    for (const bad of [
      link.replace('https:', 'file:'),
      link.replace('example.test', 'admin@example.test'),
      link.replace('localhost', 'localhost.example.test'),
      link.replace('55305', '22'),
      link.replace('55305', '65536'),
      link.replace('callback', 'admin'),
      link.replace('S256', 'plain'),
      link.replace('state=', 'other='),
      `${link}&state=other`,
      `${link}&redirect_uri=http://localhost:4444/callback`,
      `${link}\n`,
      `${link}#fragment`,
    ])
      expect(mcpAuthorization(bad)).toBeNull();
  });

  it('limits browser-only links to the Claude.ai origin', () => {
    expect(mcpAuthorization('https://claude.ai/settings')?.callback).toBeNull();
    expect(mcpAuthorization('https://claude.ai.example.test/settings')).toBeNull();
    expect(mcpAuthorization('https://claude.ai/?redirect_uri=https://example.test')).toBeNull();
  });
});

describe('rich chat markdown & drafts', () => {
  it('serializes rich Tiptap documents cleanly to Markdown', () => {
    const quote = quoteTextToNode('first line\r\nsecond line\r\n\r\nnext para');
    expect(quote).not.toBeNull();
    const doc = {
      type: 'doc',
      content: [
        quote ?? { type: 'paragraph' },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Check ' },
            { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' and ' },
            { type: 'text', text: 'a `b` c', marks: [{ type: 'code' }] },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1;' }],
        },
        { type: 'paragraph' },
      ],
    };
    expect(serializeChatDoc(doc)).toBe(
      [
        '> first line',
        '> second line',
        '>',
        '> next para',
        '',
        'Check **bold** and ``a `b` c``',
        '',
        '- one',
        '- two',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n')
    );
    expect(serializeChatDoc({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('');
  });

  it('collapses extra blank lines and empty paragraphs around lists and blocks', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'Intro line:   ' }] },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: '   ' }] },
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
            },
          ],
        },
        { type: 'paragraph' },
        { type: 'paragraph' },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Next' },
            { type: 'hardBreak' },
            { type: 'hardBreak' },
            { type: 'hardBreak' },
            { type: 'text', text: 'question?' },
          ],
        },
        { type: 'paragraph' },
      ],
    };
    expect(serializeChatDoc(doc)).toBe(
      ['Intro line:', '', '1. first', '2. second', '', 'Next', '', 'question?'].join('\n')
    );
  });

  it('splits quoted segments anywhere in a user message and converts plain text to docs', () => {
    const message = '> first quote\n> line two\n\nReply 1\n\n> second quote\n\nReply 2';
    expect(splitMessageSegments(message)).toEqual([
      { type: 'quote', text: 'first quote\nline two' },
      { type: 'text', text: 'Reply 1' },
      { type: 'quote', text: 'second quote' },
      { type: 'text', text: 'Reply 2' },
    ]);
    expect(splitMessageSegments('Check a > b and >nospace')).toEqual([
      { type: 'text', text: 'Check a > b and >nospace' },
    ]);

    const restored = textToChatDoc('> quoted\n\nfollow up');
    expect(serializeChatDoc(restored)).toBe('> quoted\n\nfollow up');
  });

  it('preserves rich Tiptap draft docs across edits and restores them on failed send', () => {
    const richDoc = {
      type: 'doc',
      content: [
        quoteTextToNode('quoted text') ?? { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'Explain this' }] },
      ],
    };
    const wire = serializeChatDoc(richDoc);
    let draft = updateDraft(emptyDraft, { type: 'edit', text: wire, doc: richDoc });
    draft = updateDraft(draft, { type: 'send', id: 'send-1', text: wire, entries: [] });
    expect(draft.text).toBe('');
    expect(draft.doc).toBeUndefined();

    const failed = updateDraft(draft, {
      type: 'receipt',
      id: 'send-1',
      result: { ok: false, error: 'Offline' },
    });
    expect(failed.text).toBe(wire);
    expect(failed.doc).toEqual(richDoc);
    expect(failed.error).toBe('Offline');
  });
});

describe('project chat workspace tools and session isolation', () => {
  const workspace = (patch: Partial<OrcaWorkspaceInfo>): OrcaWorkspaceInfo => ({
    id: 'ws-main',
    repoId: null,
    name: 'repo',
    kind: 'git',
    path: '/repo',
    branch: 'main',
    isMainWorktree: true,
    isBaseBranch: true,
    terminals: [],
    agents: [],
    linkedContainerIds: [],
    lastActivityAt: null,
    ...patch,
  });

  it('keeps project chat sessions in projectChats and out of workspace cards', () => {
    const target: Pick<ProjectSnapshot, 'workspaces' | 'orphanTerminals' | 'projectChats'> = {
      workspaces: [workspace({})],
      orphanTerminals: [],
    };
    mergeSessions(target, {
      ok: true,
      agents: [
        {
          sessionId: 'benri-agent-proj1',
          source: 'benri',
          owned: true,
          kind: 'chat',
          agentType: 'claude',
          state: 'working',
          title: 'Ask GoMind',
          worktreeId: null,
          worktreePath: '/repo',
          terminalHandle: null,
          paneKey: null,
          lastPrompt: 'List tasks',
          lastReply: null,
          projectChat: true,
        },
        {
          sessionId: 'benri-agent-ws1',
          source: 'benri',
          owned: true,
          kind: 'chat',
          agentType: 'claude',
          state: 'done',
          title: 'Regular session',
          worktreeId: null,
          worktreePath: '/repo',
          terminalHandle: null,
          paneKey: null,
          lastPrompt: 'Hi',
          lastReply: 'Done',
        },
      ],
      terminals: [],
    });
    expect(target.projectChats?.map((c) => c.sessionId)).toEqual(['benri-agent-proj1']);
    expect(target.workspaces[0].agents.map((a) => a.sessionId)).toEqual(['benri-agent-ws1']);
  });

  it('enforces owner checks and routes workspace tool calls safely', async () => {
    const rootWs = workspace({});
    const featureWs = workspace({
      id: 'ws-feat',
      name: 'go-148',
      path: '/repo-go-148',
      branch: 'go-148',
      isMainWorktree: false,
    });
    const snapshot = {
      projectId: project.id,
      connected: true,
      workspaces: [rootWs, featureWs],
      orphanTerminals: [],
    } as unknown as ProjectSnapshot;
    const createMock = mock(async () => ({ ok: true as const, workspaceId: featureWs.id }));
    const removeMock = mock(async () => ({
      ok: true as const,
      workspaceId: featureWs.id,
      branchDeleted: true,
    }));
    const service = new ProjectChatService({
      getProject: (id) => (id === project.id ? { ...project, sharedRelay: true } : undefined),
      monitor: {
        getAllSnapshots: () => ({ [project.id]: snapshot }),
        pollProject: async () => snapshot,
        applyProjectChat: () => {},
      },
      auth: {
        getStatus: () => ({
          connected: true,
          mcpUrl: 'https://gomind.test/mcp',
          user: { id: 'u1', name: 'Yo', email: 'yo@test' },
          collections: [],
          clientId: null,
          error: null,
        }),
        getMcpConnection: async () => null,
      },
      tasks: {
        getSnapshot: () => ({
          projectId: project.id,
          configured: false,
          collection: null,
          config: null,
          tasks: [],
          syncing: false,
          fetchedAt: null,
          error: null,
          source: null,
        }),
        syncProject: async () => ({
          projectId: project.id,
          configured: false,
          collection: null,
          config: null,
          tasks: [],
          syncing: false,
          fetchedAt: null,
          error: null,
          source: null,
        }),
      },
      taskWorkspaces: { create: createMock },
      workspaceRemove: { remove: removeMock },
      relay: {
        isConnected: () => true,
        sharedOwner: () => 'ssh-1',
        listAccounts: async () => ({ ok: true, accounts: [] }),
        startBenriAgent: async () => ({ ok: true, sessionId: 'benri-agent-1' }),
        listBenriSessions: async () => ({ ok: true, agents: [], terminals: [], error: null }),
      },
    });

    const wrongOwner = await service.executeHostTool(project.id, {
      callId: 'c1',
      sessionId: 'benri-agent-proj1',
      ownerUserId: 'ssh-other',
      action: 'list_workspaces',
      params: {},
    });
    expect(wrongOwner.ok).toBe(false);

    const listed = await service.executeHostTool(project.id, {
      callId: 'c2',
      sessionId: 'benri-agent-proj1',
      ownerUserId: 'ssh-1',
      action: 'list_workspaces',
      params: {},
    });
    expect(listed.ok).toBe(true);

    const created = await service.executeHostTool(project.id, {
      callId: 'c3',
      sessionId: 'benri-agent-proj1',
      ownerUserId: 'ssh-1',
      action: 'create_workspace',
      params: { taskId: 'GO-148' },
    });
    expect(created.ok).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);

    const removed = await service.executeHostTool(project.id, {
      callId: 'c4',
      sessionId: 'benri-agent-proj1',
      ownerUserId: 'ssh-1',
      action: 'remove_workspace',
      params: { branch: 'go-148', deleteBranch: true },
    });
    expect(removed.ok).toBe(true);
    expect(removeMock).toHaveBeenCalledWith({
      projectId: project.id,
      workspaceId: 'ws-feat',
      deleteBranch: true,
      force: false,
      runHooks: true,
    });
  });
});
