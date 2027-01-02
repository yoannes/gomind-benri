import { afterEach, describe, expect, it, mock } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GomindAuthService } from '../electron/services/gomind-auth';
import { mcpAuthorization } from '../electron/services/mcp-login';
import { ProjectChatService } from '../electron/services/project-chat-tools';
import { relayStreamEvent } from '../electron/services/relay-events';
import { mergeSessions } from '../electron/services/session-merge';
import { needsAccountSignIn, pickSignInTarget } from '../src/renderer/account-auth';
import { chatTurns } from '../src/renderer/components/chat-activity';
import { codeLanguage } from '../src/renderer/components/chat-code-language';
import { emptyDraft, updateDraft } from '../src/renderer/components/chat-draft';
import {
  quoteTextToNode,
  serializeChatDoc,
  splitMessageSegments,
  textToChatDoc,
} from '../src/renderer/components/chat-markdown';
import { splitMcpHistory } from '../src/renderer/components/chat-mcp';
import { validChatImages } from '../src/shared/chat-images';
import type { ProjectConfig, ProjectSnapshot, WorkspaceInfo } from '../src/shared/types';

const project: ProjectConfig = {
  id: 'project',
  name: 'Test',
  connectionType: 'ssh',
  serverAddress: '',
  repositoryPath: '/demo',
  pollIntervalSec: 10,
  createdAt: '',
  updatedAt: '',
};
afterEach(() => mock.restore());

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

