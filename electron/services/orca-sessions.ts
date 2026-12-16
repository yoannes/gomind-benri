import type {
  OrcaAgentInfo,
  OrcaPortInfo,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
} from '../../src/shared/types';
import {
  type AnyRecord,
  agentUpdatedAtSecs,
  asArray,
  asNumber,
  asRecord,
  asString,
  asTimestampSecs,
  firstString,
  normalizeAgentState,
  normalizeTerminalStatus,
} from './orca-values';

function tabTitles(termResultRec: AnyRecord | null) {
  const tabTitleByTabId = new Map<string, string>();
  const layouts = asArray(termResultRec?.visualLayouts);
  for (const layout of layouts) {
    const lRec = asRecord(layout);
    for (const tab of asArray(lRec?.tabs)) {
      const tRec = asRecord(tab);
      const tid = asString(tRec?.tabId) ?? asString(tRec?.id);
      const tTitle = asString(tRec?.title) ?? asString(tRec?.name);
      if (tid && tTitle) tabTitleByTabId.set(tid, tTitle);
    }
  }
  return tabTitleByTabId;
}

function terminalStatus(r: AnyRecord) {
  const statusFromConnected =
    typeof r.connected === 'boolean' ? (r.connected ? 'running' : 'exited') : undefined;
  return normalizeTerminalStatus(
    r.status ?? r.state ?? (r.exited ? 'exited' : (statusFromConnected ?? 'running'))
  );
}

function parseTerminal(
  r: AnyRecord,
  tabTitleByTabId: Map<string, string>
): OrcaTerminalInfo | null {
  const handle = asString(r.handle) ?? asString(r.terminalHandle) ?? asString(r.id);
  if (!handle) return null;
  const tabId = asString(r.tabId);
  const leafId = asString(r.leafId);
  const tabTitle = asString(r.tabTitle) ?? (tabId ? (tabTitleByTabId.get(tabId) ?? null) : null);
  const paneTitle = asString(r.paneTitle);
  const title = firstString(paneTitle, tabTitle, r.title, r.command) ?? handle;
  const state = asRecord(r.agentWait)?.state || r.agentState;
  const previewLastLine =
    asString(r.preview)
      ?.split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? null;
  return {
    handle,
    worktreeId: firstString(r.worktreeId, r.workspaceId),
    worktreePath: firstString(r.worktreePath, r.workspacePath, r.cwd),
    title,
    paneTitle,
    tabTitle,
    status: terminalStatus(r),
    agentIdentity: firstString(r.agentIdentity, r.agent, r.agentType),
    agentState: state ? normalizeAgentState(state) : null,
    agentSessionId: firstString(r.orcaSessionId, r.sessionId),
    lastPrompt: null,
    lastReply: null,
    preview: previewLastLine,
    cwd: asString(r.cwd),
    command: firstString(r.command, r.shell),
    tabId,
    leafId,
    updatedAt:
      asTimestampSecs(r.updatedAt) ??
      asTimestampSecs(r.lastOutputAt) ??
      asTimestampSecs(r.lastActivityAt),
  };
}

export function indexTerminals(result: unknown) {
  const termResultRec = asRecord(result);
  const tabTitleByTabId = tabTitles(termResultRec);
  const rawTerminals = Array.isArray(result)
    ? result
    : asArray(termResultRec?.terminals ?? termResultRec?.items);

  const terminals: OrcaTerminalInfo[] = [];
  const terminalByHandle = new Map<string, OrcaTerminalInfo>();
  const terminalByPaneKey = new Map<string, OrcaTerminalInfo>();

  for (const item of rawTerminals) {
    const r = asRecord(item);
    if (!r) continue;
    const t = parseTerminal(r, tabTitleByTabId);
    if (!t) continue;
    const { handle, tabId, leafId } = t;
    terminals.push(t);
    terminalByHandle.set(handle, t);
    if (tabId && leafId) {
      terminalByPaneKey.set(`${tabId}:${leafId}`, t);
    }
  }
  return { terminals, terminalByPaneKey, terminalByHandle };
}

type TerminalIndex = ReturnType<typeof indexTerminals>;
function agentDetails(r: AnyRecord) {
  return {
    lastPrompt: firstString(r.lastPrompt, r.prompt, r.lastAsked),
    lastReply: firstString(r.lastReply, r.lastAssistantMessage, r.lastSaid),
    updatedAt: agentUpdatedAtSecs(r),
  };
}

function resolveHandle(r: AnyRecord, paneKey: string | null, { terminalByPaneKey }: TerminalIndex) {
  return (
    firstString(r.terminalHandle, r.handle) ??
    (paneKey ? (terminalByPaneKey.get(paneKey)?.handle ?? null) : null)
  );
}

function parseAgent(r: AnyRecord, index: TerminalIndex): OrcaAgentInfo {
  const wsRec = asRecord(r.workspace);
  const paneKey = asString(r.paneKey);
  const resolvedHandle = resolveHandle(r, paneKey, index);
  return {
    sessionId: firstString(r.orcaSessionId, r.sessionId, r.id),
    kind:
      r.kind === 'chat' || r.kind === 'terminal' ? r.kind : resolvedHandle ? 'terminal' : 'unknown',
    agentType: firstString(r.agentType, r.agent, r.agentIdentity, r.provider),
    state: normalizeAgentState(r.state ?? r.status),
    title: firstString(r.title, r.displayName, r.conversationName, r.name),
    worktreeId: firstString(r.worktreeId, wsRec?.id),
    worktreePath: firstString(r.worktreePath, wsRec?.path, r.path),
    terminalHandle: resolvedHandle,
    paneKey,
    ...agentDetails(r),
  };
}

