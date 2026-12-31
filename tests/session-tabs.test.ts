import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseGitWorktrees } from '../electron/services/git-worktrees';
import { relayAgent, relayTerminal } from '../electron/services/relay-events';
import { AgentSession } from '../src/renderer/components/AgentSession';
import {
  activateSession,
  closeTab,
  reconcileTabs,
  selectWorkspaceTabs,
  showWorkspaceOverview,
  workspaceTabs,
} from '../src/renderer/use-session-tabs';
import {
  applyClosingSessions,
  autopilotRow,
  projectSessions,
  type SessionRow,
  sessionRow,
  tabCloseAction,
  workspaceSessions,
} from '../src/renderer/workspace-sessions';
import type { AutopilotRunInfo } from '../src/shared/autopilot';
import type { AgentInfo, ProjectSnapshot, TerminalInfo } from '../src/shared/types';

function fixture() {
  const workspaces = parseGitWorktrees(
    'worktree /demo/main\0branch refs/heads/main\0\0worktree /demo/feature\0branch refs/heads/topic\0\0',
    '/demo/main'
  );
  const shell = {
    ...relayTerminal({ handle: 'dev', title: 'Shell', status: 'running' }),
    tabId: 'one',
    leafId: 'two',
  };
  workspaces[0].terminals = [
    shell,
    relayTerminal({ handle: 'setup', title: 'Setup', status: 'exited' }),
  ];
  workspaces[0].agents = [
    { ...relayAgent({ sessionId: 'attached', agentType: 'claude' }), terminalHandle: 'dev' },
    { ...relayAgent({ sessionId: 'pane', agentType: 'codex' }), paneKey: 'one:two' },
    relayAgent({ sessionId: 'dev', title: 'Review', state: 'working' }),
    { ...relayAgent({ title: 'Missing ID' }), kind: 'unknown' },
  ];
  workspaces[1].agents = [
    relayAgent({
      sessionId: 'done',
      providerSessionId: 'resumable',
      title: 'Status check',
      agentType: 'antigravity',
      state: 'done',
    }),
  ];
  const orphanTerminals = [
    shell,
    relayTerminal({ handle: 'logs', title: 'Logs', status: 'running' }),
  ];
  return { connected: true, workspaces, orphanTerminals };
}

const initial = {
  scope: 'a',
  view: null,
  remembered: {},
  visited: [],
  dismissed: [],
  extra: [],
};
const rows = Array.from(projectSessions(fixture())?.rows.values() ?? []);

function title(row: SessionRow) {
  return row.kind === 'terminal' ? row.terminal.title : row.agent.title;
}

it('opens Overview with a completed chat available and shows no session tabs on the dashboard', () => {
  const workspace = fixture().workspaces[1];
  const state = selectWorkspaceTabs(initial, workspace);
  const { active, visible } = workspaceTabs(rows, state);
  expect(visible.map(title)).toEqual(['Status check']);
  expect(active).toBeUndefined();
  expect(workspaceTabs(rows, activateSession(state, visible[0])).active).toMatchObject({
    kind: 'agent',
    agent: { sessionId: 'done', state: 'done' },
  });
  expect(workspaceTabs(rows, { ...state, view: null }).visible).toEqual([]);
});

it('keeps the session title and actions out of the chat body when switching tabs', () => {
  const [row] = workspaceSessions(fixture().workspaces[1]);
  if (row.kind !== 'agent') throw new Error('Expected a chat');
  const html = renderToStaticMarkup(
    createElement(AgentSession, {
      row,
      projectId: 'a',
      active: false,
      actionsHost: null,
      draft: { text: 'Unsent draft', outgoing: [] },
      onDraft: () => {},
    })
  );
  expect(html).toContain('aria-label="Message history"');
  expect(html).toContain('Unsent draft');
  expect(html).not.toContain('Status check');
  expect(html).not.toContain('Pause live updates');
  expect(html).not.toContain('Copy session ID');
});

