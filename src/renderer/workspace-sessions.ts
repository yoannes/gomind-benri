import type { AutopilotRunInfo } from '../shared/autopilot';
import {
  type AgentInfo,
  PROVIDER_KINDS,
  type ProjectSnapshot,
  type TerminalInfo,
  type WorkspaceInfo,
} from '../shared/types';

type Session = AgentInfo | TerminalInfo;

interface Location {
  key: string;
  workspaceId: string | null;
  workspaceName: string;
}

export type TerminalRow = Location & { kind: 'terminal'; terminal: TerminalInfo };
export type AgentRow = Location & { kind: 'agent'; agent: AgentInfo };
export type AutopilotRow = Location & { kind: 'autopilot'; run: AutopilotRunInfo };
export type SessionRow = TerminalRow | AgentRow | AutopilotRow;

export function sessionAgent(row: SessionRow) {
  if (row.kind === 'autopilot') return null;
  const identity = row.kind === 'agent' ? row.agent.agentType : row.terminal.agentIdentity;
  const state = row.kind === 'agent' ? row.agent.state : row.terminal.agentState;
  if (row.kind === 'terminal' && !identity && !state && !row.terminal.agentSessionId) return null;
  const provider = PROVIDER_KINDS.find((kind) => kind === identity?.toLowerCase());
  return { key: row.key, identity, provider, state: state ?? 'unknown' };
}

export function sessionTitle(session: Session) {
  if ('handle' in session) return session.title || session.agentIdentity || session.handle;
  const title = session.title === session.lastPrompt ? null : session.title;
  return title || session.agentType || 'Agent';
}

// A terminal pane can appear in both lists.
export function standaloneAgents(workspace: WorkspaceInfo) {
  const handles = new Set(workspace.terminals.map((t) => t.handle));
  const panes = new Set(
    workspace.terminals.filter((t) => t.tabId && t.leafId).map((t) => `${t.tabId}:${t.leafId}`)
  );
  return workspace.agents.filter((agent) => {
    if (agent.autopilot || agent.projectChat) return false;
    if (agent.terminalHandle && handles.has(agent.terminalHandle)) return false;
    return !agent.paneKey || !panes.has(agent.paneKey);
  });
}

export function sessionRow(
  session: Session,
  workspaceName: string,
  workspaceId: string | null
): SessionRow {
  if ('handle' in session) {
    const key = JSON.stringify([workspaceId, 'terminal', session.handle]);
    return { kind: 'terminal', key, terminal: session, workspaceName, workspaceId };
  }
  const key = JSON.stringify([workspaceId, 'agent', session.sessionId]);
  return { kind: 'agent', key, agent: session, workspaceName, workspaceId };
}

export function autopilotRow(
  run: AutopilotRunInfo,
  workspaceName: string,
  workspaceId: string | null
): AutopilotRow {
  const key = JSON.stringify([workspaceId, 'autopilot', run.runId]);
  return { kind: 'autopilot', key, run, workspaceName, workspaceId };
}

export function workspaceSessions(workspace: WorkspaceInfo): SessionRow[] {
  const agents = standaloneAgents(workspace).filter((agent) => agent.sessionId && !agent.autopilot);
  const rows: SessionRow[] = [...agents, ...workspace.terminals]
    .filter((session) => !session.archived)
    .map((session) => sessionRow(session, workspace.name, workspace.id));
  if (workspace.autopilot && !workspace.autopilot.archived) {
    rows.unshift(autopilotRow(workspace.autopilot, workspace.name, workspace.id));
  }
  return rows;
}

export function projectSessions(
  snapshot: Pick<ProjectSnapshot, 'connected' | 'stale' | 'workspaces' | 'orphanTerminals'> | null
) {
  const rows = new Map<string, SessionRow>();
  const workspaceIds = new Set<string>();
  const assigned = new Set<string>();
  if (!snapshot || (!snapshot.connected && !snapshot.stale)) return null;
  for (const workspace of snapshot.workspaces) {
    workspaceIds.add(workspace.id);
    for (const row of workspaceSessions(workspace)) {
      if (row.kind === 'terminal') assigned.add(row.terminal.handle);
      rows.set(row.key, row);
    }
  }
  for (const terminal of snapshot.orphanTerminals) {
    if (assigned.has(terminal.handle) || terminal.archived) continue;
    const row = sessionRow(terminal, '(unassigned)', null);
    rows.set(row.key, row);
  }
  return { workspaceIds, rows };
}

export type TabCloseAction =
  | { kind: 'hide' }
  | { kind: 'terminal'; terminal: TerminalInfo }
  | { kind: 'agent'; agent: AgentInfo };

/**
 * What closing a session tab does. Terminals and Benri chats the user started
 * stop with the tab. Autopilot runs and their step chats, teammates' and
 * read-only chats, archived sessions and sessions the project no
 * longer lists (`listed` false, e.g. opened from History) only hide the tab.
 */
export function tabCloseAction(row: SessionRow, listed: boolean): TabCloseAction {
  if (!listed) return { kind: 'hide' };
  if (row.kind === 'terminal') {
    return row.terminal.archived ? { kind: 'hide' } : { kind: 'terminal', terminal: row.terminal };
  }
  if (row.kind === 'agent') {
    const { agent } = row;
    const stoppable =
      agent.source === 'benri' &&
      agent.owned === true &&
      !agent.readOnly &&
      !agent.archived &&
      !agent.autopilot &&
      Boolean(agent.sessionId);
    return stoppable ? { kind: 'agent', agent } : { kind: 'hide' };
  }
  return { kind: 'hide' };
}

/** Omits sessions whose close request is in flight so every view agrees immediately. */
function withoutClosingSessions(
  snapshot: ProjectSnapshot,
  closingKeys: readonly string[] | undefined
): ProjectSnapshot {
  if (!closingKeys?.length) return snapshot;
  const closing = new Set(closingKeys);
  let changed = false;
  const workspaces = snapshot.workspaces.map((workspace) => {
    const agents = workspace.agents.filter(
      (agent) => !closing.has(sessionRow(agent, workspace.name, workspace.id).key)
    );
    const terminals = workspace.terminals.filter(
      (terminal) => !closing.has(sessionRow(terminal, workspace.name, workspace.id).key)
    );
    if (
      agents.length === workspace.agents.length &&
      terminals.length === workspace.terminals.length
    ) {
      return workspace;
    }
    changed = true;
    return { ...workspace, agents, terminals };
  });
  const orphanTerminals = snapshot.orphanTerminals.filter(
    (terminal) => !closing.has(sessionRow(terminal, '(unassigned)', null).key)
  );
  if (orphanTerminals.length !== snapshot.orphanTerminals.length) changed = true;
  return changed ? { ...snapshot, workspaces, orphanTerminals } : snapshot;
}

export function applyClosingSessions(
  snapshots: Record<string, ProjectSnapshot>,
  closingByProject: Record<string, readonly string[]>
): Record<string, ProjectSnapshot> {
  const entries = Object.entries(closingByProject).filter(([, keys]) => keys.length > 0);
  if (!entries.length) return snapshots;
  let changed = false;
  const next: Record<string, ProjectSnapshot> = { ...snapshots };
  for (const [projectId, keys] of entries) {
    const current = snapshots[projectId];
    if (!current) continue;
    const filtered = withoutClosingSessions(current, keys);
    if (filtered !== current) {
      next[projectId] = filtered;
      changed = true;
    }
  }
  return changed ? next : snapshots;
}
