import type { OrcaAgentInfo, OrcaTerminalInfo, OrcaWorkspaceInfo } from '../shared/types';

type Session = OrcaAgentInfo | OrcaTerminalInfo;

interface Location {
  key: string;
  workspaceId: string | null;
  workspaceName: string;
}

type TerminalRow = Location & { kind: 'terminal'; terminal: OrcaTerminalInfo };
type AgentRow = Location & { kind: 'agent'; agent: OrcaAgentInfo };
type SessionRow = TerminalRow | AgentRow;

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

function sessionRow(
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