function enrichTerminal(
  a: OrcaAgentInfo,
  { terminalByHandle, terminalByPaneKey }: TerminalIndex,
  ws?: OrcaWorkspaceInfo
) {
  const matchedTerm =
    (a.terminalHandle && terminalByHandle.get(a.terminalHandle)) ||
    (a.paneKey && terminalByPaneKey.get(a.paneKey));
  if (!matchedTerm) return;
  matchedTerm.agentState = a.state;
  matchedTerm.agentIdentity ??= a.agentType;
  if (!ws) matchedTerm.agentSessionId ??= a.sessionId;
  matchedTerm.lastPrompt = a.lastPrompt || matchedTerm.lastPrompt;
  matchedTerm.lastReply = a.lastReply || matchedTerm.lastReply;
  if (a.updatedAt && (!matchedTerm.updatedAt || a.updatedAt > matchedTerm.updatedAt)) {
    matchedTerm.updatedAt = a.updatedAt;
  }
  if (ws) {
    matchedTerm.worktreeId ||= ws.id;
    if (ws.path) matchedTerm.worktreePath ||= ws.path;
  }
}

export function parseAgents(result: unknown, index: TerminalIndex) {
  const agentResultRec = asRecord(result);
  const rawAgents = Array.isArray(result)
    ? result
    : asArray(agentResultRec?.agents ?? agentResultRec?.items);

  const agents: OrcaAgentInfo[] = [];
  for (const item of rawAgents) {
    const r = asRecord(item);
    if (!r) continue;
    const agent = parseAgent(r, index);
    agents.push(agent);
    enrichTerminal(agent, index);
  }
  return agents;
}

export function parsePorts(result: unknown) {
  const portsResultRec = asRecord(result);
  const rawPorts = Array.isArray(result)
    ? result
    : asArray(portsResultRec?.ports ?? portsResultRec?.rows ?? portsResultRec?.items);

  const allPorts: OrcaPortInfo[] = [];
  for (const item of rawPorts) {
    const r = asRecord(item);
    if (!r) continue;
    const port = asNumber(r.port);
    if (port === null) continue;
    const ownerRec = asRecord(r.owner);
    allPorts.push({
      port,
      protocol: asString(r.protocol) ?? 'tcp',
      processName: firstString(r.processName, r.process) ?? 'unknown',
      pid: asNumber(r.pid),
      connectHost: asString(r.connectHost) ?? '127.0.0.1',
      kind: asString(r.kind) ?? 'external',
      advertisedUrl: firstString(r.advertisedUrl, r.url),
      worktreePath: firstString(r.worktreePath, ownerRec?.worktreePath, ownerRec?.cwd),
    });
  }
  return allPorts;
}

function inlineAgent(agRec: AnyRecord, ws: OrcaWorkspaceInfo, index: TerminalIndex): OrcaAgentInfo {
  const waitRec = asRecord(agRec.agentWait);
  const state = normalizeAgentState(waitRec?.state ?? agRec.state ?? agRec.status);
  const paneKey = asString(agRec.paneKey);
  const handle = resolveHandle(agRec, paneKey, index);
  const isStructuredChat =
    agRec.kind === 'chat' ||
    (paneKey?.startsWith('structured-agent-session-') ?? false) ||
    (!handle && Boolean(asString(agRec.orcaSessionId)));

  return {
    sessionId: firstString(agRec.orcaSessionId, agRec.sessionId),
    kind: isStructuredChat ? 'chat' : 'terminal',
    agentType: firstString(agRec.agentType, agRec.agent, agRec.agentIdentity, agRec.type),
    state,
    title: firstString(agRec.displayName, agRec.title, agRec.conversationName, agRec.name),
    worktreeId: ws.id,
    worktreePath: ws.path || null,
    terminalHandle: handle,
    paneKey,
    ...agentDetails(agRec),
  };
}

export function addAgent(ws: OrcaWorkspaceInfo, agent: OrcaAgentInfo) {
  const existing = ws.agents.find(
    (x) =>
      (agent.sessionId && x.sessionId === agent.sessionId) ||
      (agent.terminalHandle && x.terminalHandle === agent.terminalHandle) ||
      (agent.paneKey && x.paneKey === agent.paneKey)
  );
  if (!existing) {
    ws.agents.push(agent);
  } else if (agent.updatedAt && (!existing.updatedAt || agent.updatedAt > existing.updatedAt)) {
    existing.updatedAt = agent.updatedAt;
  }
}

export function attachInlineAgents(raw: AnyRecord, ws: OrcaWorkspaceInfo, index: TerminalIndex) {
  for (const rawAg of asArray(raw.agents)) {
    const agRec = asRecord(rawAg);
    if (!agRec) continue;
    const agent = inlineAgent(agRec, ws, index);
    addAgent(ws, agent);
    enrichTerminal(agent, index, ws);
  }
}
