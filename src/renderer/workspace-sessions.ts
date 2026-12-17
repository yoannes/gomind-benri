import type {
  OrcaAgentInfo,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
  ProjectSnapshot,
} from '../shared/types';

type Session = OrcaAgentInfo | OrcaTerminalInfo;

interface Location {
  key: string;
  workspaceId: string | null;
  workspaceName: string;
}

export type TerminalRow = Location & { kind: 'terminal'; terminal: OrcaTerminalInfo };
export type AgentRow = Location & { kind: 'agent'; agent: OrcaAgentInfo };
export type SessionRow = TerminalRow | AgentRow;

export function sessionTitle(session: Session) {
  if ('handle' in session) return session.title || session.agentIdentity || session.handle;
  const title = session.title === session.lastPrompt ? null : session.title;
  return title || session.agentType || 'Agent';
}

// Orca can report a single terminal pane in both lists.
export function standaloneAgents(workspace: OrcaWorkspaceInfo) {
  const handles = new Set(workspace.terminals.map((t) => t.handle));
  const panes = new Set(
    workspace.terminals.filter((t) => t.tabId && t.leafId).map((t) => `${t.tabId}:${t.leafId}`)
  );
  return workspace.agents.filter((agent) => {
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

export function workspaceSessions(workspace: OrcaWorkspaceInfo) {
  const agents = standaloneAgents(workspace).filter((agent) => agent.sessionId);
  return [...agents, ...workspace.terminals]
    .filter((session) => !session.archived)
    .map((session) => sessionRow(session, workspace.name, workspace.id));
}

export function projectSessions(
  snapshot: Pick<ProjectSnapshot, 'connected' | 'workspaces' | 'orphanTerminals'> | null
) {
  const rows = new Map<string, SessionRow>();
  const workspaceIds = new Set<string>();
  const assigned = new Set<string>();
  if (!snapshot?.connected) return null;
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