describe('Benri chat context', () => {
  it('only exposes a bounded suggestion on completed, writable native chats', () => {
    function parse(value: unknown, fields: Record<string, unknown> = {}) {
      return relayStreamEvent({
        type: 'benri_agent_state',
        provider: 'codex',
        state: 'done',
        chat: { promptSuggestion: value },
        ...fields,
      })?.chat?.promptSuggestion;
    }
    expect(parse(' next step ')).toBe('next step');
    expect(parse('run tests', { provider: 'claude' })).toBe('run tests');
    expect(parse('private', { readOnly: true })).toBeUndefined();
    expect(parse('stale', { state: 'working' })).toBeUndefined();
    expect(parse('unknown', { provider: 'grok' })).toBeUndefined();
    for (const invalid of ['NO_PREDICTION', ' ', 'two\nlines', 'x'.repeat(1001), {}]) {
      expect(parse(invalid)).toBeUndefined();
    }
  });

  it('limits chat metadata to valid provider settings and bounded token counts', () => {
    const event = {
      type: 'benri_agent_state',
      provider: 'antigravity',
      chat: {
        model: 'test-model',
        reasoningEffort: 'high',
        estimated: true,
        usedTokens: 500,
        windowTokens: 1000,
        turnInputTokens: 5000,
      },
    };
    expect(relayStreamEvent(event)?.chat).toEqual(event.chat);
    expect(relayStreamEvent({ ...event, readOnly: true })?.chat).toBeNull();
    expect(relayStreamEvent({ type: event.type })?.chat).toBeNull();
    const invalid = relayStreamEvent({
      ...event,
      chat: {
        model: 'bad id',
        reasoningEffort: 'minimal',
        estimated: 'yes',
        usedTokens: -2,
        windowTokens: 0,
        turnInputTokens: 1e30,
        extra: 'private',
      },
    })?.chat;
    expect(invalid).toEqual({ estimated: false });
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
  it('prefers explicit fence languages over the contents of the block', () => {
    const yaml = 'version: 1\nproject:\n  name: demo';
    expect(codeLanguage('language-yml', yaml)).toBe('yml');
    expect(codeLanguage('language-c++', yaml)).toBe('c++');
    expect(codeLanguage('language-C#', yaml)).toBe('C#');
    expect(codeLanguage('language-Text', yaml)).toBe('');
    expect(codeLanguage('language-<invalid>', yaml)).toBe('');
  });

  it('recognizes untagged snippets and leaves ambiguous output alone', () => {
    expect(codeLanguage(undefined, 'version: 1\nproject:\n  name: demo')).toBe('yaml');
    expect(codeLanguage(undefined, '  {"count": 4}')).toBe('json');
    expect(codeLanguage(undefined, 'const ready: boolean = true;')).toBe('typescript');
    expect(codeLanguage(undefined, 'def run():\n    pass')).toBe('python');
    expect(codeLanguage(undefined, 'Status: ready')).toBe('');
    expect(codeLanguage(undefined, 'https://example.test')).toBe('');
    expect(codeLanguage(undefined, '')).toBe('');
  });

  it('sends numbered image references in Markdown without embedding image data', () => {
    const image = (number: number) => ({
      type: 'chatImage',
      attrs: { number, src: 'private-data' },
    });
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [image(1), { type: 'text', text: 'Compare' }, image(2), image(3)],
        },
        { type: 'blockquote', content: [{ type: 'paragraph', content: [image(4)] }] },
      ],
    };
    expect(serializeChatDoc(doc)).toBe('[Image #1] Compare [Image #2] [Image #3]\n\n> [Image #4]');
  });

  it('rejects paths, active content, malformed and oversized attachment batches at IPC', () => {
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect(validChatImages([png])).toBe(true);
    for (const invalid of [
      null,
      [],
      ['file:///fixture.png'],
      ['https://example.org/image.png'],
      ['data:image/svg+xml;base64,AAAA'],
      [png, 3],
      [`${png}%`],
      [png.replace('png', 'jpeg')],
      new Array(5).fill(png),
      new Array(4).fill(`${png.slice(0, -4)}${'A'.repeat(1600000)}`),
    ])
      expect(validChatImages(invalid)).toBe(false);
  });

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

  it('detects sign-in errors and chooses the right provider account to re-authenticate', () => {
    expect(needsAccountSignIn('Sign in again with your selected AI provider account.')).toBe(true);
    expect(needsAccountSignIn('Sign in again in AI providers.')).toBe(true);
    expect(needsAccountSignIn('Credentials directory missing for account a. Sign in again.')).toBe(
      true
    );
    expect(needsAccountSignIn('Select your account in AI providers for shared mode.')).toBe(true);
    expect(needsAccountSignIn('Network timeout')).toBe(false);
    expect(needsAccountSignIn(null)).toBe(false);

    const accounts = [
      {
        id: 'agy-1',
        provider: 'antigravity' as const,
        ownerUserId: 'u1',
        label: 'primary@example.com',
        authMode: 'google',
        configDir: '/tmp/agy-1',
        createdAt: null,
        loggedIn: false,
        email: null,
        plan: null,
        authMethod: null,
        statusText: 'Not signed in',
      },
      {
        id: 'agy-2',
        provider: 'antigravity' as const,
        ownerUserId: 'u1',
        label: 'secondary@example.com',
        authMode: 'google',
        configDir: '/tmp/agy-2',
        createdAt: null,
        loggedIn: false,
        email: null,
        plan: null,
        authMethod: null,
        statusText: 'Not signed in',
      },
      {
        id: 'claude-1',
        provider: 'claude' as const,
        ownerUserId: 'u1',
        label: 'claude@example.com',
        authMode: 'claudeai',
        configDir: '/tmp/claude-1',
        createdAt: null,
        loggedIn: true,
        email: 'claude@example.com',
        plan: 'max',
        authMethod: 'claudeai',
        statusText: 'Signed in',
      },
    ];

    // Prefers the selected account first and exposes all signed-out candidates for switching.
    const bothOut = pickSignInTarget(accounts, 'antigravity', 'agy-2');
    expect(bothOut.existingAccount?.id).toBe('agy-2');
    expect(bothOut.candidates?.map((item) => item.id)).toEqual(['agy-2', 'agy-1']);

    // If the preferred account is already signed in, targets the remaining signed-out account directly.
    const oneOut = pickSignInTarget(
      [{ ...accounts[0], loggedIn: true }, accounts[1]],
      'antigravity',
      'agy-1'
    );
    expect(oneOut.existingAccount?.id).toBe('agy-2');
    expect(oneOut.candidates).toBeUndefined();
  });
});