it('scopes tabs to the workspace, keeps exited terminals and avoids duplicating terminal agents', () => {
  const workspace = fixture().workspaces[0];
  const state = selectWorkspaceTabs(initial, workspace);
  const { active, visible } = workspaceTabs(rows, state);
  expect(visible.map(title)).toEqual(['Review', 'Shell', 'Setup']);
  expect(visible[0].key).not.toBe(visible[1].key);
  expect(active).toBeUndefined();
  expect(state.visited).toEqual([]);
  const running = activateSession(state, visible[1]);
  expect(workspaceTabs(rows, running).active).toMatchObject({
    kind: 'terminal',
    terminal: { handle: 'dev' },
  });
  const overview = showWorkspaceOverview(running, workspace);
  expect(overview.view?.selected).toBeNull();
  expect(overview.visited).toEqual([visible[1].key]);
  expect(selectWorkspaceTabs(overview, workspace).view?.selected).toBeNull();
  expect(rows.filter((row) => row.workspaceId === null).map(title)).toEqual(['Logs']);
  expect(projectSessions({ ...fixture(), connected: false })).toBeNull();
  expect(projectSessions({ ...fixture(), connected: false, stale: true })?.rows.size).toBe(
    rows.length
  );
});

it('keeps an empty workspace selected instead of falling back to the dashboard', () => {
  const workspace = fixture().workspaces[1];
  workspace.agents = [];
  const empty = selectWorkspaceTabs(initial, workspace);
  expect(empty.view).toEqual({ workspaceId: workspace.id, selected: null });
  expect(workspaceTabs(workspaceSessions(workspace), empty).visible).toEqual([]);
});

it('keeps dismissed tabs hidden across refreshes and switches to a neighbor on deliberate close', () => {
  const [workspace, other] = fixture().workspaces;
  const state = selectWorkspaceTabs(initial, workspace);
  const { visible } = workspaceTabs(rows, state);
  const right = closeTab(activateSession(state, visible[1]), visible, visible[1].key);
  expect(right.view?.selected).toBe(visible[2].key);
  const onOther = selectWorkspaceTabs(right, other);
  expect(workspaceTabs(rows, onOther).active).toBeUndefined();
  const tabSwitch = selectWorkspaceTabs(onOther, workspace);
  const refreshed = reconcileTabs(tabSwitch, 'a', projectSessions(fixture()));
  const remaining = workspaceTabs(rows, refreshed);
  expect(remaining.visible.map(title)).toEqual(['Review', 'Setup']);
  expect(remaining.active).toMatchObject({ kind: 'terminal', terminal: { handle: 'setup' } });
  expect(refreshed.visited).toEqual([visible[2].key]);
  const left = closeTab(refreshed, remaining.visible, visible[2].key);
  expect(left.view?.selected).toBe(visible[0].key);
  const last = closeTab(left, workspaceTabs(rows, left).visible, visible[0].key);
  expect(last.view).toEqual({ workspaceId: workspace.id, selected: null });
  expect(
    selectWorkspaceTabs(selectWorkspaceTabs(last, other), workspace).view?.selected
  ).toBeNull();
  expect(workspaceTabs(rows, last).available).toHaveLength(3);
  expect(workspaceTabs(rows, last).visible).toEqual([]);
});

