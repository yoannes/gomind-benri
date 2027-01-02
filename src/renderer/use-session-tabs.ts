import { useLayoutEffect, useMemo, useState } from 'react';
import type { ProjectConfig, ProjectSnapshot, WorkspaceInfo } from '../shared/types';
import { inTabOrder, useTabOrder } from './use-tab-order';
import { autopilotRow, projectSessions, type SessionRow, sessionRow } from './workspace-sessions';

interface TabState {
  scope: string;
  // A null view is the dashboard. A workspace with no selected session shows Overview.
  view: { workspaceId: string | null; selected: string | null } | null;
  // Last active session key per workspaceId within this connected scope.
  remembered: Record<string, string>;
  dismissed: string[];
  visited: string[];
  // History and new launches can open before the session appears in a snapshot.
  extra: SessionRow[];
}

function scopeFor(project: ProjectConfig | null) {
  return JSON.stringify([project?.id, project?.updatedAt]);
}

function emptyTabs(scope: string): TabState {
  return { scope, view: null, remembered: {}, dismissed: [], visited: [], extra: [] };
}

function hasTabState(tabs: TabState) {
  return Boolean(
    tabs.view ||
      Object.keys(tabs.remembered).length ||
      tabs.visited.length ||
      tabs.dismissed.length ||
      tabs.extra.length
  );
}

function omitRemembered(
  remembered: Record<string, string>,
  predicate: (workspaceId: string, key: string) => boolean
): Record<string, string> {
  let changed = false;
  const next: Record<string, string> = {};
  for (const [workspaceId, key] of Object.entries(remembered)) {
    if (predicate(workspaceId, key)) {
      changed = true;
    } else {
      next[workspaceId] = key;
    }
  }
  return changed ? next : remembered;
}

export function activateSession(tabs: TabState, row: SessionRow): TabState {
  const remembered =
    row.workspaceId !== null && tabs.remembered[row.workspaceId] !== row.key
      ? { ...tabs.remembered, [row.workspaceId]: row.key }
      : tabs.remembered;
  return {
    ...tabs,
    view: { workspaceId: row.workspaceId, selected: row.key },
    remembered,
    visited: [row.key, ...tabs.visited.filter((id) => id !== row.key)],
    dismissed: tabs.dismissed.filter((id) => id !== row.key),
  };
}

export function selectWorkspaceTabs(tabs: TabState, workspace: WorkspaceInfo): TabState {
  const saved = tabs.remembered[workspace.id];
  const selected = saved && !tabs.dismissed.includes(saved) ? saved : null;
  return { ...tabs, view: { workspaceId: workspace.id, selected } };
}

export function showWorkspaceOverview(tabs: TabState, workspace: WorkspaceInfo): TabState {
  return {
    ...tabs,
    view: { workspaceId: workspace.id, selected: null },
    remembered: omitRemembered(tabs.remembered, (workspaceId) => workspaceId === workspace.id),
  };
}

export function workspaceTabs(rows: SessionRow[], tabs: TabState) {
  const available = rows.filter((row) => row.workspaceId === tabs.view?.workspaceId);
  const visible = available.filter((row) => !tabs.dismissed.includes(row.key));
  const active = visible.find((row) => row.key === tabs.view?.selected);
  return { available, visible, active };
}

export function closeTab(tabs: TabState, visible: SessionRow[], key: string): TabState {
  const next: TabState = {
    ...tabs,
    remembered: omitRemembered(tabs.remembered, (_workspaceId, saved) => saved === key),
    dismissed: [...tabs.dismissed, key],
    visited: tabs.visited.filter((id) => id !== key),
    extra: tabs.extra.filter((row) => row.key !== key),
  };
  if (tabs.view?.selected !== key) return next;
  const index = visible.findIndex((row) => row.key === key);
  const neighbor = index >= 0 ? (visible[index + 1] ?? visible[index - 1]) : undefined;
  if (neighbor) return activateSession(next, neighbor);
  const view = tabs.view.workspaceId === null ? null : { ...tabs.view, selected: null };
  return { ...next, view };
}

export function reconcileTabs(
  prev: TabState,
  scope: string,
  sessions: ReturnType<typeof projectSessions>
): TabState {
  if (prev.scope !== scope) return emptyTabs(scope);
  if (!sessions) return hasTabState(prev) ? emptyTabs(scope) : prev;
  const { rows, workspaceIds } = sessions;
  const valid = (id: string | null) => id === null || workspaceIds.has(id);
  const extra = prev.extra.filter((row) => !rows.has(row.key) && valid(row.workspaceId));
  const rowFor = (key: string) => rows.get(key) ?? extra.find((row) => row.key === key);
  const exists = (key: string) => Boolean(rowFor(key));
  const visited = prev.visited.filter(exists);
  const dismissed = prev.dismissed.filter(exists);
  const remembered = omitRemembered(
    prev.remembered,
    (workspaceId, key) =>
      !workspaceIds.has(workspaceId) ||
      dismissed.includes(key) ||
      rowFor(key)?.workspaceId !== workspaceId
  );
  let view = prev.view;
  if (view && !valid(view.workspaceId)) view = null;
  if (
    view?.selected &&
    (!exists(view.selected) || rowFor(view.selected)?.workspaceId !== view.workspaceId)
  ) {
    // A refresh must never redirect keystrokes to a different session.
    view = view.workspaceId === null ? null : { ...view, selected: null };
  }
  if (
    view === prev.view &&
    remembered === prev.remembered &&
    visited.length === prev.visited.length &&
    dismissed.length === prev.dismissed.length &&
    extra.length === prev.extra.length
  )
    return prev;
  return { scope, view, remembered, visited, dismissed, extra };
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
  const { order, setOrder } = useTabOrder(scope, sessions?.workspaceIds, tabs.view?.workspaceId);

  function open(row: SessionRow) {
    if (!sessions) return;
    setState((prev) => {
      if (prev.scope !== scope) return prev;
      const next = activateSession(prev, row);
      if (!sessions.rows.has(row.key)) {
        next.extra = [...next.extra.filter((item) => item.key !== row.key), row];
      }
      return next;
    });
  }

  function selectWorkspace(owner: ProjectConfig, workspace: WorkspaceInfo) {
    const key = scopeFor(owner);
    setState((prev) => selectWorkspaceTabs(prev.scope === key ? prev : emptyTabs(key), workspace));
  }

  function showOverview(workspace: WorkspaceInfo) {
    setState((prev) => (prev.scope === scope ? showWorkspaceOverview(prev, workspace) : prev));
  }

  function close(key: string) {
    const ordered = inTabOrder(visible, order, (row) => row.key);
    setState((prev) => (prev.scope === scope ? closeTab(prev, ordered, key) : prev));
  }

  return {
    scope,
    view: tabs.view,
    active,
    visible,
    order,
    setOrder,
    available,
    pages: rows.filter((row) => tabs.visited.includes(row.key)),
    filtered,
    total: terminals.length,
    open,
    openSession: (...args: Parameters<typeof sessionRow>) => open(sessionRow(...args)),
    openAutopilot: (...args: Parameters<typeof autopilotRow>) => open(autopilotRow(...args)),
    selectWorkspace,
    showOverview,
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
