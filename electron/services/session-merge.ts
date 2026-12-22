import type { AutopilotRunInfo } from '../../src/shared/autopilot';
import type { OrcaAgentInfo, OrcaTerminalInfo, ProjectSnapshot } from '../../src/shared/types';

export interface BenriSessions {
  ok: boolean;
  agents: OrcaAgentInfo[];
  terminals: OrcaTerminalInfo[];
}

export interface AutopilotRunsList {
  ok: boolean;
  runs: AutopilotRunInfo[];
}

type SessionTarget = Pick<ProjectSnapshot, 'workspaces' | 'orphanTerminals' | 'projectChats'>;

export function normPath(p: string | null | undefined): string {
  return (p ?? '').trim().replace(/\/+$/, '');
}

export function mergeAutopilotRuns(
  workspaces: ProjectSnapshot['workspaces'],
  listed: AutopilotRunsList
): AutopilotRunInfo[] {
  if (!listed.ok) return [];
  const byPath = new Map(workspaces.map((ws) => [normPath(ws.path), ws]));
  const projectRuns: AutopilotRunInfo[] = [];
  for (const run of listed.runs) {
    if (run.archived) continue;
    const ws = byPath.get(normPath(run.worktreePath));
    if (!ws) continue;
    const linked: AutopilotRunInfo = { ...run, worktreeId: ws.id };
    projectRuns.push(linked);
    const current = ws.autopilot;
    const preferNext =
      !current ||
      (linked.status === 'running' && current.status !== 'running') ||
      (linked.status === current.status && (linked.updatedAt ?? 0) > (current.updatedAt ?? 0));
    if (preferNext) ws.autopilot = linked;
  }
  return projectRuns;
}

function hasSessionId(agents: OrcaAgentInfo[], sessionId: string | null): boolean {
  return Boolean(sessionId && agents.some((existing) => existing.sessionId === sessionId));
}

function mergeAgents(
  target: SessionTarget,
  byPath: Map<string, ProjectSnapshot['workspaces'][number]>,
  agents: OrcaAgentInfo[]
) {
  const projectChats: OrcaAgentInfo[] = [];
  for (const agent of agents) {
    if (agent.archived) continue;
    const ws = byPath.get(normPath(agent.worktreePath));
    if (agent.projectChat) {
      if ((ws || target.workspaces.length === 0) && !hasSessionId(projectChats, agent.sessionId)) {
        projectChats.push({ ...agent, worktreeId: ws?.id ?? null });
      }
      continue;
    }
    if (ws && !hasSessionId(ws.agents, agent.sessionId)) {
      ws.agents.push({ ...agent, worktreeId: ws.id });
    }
  }
  target.projectChats = projectChats;
}

export function mergeSessions(target: SessionTarget, benriSessions: BenriSessions) {
  if (!benriSessions.ok) return;
  const byPath = new Map(target.workspaces.map((ws) => [normPath(ws.path), ws]));
  mergeAgents(target, byPath, benriSessions.agents);
  for (const terminal of benriSessions.terminals.filter((item) => !item.archived)) {
    const ws = byPath.get(normPath(terminal.worktreePath));
    const terminals = ws?.terminals ?? target.orphanTerminals;
    if (terminals.some((existing) => existing.handle === terminal.handle)) continue;
    terminals.push(ws ? { ...terminal, worktreeId: ws.id } : terminal);
  }
}

/**
 * Session fields worth a snapshot update. A terminal that prints output moves
 * its preview, timestamps and list position on every read, so those are left
 * to the full poll.
 */
function liveKey(snapshot: SessionTarget & Pick<ProjectSnapshot, 'autopilotRuns'>): string {
  const terminals = (items: OrcaTerminalInfo[]) =>
    items
      .map(({ preview: _preview, createdAt: _createdAt, updatedAt: _updatedAt, ...rest }) => rest)
      .sort((a, b) => a.handle.localeCompare(b.handle));
  return JSON.stringify([
    snapshot.workspaces.map((ws) => [
      ws.id,
      ws.agents,
      terminals(ws.terminals),
      ws.autopilot ?? null,
    ]),
    terminals(snapshot.orphanTerminals),
    snapshot.autopilotRuns ?? [],
    snapshot.projectChats ?? [],
  ]);
}

/**
 * Replaces the relay-owned parts of a snapshot (Benri agents, Benri terminals
 * and Autopilot runs) with a fresh listing and keeps Orca and Git data. A
 * failed listing keeps the previous value for that part. Returns null when
 * nothing visible changed.
 */
export function applyLiveSessions(
  current: ProjectSnapshot,
  sessions: BenriSessions,
  runs: AutopilotRunsList
): ProjectSnapshot | null {
  const sessionsOk = sessions.ok;
  const runsOk = runs.ok;
  if (!sessionsOk && !runsOk) return null;
  const notBenri = <T extends { source?: string }>(item: T) => item.source !== 'benri';
  const next: ProjectSnapshot = {
    ...current,
    workspaces: current.workspaces.map((ws) => ({
      ...ws,
      agents: sessionsOk ? ws.agents.filter(notBenri) : ws.agents,
      terminals: sessionsOk ? ws.terminals.filter(notBenri) : ws.terminals,
      autopilot: runsOk ? null : ws.autopilot,
    })),
    orphanTerminals: sessionsOk
      ? current.orphanTerminals.filter(notBenri)
      : current.orphanTerminals,
  };
  if (sessionsOk) mergeSessions(next, sessions);
  if (runsOk) next.autopilotRuns = mergeAutopilotRuns(next.workspaces, runs);
  return liveKey(next) === liveKey(current) ? null : next;
}
