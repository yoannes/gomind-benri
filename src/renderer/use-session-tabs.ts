import { useLayoutEffect, useMemo, useState } from 'react';
import type { OrcaWorkspaceInfo, ProjectConfig, ProjectSnapshot } from '../shared/types';
import {
  autopilotRow,
  projectSessions,
  type SessionRow,
  sessionRow,
  workspaceSessions,
} from './workspace-sessions';

interface TabState {
  scope: string;
  // A null view is the dashboard. Unassigned sessions have a view without a workspace.
  view: { workspaceId: string | null; selected: string | null } | null;
  dismissed: string[];
  visited: string[];
  // History and new launches can open before the session appears in a snapshot.
  extra: SessionRow[];
}

function scopeFor(project: ProjectConfig | null) {
  return JSON.stringify([project?.id, project?.updatedAt]);
}

function emptyTabs(scope: string): TabState {
  return { scope, view: null, dismissed: [], visited: [], extra: [] };
}

function activate(tabs: TabState, row: SessionRow): TabState {
  return {
    ...tabs,
    view: { workspaceId: row.workspaceId, selected: row.key },
    visited: [row.key, ...tabs.visited.filter((id) => id !== row.key)],
    dismissed: tabs.dismissed.filter((id) => id !== row.key),
  };
}

export function selectWorkspaceTabs(tabs: TabState, workspace: OrcaWorkspaceInfo): TabState {
  const rows = [...workspaceSessions(workspace), ...tabs.extra].filter(
    (row) => row.workspaceId === workspace.id && !tabs.dismissed.includes(row.key)
  );
  const recent = tabs.visited.find((id) => rows.some((row) => row.key === id));
  const first =
    rows.find((row) => row.key === recent) ??
    rows.find(
      (row) =>
        row.kind === 'autopilot' && (row.run.status === 'running' || row.run.status === 'failed')
    ) ??
    rows.find((row) => row.kind === 'terminal' && row.terminal.status === 'running') ??
    rows.find((row) => row.kind === 'agent' && row.agent.state === 'working') ??
    rows[0];
  if (first) return activate(tabs, first);
  return { ...tabs, view: { workspaceId: workspace.id, selected: null } };
}

export function workspaceTabs(rows: SessionRow[], tabs: TabState) {
  const available = rows.filter((row) => row.workspaceId === tabs.view?.workspaceId);
  const visible = available.filter((row) => !tabs.dismissed.includes(row.key));
  const active = visible.find((row) => row.key === tabs.view?.selected);
  return { available, visible, active };
}

export function closeTab(tabs: TabState, visible: SessionRow[], key: string): TabState {
  const next = {
    ...tabs,
    dismissed: [...tabs.dismissed, key],
    visited: tabs.visited.filter((id) => id !== key),
    extra: tabs.extra.filter((row) => row.key !== key),
  };
  if (tabs.view?.selected !== key) return next;
  const index = visible.findIndex((row) => row.key === key);
  const neighbor = index >= 0 ? (visible[index + 1] ?? visible[index - 1]) : undefined;
  if (neighbor) return activate(next, neighbor);
  const view = tabs.view.workspaceId === null ? null : { ...tabs.view, selected: null };
  return { ...next, view };
}

export function reconcileTabs(
  prev: TabState,
  scope: string,
  sessions: ReturnType<typeof projectSessions>
): TabState {
  if (prev.scope !== scope) return emptyTabs(scope);
  if (!sessions) {
    return prev.view || prev.visited.length || prev.dismissed.length || prev.extra.length
      ? emptyTabs(scope)
      : prev;
  }
  const { rows, workspaceIds } = sessions;
  const valid = (id: string | null) => id === null || workspaceIds.has(id);
  const extra = prev.extra.filter((row) => !rows.has(row.key) && valid(row.workspaceId));
  const exists = (key: string) => rows.has(key) || extra.some((row) => row.key === key);
  const visited = prev.visited.filter(exists);
  const dismissed = prev.dismissed.filter(exists);
  let view = prev.view;
  if (view && !valid(view.workspaceId)) view = null;
  if (view?.selected && !exists(view.selected)) {
    // A refresh must never redirect keystrokes to a different session.
    view = view.workspaceId === null ? null : { ...view, selected: null };
  }
  if (
    view === prev.view &&
    visited.length === prev.visited.length &&
    dismissed.length === prev.dismissed.length &&
    extra.length === prev.extra.length
  )
    return prev;
  return { scope, view, visited, dismissed, extra };
}

export function useSessionTabs(
  project: ProjectConfig | null,
  snapshot: ProjectSnapshot | null,
  query: string
) {
  const scope = scopeFor(project);
  const [state, setState] = useState(() => emptyTabs(scope));
  const sessions = useMemo(() => projectSessions(snapshot), [snapshot]);
  const tabs = useMemo(() => reconcileTabs(state, scope, sessions), [state, scope, sessions]);
  useLayoutEffect(() => {
    if (state !== tabs) setState(tabs);
  }, [state, tabs]);

  const list = Array.from(sessions?.rows.values() ?? []);
  const rows = [...list, ...tabs.extra];
  const terminals = list.filter((row) => row.kind === 'terminal');
  const filtered = !query
    ? terminals
    : terminals.filter(({ terminal, workspaceName }) => {
        const hay =
          `${workspaceName} ${terminal.title} ${terminal.handle} ${terminal.agentIdentity ?? ''} ${terminal.agentState ?? ''} ${terminal.cwd ?? ''}`.toLowerCase();
        return hay.includes(query);
      });
  const { available, visible, active } = workspaceTabs(rows, tabs);

  function open(row: SessionRow) {
    if (!sessions) return;
    setState((prev) => {
      if (prev.scope !== scope) return prev;
      const next = activate(prev, row);
      if (!sessions.rows.has(row.key)) {
        next.extra = [...next.extra.filter((item) => item.key !== row.key), row];
      }
      return next;
    });
  }

  function selectWorkspace(owner: ProjectConfig, workspace: OrcaWorkspaceInfo) {
    const key = scopeFor(owner);
    setState((prev) => selectWorkspaceTabs(prev.scope === key ? prev : emptyTabs(key), workspace));
  }

  function close(key: string) {
    setState((prev) => (prev.scope === scope ? closeTab(prev, visible, key) : prev));
  }

  return {
    scope,
    view: tabs.view,
    active,
    visible,
    available,
    pages: rows.filter((row) => tabs.visited.includes(row.key)),
    filtered,
    total: terminals.length,
    open,
    openSession: (...args: Parameters<typeof sessionRow>) => open(sessionRow(...args)),
    openAutopilot: (...args: Parameters<typeof autopilotRow>) => open(autopilotRow(...args)),
    selectWorkspace,
    showDashboard: () => setState((prev) => ({ ...prev, view: null })),
    close,
    /** Whether the selected project's snapshot lists this session. */
    isListed: (key: string) => Boolean(sessions?.rows.has(key)),
    removeSession: (kind: SessionRow['kind'], id: string) => {
      const row = rows.find((item) => {
        if (item.kind !== kind) return false;
        if (item.kind === 'terminal') return item.terminal.handle === id;
        if (item.kind === 'autopilot') return item.run.runId === id;
        return item.agent.sessionId === id;
      });
      if (row) close(row.key);
    },
  };
}
