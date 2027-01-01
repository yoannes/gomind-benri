import type { WorkspaceInfo } from './types';

export function toEpochMs(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value >= 1e11 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function hasWorkingAgent(ws: WorkspaceInfo) {
  return (
    ws.agents.some((agent) => agent.state === 'working') ||
    ws.terminals.some((terminal) => terminal.agentState === 'working')
  );
}

export function latestAgentActivityMs(ws: WorkspaceInfo): number | null {
  let latest: number | null = null;
  for (const agent of ws.agents) {
    const ts = toEpochMs(agent.updatedAt);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  for (const term of ws.terminals) {
    if (!term.agentIdentity && !term.agentState && !term.agentSessionId) continue;
    const ts = toEpochMs(term.updatedAt);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}