describe('project chat workspace tools and session isolation', () => {
  const workspace = (patch: Partial<WorkspaceInfo>): WorkspaceInfo => ({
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
    });
  });

  it('exports persisted GoMind relay credentials and excludes session-only credentials', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-gomind-relay-creds-'));
    try {
      const cipher = {
        encrypt: async (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
        decrypt: async (data: string) => Buffer.from(data, 'base64').toString('utf8'),
      };
      const encryptedTokens = await cipher.encrypt(
        JSON.stringify({
          accessToken: 'acc-live',
          refreshToken: 'ref-live',
          clientSecret: 'sec-live',
        })
      );
      const record = {
        mcpUrl: 'https://mcp.gominddb.com',
        collection: 'GO',
        clientId: 'benri-client',
        resource: 'https://mcp.gominddb.com',
        tokenEndpoint: 'https://mcp.gominddb.com/oauth/token',
        revocationEndpoint: null,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: [],
        hasRefreshToken: true,
        serverName: 'gomind',
        serverVersion: '1.0.0',
        tools: [],
        lastVerifiedAt: new Date().toISOString(),
        encryptedTokens,
      };
      await fs.writeFile(
        path.join(dir, 'gomind-auth.json'),
        JSON.stringify({ 'proj-1': record }),
        'utf8'
      );

      const auth = new GomindAuthService(dir, async () => {}, cipher);
      await auth.ready;

      const creds = await auth.getRelayCredentials('proj-1', 'https://mcp.gominddb.com/');
      expect(creds).toMatchObject({
        mcpUrl: 'https://mcp.gominddb.com',
        resource: 'https://mcp.gominddb.com',
        tokenEndpoint: 'https://mcp.gominddb.com/oauth/token',
        clientId: 'benri-client',
        clientSecret: 'sec-live',
        accessToken: 'acc-live',
        refreshToken: 'ref-live',
      });
      expect(await auth.getRelayCredentials('proj-1', 'https://other.gominddb.com')).toBeNull();
      expect(
        await auth.getRelayCredentials('proj-1', '  HTTPS://MCP.GomindDB.com/  ')
      ).toMatchObject({
        accessToken: 'acc-live',
        refreshToken: 'ref-live',
      });

      // Adopting fresher relay tokens updates stored credentials, persists tokenUpdatedAt across restart,
      // and rejects mismatched clientId or mcpUrl.
      const futureExp = Math.floor(Date.now() / 1000) + 7200;
      const newerUpdatedAt = Math.floor(Date.now() / 1000) + 60;
      expect(
        await auth.adoptRelayTokens('proj-1', {
          mcpUrl: 'https://mcp.gominddb.com',
          clientId: 'wrong-client',
          accessToken: 'acc-wrong',
          refreshToken: 'ref-wrong',
          expiresAtSecs: futureExp,
          updatedAt: newerUpdatedAt,
        })
      ).toBe(false);
      expect(
        await auth.adoptRelayTokens('proj-1', {
          mcpUrl: 'https://mcp.gominddb.com',
          clientId: 'benri-client',
          accessToken: 'acc-rotated',
          refreshToken: 'ref-rotated',
          expiresAtSecs: futureExp,
          updatedAt: newerUpdatedAt,
        })
      ).toBe(true);

      const reloaded = new GomindAuthService(dir, async () => {}, cipher);
      await reloaded.ready;
      const afterRestart = await reloaded.getRelayCredentials('proj-1');
      expect(afterRestart).toMatchObject({
        accessToken: 'acc-rotated',
        refreshToken: 'ref-rotated',
        clientSecret: 'sec-live',
      });
      expect(afterRestart?.updatedAt).toBeGreaterThanOrEqual(newerUpdatedAt - 1);

      // When local access token is expired, pullRelayAuth lets Electron adopt a relay-refreshed token
      // instead of reusing a rotated refresh token against the OAuth server.
      await fs.writeFile(
        path.join(dir, 'gomind-auth.json'),
        JSON.stringify({
          'proj-1': {
            ...record,
            expiresAt: new Date(Date.now() - 60_000).toISOString(),
            tokenUpdatedAt: new Date(Date.now() - 3_600_000).toISOString(),
          },
        }),
        'utf8'
      );
      const expiredAuth = new GomindAuthService(dir, async () => {}, cipher);
      await expiredAuth.ready;
      expiredAuth.setRelayAuthPuller(async () => ({
        mcpUrl: 'https://mcp.gominddb.com',
        clientId: 'benri-client',
        accessToken: 'acc-from-relay',
        refreshToken: 'ref-from-relay',
        expiresAtSecs: futureExp,
        updatedAt: Math.floor(Date.now() / 1000),
      }));
      expect(await expiredAuth.getMcpConnection('proj-1')).toEqual({
        url: 'https://mcp.gominddb.com',
        token: 'acc-from-relay',
      });

      // When encryption is unavailable, loaded plaintext migrates to sessionOnly and must not export to relay disk.
      const memDir = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-gomind-session-only-'));
      try {
        const { encryptedTokens: _drop, ...metaOnly } = record;
        await fs.writeFile(
          path.join(memDir, 'gomind-auth.json'),
          JSON.stringify({
            'proj-mem': {
              ...metaOnly,
              plainTokens: { accessToken: 'mem-only', refreshToken: 'mem-ref', clientSecret: null },
            },
          }),
          'utf8'
        );
        const unavailableCipher = {
          encrypt: async () => null,
          decrypt: async () => '',
        };
        const memAuth = new GomindAuthService(memDir, async () => {}, unavailableCipher);
        await memAuth.ready;
        expect(
          await memAuth.getRelayCredentials('proj-mem', 'https://mcp.gominddb.com')
        ).toBeNull();
        expect(await memAuth.getMcpConnection('proj-mem', 'https://mcp.gominddb.com')).toEqual({
          url: 'https://mcp.gominddb.com',
          token: 'mem-only',
        });
      } finally {
        await fs.rm(memDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