it('remembers the last active session per workspace across workspace switches and clears stale entries', () => {
  const snapshot = fixture();
  const [mainWs, featureWs] = snapshot.workspaces;
  const mainVisible = workspaceTabs(rows, selectWorkspaceTabs(initial, mainWs)).visible;
  const featureVisible = workspaceTabs(rows, selectWorkspaceTabs(initial, featureWs)).visible;

  // Activate a terminal in mainWs and an agent in featureWs.
  let state = activateSession(selectWorkspaceTabs(initial, mainWs), mainVisible[1]);
  state = activateSession(selectWorkspaceTabs(state, featureWs), featureVisible[0]);

  // Switching back to mainWs restores its terminal, and back to featureWs restores its agent.
  state = selectWorkspaceTabs(state, mainWs);
  expect(workspaceTabs(rows, state).active).toMatchObject({
    kind: 'terminal',
    terminal: { handle: 'dev' },
  });
  state = selectWorkspaceTabs(state, featureWs);
  expect(workspaceTabs(rows, state).active).toMatchObject({
    kind: 'agent',
    agent: { sessionId: 'done' },
  });

  // Choosing Overview explicitly forgets the remembered session for that workspace only.
  state = showWorkspaceOverview(state, featureWs);
  expect(workspaceTabs(rows, state).active).toBeUndefined();
  state = selectWorkspaceTabs(selectWorkspaceTabs(state, mainWs), featureWs);
  expect(workspaceTabs(rows, state).active).toBeUndefined();

  // If the remembered session in another workspace disappears on refresh, returning opens Overview.
  snapshot.workspaces[0].terminals.shift();
  const pruned = reconcileTabs(state, 'a', projectSessions(snapshot));
  expect(selectWorkspaceTabs(pruned, mainWs).view).toEqual({
    workspaceId: mainWs.id,
    selected: null,
  });
});

it('does not redirect input or reactivate a stale handle after a refresh', () => {
  const snapshot = fixture();
  const state = selectWorkspaceTabs(initial, snapshot.workspaces[0]);
  const { visible } = workspaceTabs(rows, state);
  const running = activateSession(state, visible[1]);
  const background = closeTab(running, visible, visible[0].key);
  expect(background.view).toEqual(running.view);
  snapshot.workspaces[0].terminals.shift();
  const pruned = reconcileTabs(background, 'a', projectSessions(snapshot));
  expect(pruned.view?.selected).toBeNull();
  expect(pruned.visited).toEqual([]);
  const restored = reconcileTabs(pruned, 'a', projectSessions(fixture()));
  expect(restored.view?.selected).toBeNull();
  expect(selectWorkspaceTabs(restored, snapshot.workspaces[0]).view?.selected).toBeNull();
});

it('drops workspace selection, dismissed tabs and history on removal, disconnect or project change', () => {
  const snapshot = fixture();
  const ws = snapshot.workspaces[1];
  const wsRow = sessionRow(ws.agents[0], ws.name, ws.id);
  const extra = sessionRow({ ...ws.agents[0], sessionId: 'past', archived: true }, ws.name, ws.id);
  const state = {
    ...activateSession(selectWorkspaceTabs(initial, ws), wsRow),
    dismissed: ['missing'],
    extra: [extra],
  };
  snapshot.workspaces.pop();
  expect(reconcileTabs(state, 'a', projectSessions(snapshot))).toEqual(initial);
  expect(reconcileTabs(state, 'a', null)).toEqual(initial);
  expect(reconcileTabs(state, 'b', projectSessions(fixture()))).toEqual({ ...initial, scope: 'b' });
});

it('closes terminals and own Benri chats with their tab and only hides the rest', () => {
  const chat = (patch: Partial<AgentInfo> = {}): AgentInfo => ({
    sessionId: 'benri-agent-1',
    source: 'benri',
    owned: true,
    kind: 'chat',
    agentType: 'claude',
    state: 'done',
    title: 'Review',
    worktreeId: null,
    worktreePath: '/demo/feature',
    terminalHandle: null,
    paneKey: null,
    lastPrompt: null,
    lastReply: null,
    ...patch,
  });
  const terminal = (patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
    handle: 'benri-term-1',
    source: 'benri',
    worktreeId: null,
    worktreePath: '/demo/feature',
    title: 'Shell',
    paneTitle: null,
    tabTitle: null,
    status: 'running',
    agentIdentity: null,
    agentState: null,
    agentSessionId: null,
    lastPrompt: null,
    lastReply: null,
    preview: null,
    cwd: '/demo/feature',
    command: null,
    tabId: null,
    leafId: null,
    ...patch,
  });
  const run: AutopilotRunInfo = {
    runId: 'run-1',
    flowId: 'review',
    flowName: 'Review',
    worktreePath: '/demo/feature',
    ownerUserId: null,
    readOnly: false,
    archived: false,
    status: 'running',
    currentStepIndex: 0,
    context: null,
    error: null,
    steps: [],
    createdAt: null,
    updatedAt: null,
  };
  const action = (row: SessionRow) => tabCloseAction(row, true).kind;
  const cases: Array<[string, SessionRow, string]> = [
    ['Benri chat', sessionRow(chat(), 'feature', 'w'), 'agent'],
    ['working Benri chat', sessionRow(chat({ state: 'working' }), 'feature', 'w'), 'agent'],
    ['Benri terminal', sessionRow(terminal(), 'feature', 'w'), 'terminal'],
    ['archived terminal', sessionRow(terminal({ archived: true }), 'feature', 'w'), 'hide'],
    ["teammate's chat", sessionRow(chat({ owned: false }), 'feature', 'w'), 'hide'],
    ['chat without an owner', sessionRow(chat({ owned: undefined }), 'feature', 'w'), 'hide'],
    ['read-only chat', sessionRow(chat({ readOnly: true }), 'feature', 'w'), 'hide'],
    ['archived chat', sessionRow(chat({ archived: true }), 'feature', 'w'), 'hide'],
    [
      'Autopilot step chat',
      sessionRow(
        chat({
          autopilot: { runId: 'run-1', flowId: 'review', stepIndex: 0, attempt: 1, role: 'step' },
        }),
        'f',
        'w'
      ),
      'hide',
    ],
    ['Autopilot run', autopilotRow(run, 'feature', 'w'), 'hide'],
  ];
  for (const [name, row, expected] of cases) {
    expect([name, action(row)]).toEqual([name, expected]);
  }
  // A session the project no longer lists, e.g. opened from History, only hides.
  for (const row of [sessionRow(chat(), 'feature', 'w'), sessionRow(terminal(), 'feature', 'w')]) {
    expect(tabCloseAction(row, false).kind).toBe('hide');
  }
});

it('omits in-flight closing sessions across snapshots scoped to their project', () => {
  const makeSnapshot = (projectId: string): ProjectSnapshot => {
    const base = fixture();
    return {
      projectId,
      fetchedAt: '',
      durationMs: 10,
      connected: true,
      connectionError: null,
      overallHealth: 'healthy',
      host: null,
      containerRuntime: { available: false, runtime: null, error: null },
      containers: [],
      projectContainerIds: null,
      workspaces: base.workspaces,
      orphanTerminals: base.orphanTerminals,
      allPorts: [],
      warnings: [],
    };
  };
  const atlas = makeSnapshot('atlas');
  const studio = makeSnapshot('studio');
  const ws = atlas.workspaces[1];
  const closingAgent = sessionRow(ws.agents[0], ws.name, ws.id).key;
  const closingOrphan = sessionRow(atlas.orphanTerminals[1], '(unassigned)', null).key;

  const unchanged = applyClosingSessions({ atlas, studio }, {});
  expect(unchanged.atlas).toBe(atlas);
  expect(unchanged.studio).toBe(studio);

  const filtered = applyClosingSessions(
    { atlas, studio },
    { atlas: [closingAgent, closingOrphan] }
  );
  expect(filtered.atlas.workspaces[1].agents).toEqual([]);
  expect(filtered.atlas.orphanTerminals.map((t) => t.handle)).toEqual(['dev']);
  expect(filtered.studio).toBe(studio);
  expect(filtered.studio.workspaces[1].agents).toHaveLength(1);
});
