import type {
  ContainerInfo,
  OrcaAgentInfo,
  OrcaPortInfo,
  OrcaRuntimeStatus,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
} from '../../src/shared/types';
import {
  addAgent,
  attachInlineAgents,
  indexTerminals,
  parseAgents,
  parsePorts,
} from './orca-sessions';
import {
  type AnyRecord,
  asArray,
  asNumber,
  asRecord,
  asString,
  asTimestampSecs,
  basename,
  extractRepoIdFromWorktreeId,
  firstString,
  parseOrcaEnvelope,
  worktreeLink,
  worktreeRows,
} from './orca-values';
export interface OrcaRawPayloads {
  binaryUsed: string | null;
  statusRaw: string;
  psRaw: string;
  worktreesRaw: string;
  terminalsRaw: string;
  agentsRaw: string;
  portsRaw: string;
}

function normalizePathForMatch(p: string): string {
  return p.trim().replace(/\/+$/, '').toLowerCase();
}

function pathMatchesBase(candidate: string, basePath: string): boolean {
  const c = normalizePathForMatch(candidate);
  const b = normalizePathForMatch(basePath);
  if (!c || !b) return false;
  return c === b || c.startsWith(`${b}/`);
}

function getContainerPaths(c: ContainerInfo): string[] {
  const paths: string[] = [];
  const workingDir = c.labels['com.docker.compose.project.working_dir'];
  if (workingDir) paths.push(workingDir);

  const configFiles = c.labels['com.docker.compose.project.config_files'];
  if (configFiles) {
    for (const part of configFiles.split(',')) {
      const trimmed = part.trim();
      if (trimmed) paths.push(trimmed);
    }
  }

  for (const m of c.mounts) {
    if (m) paths.push(m);
  }
  return paths;
}

export function correlateContainersToWorkspaces(
  workspaces: OrcaWorkspaceInfo[],
  containers: ContainerInfo[]
): void {
  for (const ws of workspaces) {
    ws.linkedContainerIds = [];
    const wsNameLower = ws.name.trim().toLowerCase();
    for (const c of containers) {
      const containerPaths = getContainerPaths(c);
      const pathMatch = Boolean(ws.path) && containerPaths.some((p) => pathMatchesBase(p, ws.path));
      const composeProject = (c.labels['com.docker.compose.project'] ?? '').trim().toLowerCase();
      const composeMatch = Boolean(wsNameLower) && composeProject === wsNameLower;
      if (pathMatch || composeMatch) {
        ws.linkedContainerIds.push(c.id);
      }
    }
  }
}

function addRepoRoot(repoPath: string, basePaths: Set<string>) {
  // A checkout such as /srv/git/atlas/atlas can have sibling worktrees under /srv/git/atlas.
  basePaths.add(repoPath);
  const cleaned = repoPath.replace(/\/+$/, '');
  const lastSlash = cleaned.lastIndexOf('/');
  if (lastSlash > 0) {
    const repoLeaf = cleaned.slice(lastSlash + 1).toLowerCase();
    const parentDir = cleaned.slice(0, lastSlash);
    const parentLeaf = basename(parentDir).toLowerCase();
    if (parentLeaf && parentLeaf === repoLeaf) {
      basePaths.add(parentDir);
    }
  }
}

function addRepoPaths(
  project: Pick<ProjectConfig, 'repositoryPath' | 'orcaRepoId' | 'orcaRepoName' | 'orcaRepoPath'>,
  workspaces: OrcaWorkspaceInfo[],
  basePaths: Set<string>
) {
  const repoPath = project.repositoryPath || project.orcaRepoPath?.trim();
  if (repoPath) addRepoRoot(repoPath, basePaths);
  const repoName = project.orcaRepoName?.trim().toLowerCase();
  if (!repoName) return;
  for (const ws of workspaces) {
    if (!ws.path) continue;
    const cleaned = ws.path.replace(/\/+$/, '');
    const lastSlash = cleaned.lastIndexOf('/');
    if (lastSlash <= 0) continue;
    const parentDir = cleaned.slice(0, lastSlash);
    if (basename(parentDir).toLowerCase() === repoName) {
      basePaths.add(parentDir);
    }
  }
}

/**
 * Derive project-scoped container IDs from the workspaces and repo path.
 * Returns null for a server-wide view.
 */
export function resolveProjectContainerIds(
  project: Pick<ProjectConfig, 'repositoryPath' | 'orcaRepoId' | 'orcaRepoName' | 'orcaRepoPath'>,
  workspaces: OrcaWorkspaceInfo[],
  containers: ContainerInfo[]
): string[] | null {
  if (!project.repositoryPath && !project.orcaRepoId?.trim()) return null;

  const matchedIds = new Set<string>();
  const basePaths = new Set<string>();

  for (const ws of workspaces) {
    for (const cid of ws.linkedContainerIds) matchedIds.add(cid);
    if (ws.path) basePaths.add(ws.path);
  }

  addRepoPaths(project, workspaces, basePaths);
  const baseList = Array.from(basePaths);
  for (const c of containers) {
    if (matchedIds.has(c.id)) continue;
    const cPaths = getContainerPaths(c);
    if (cPaths.some((p) => baseList.some((b) => pathMatchesBase(p, b)))) {
      matchedIds.add(c.id);
    }
  }

  return Array.from(matchedIds);
}

function runtimeStatus(
  payloads: OrcaRawPayloads,
  { statusEnv, psEnv, wtEnv, termEnv }: ReturnType<typeof parseProbes>
) {
  const statusRec = asRecord(statusEnv.result);
  const appRec = asRecord(statusRec?.app);
  const runtimeRec = asRecord(statusRec?.runtime);

  const runtimeReady =
    runtimeRec?.reachable === true ||
    runtimeRec?.ready === true ||
    runtimeRec?.running === true ||
    asString(runtimeRec?.state)?.toLowerCase() === 'ready' ||
    asString(runtimeRec?.connectionState)?.toLowerCase() === 'connected';

  const running = statusEnv.ok
    ? runtimeReady ||
      appRec?.running === true ||
      statusRec?.running === true ||
      psEnv.ok ||
      wtEnv.ok ||
      termEnv.ok
    : psEnv.ok || wtEnv.ok || termEnv.ok;

  const version =
    asString(runtimeRec?.appVersion) ??
    asString(appRec?.version) ??
    asString(runtimeRec?.version) ??
    asString(statusRec?.version);

  const runtimeError = !running
    ? (statusEnv.error ?? psEnv.error ?? wtEnv.error ?? 'Orca runtime is not reachable')
    : null;

  // Orca can respond to status and terminal probes even when the worktree list fails.
  const rawWorktrees = worktreeRows(wtEnv.result);
  const orcaRuntime: OrcaRuntimeStatus = {
    available: true,
    running,
    worktreeListAvailable: wtEnv.ok && Array.isArray(rawWorktrees),
    binaryUsed: payloads.binaryUsed,
    version,
    error: runtimeError,
  };
  return { orcaRuntime, rawWorktrees };
}

function parseProbes(payloads: OrcaRawPayloads) {
  const statusEnv = parseOrcaEnvelope(payloads.statusRaw);
  const psEnv = parseOrcaEnvelope(payloads.psRaw);
  const wtEnv = parseOrcaEnvelope(payloads.worktreesRaw);
  const termEnv = parseOrcaEnvelope(payloads.terminalsRaw);
  const agentEnv = parseOrcaEnvelope(payloads.agentsRaw);
  const portsEnv = parseOrcaEnvelope(payloads.portsRaw);
  return { statusEnv, psEnv, wtEnv, termEnv, agentEnv, portsEnv };
}

function parseWorkspace(raw: AnyRecord, fallbackId: string): OrcaWorkspaceInfo {
  const { id, path, name, branch, repoId, issueRef } = worktreeLink(raw, fallbackId);
  const linkedItems = asRecord(raw.linkedItems);
  const prNum =
    asNumber(raw.prNumber) ??
    asNumber(raw.pr) ??
    asNumber(raw.linkedPR) ??
    asNumber(linkedItems?.prNumber) ??
    asNumber(linkedItems?.pr);
  const kindRaw = (firstString(raw.kind, raw.workspaceKind) ?? '').toLowerCase();
  const kind: OrcaWorkspaceInfo['kind'] = kindRaw === 'folder' ? 'folder' : 'worktree';

  const repoRec = asRecord(raw.repo);
  const repoName = firstString(raw.repoName, raw.repo, raw.projectName, raw.project, repoRec?.name);

  const wsActivitySecs = asTimestampSecs(raw.lastActivityAt) ?? asTimestampSecs(raw.lastOutputAt);
  const wsActivityIso = wsActivitySecs ? new Date(wsActivitySecs * 1000).toISOString() : null;

  return {
    id,
    name,
    kind,
    repoId,
    repoName,
    branch,
    path,
    host: firstString(raw.host, raw.hostId),
    workspaceStatus: firstString(raw.workspaceStatus, raw.status),
    comment: asString(raw.comment),
    unread: Boolean(raw.unread ?? raw.isUnread),
    prNumber: prNum,
    issueRef,
    isActive: Boolean(raw.active ?? raw.isActive),
    isMainWorktree: Boolean(raw.isMainWorktree),
    lastActivityAt: wsActivityIso,
    terminals: [],
    agents: [],
    ports: [],
    linkedContainerIds: [],
  };
}

function mergeWorkspace(ws: OrcaWorkspaceInfo, info: OrcaWorkspaceInfo, raw: AnyRecord) {
  ws.repoId ||= info.repoId;
  ws.repoName ||= info.repoName;
  ws.branch ||= info.branch;
  ws.host ||= info.host;
  ws.comment = info.comment || ws.comment;
  ws.workspaceStatus = asString(raw.workspaceStatus) || ws.workspaceStatus;
  ws.prNumber = info.prNumber ?? ws.prNumber;
  ws.issueRef = info.issueRef || ws.issueRef;
  ws.unread ||= Boolean(raw.unread || raw.isUnread);
  ws.isActive ||= Boolean(raw.active || raw.isActive);
  ws.isMainWorktree ||= raw.isMainWorktree === true;
  if (info.lastActivityAt) {
    const existingMs = ws.lastActivityAt ? Date.parse(ws.lastActivityAt) : 0;
    if (!Number.isFinite(existingMs) || Date.parse(info.lastActivityAt) > existingMs)
      ws.lastActivityAt = info.lastActivityAt;
  }
}

function longestPrefix(pathCandidate: string, allWorkspaces: OrcaWorkspaceInfo[]) {
  // Longest prefix match for nested cwds
  let best: OrcaWorkspaceInfo | undefined;
  for (const ws of allWorkspaces) {
    if (!ws.path) continue;
    if (
      pathCandidate === ws.path ||
      pathCandidate.startsWith(ws.path.endsWith('/') ? ws.path : `${ws.path}/`)
    ) {
      if (!best || ws.path.length > best.path.length) best = ws;
    }
  }
  return best;
}

function indexWorkspaces(
  rawWorktrees: unknown,
  psResult: unknown,
  index: ReturnType<typeof indexTerminals>
) {
  const workspaceById = new Map<string, OrcaWorkspaceInfo>();
  const workspaceByPath = new Map<string, OrcaWorkspaceInfo>();

  const prunableIds = new Set<string>();

  const upsertWorkspace = (raw: AnyRecord) => {
    const info = parseWorkspace(raw, `ws-${workspaceById.size + 1}`);
    const { id, path } = info;
    if (raw.prunable === true) {
      prunableIds.add(id);
    }

    const existing = workspaceById.get(id) ?? (path ? workspaceByPath.get(path) : undefined);
    const ws = existing ?? info;
    if (existing) mergeWorkspace(ws, info, raw);
    attachInlineAgents(raw, ws, index);
    workspaceById.set(ws.id, ws);
    if (ws.path) workspaceByPath.set(ws.path, ws);
  };

  for (const item of asArray(rawWorktrees)) {
    const rec = asRecord(item);
    if (rec) upsertWorkspace(rec);
  }

  const psResultRec = asRecord(psResult);
  const rawPsRows = Array.isArray(psResult)
    ? psResult
    : asArray(
        psResultRec?.worktrees ?? psResultRec?.workspaces ?? psResultRec?.rows ?? psResultRec?.items
      );
  for (const item of rawPsRows) {
    const rec = asRecord(item);
    if (rec) upsertWorkspace(rec);
  }

  const allWorkspaces = Array.from(new Set(workspaceById.values()));

  const findWorkspaceFor = (
    worktreeId: string | null,
    pathCandidate: string | null
  ): OrcaWorkspaceInfo | undefined => {
    if (worktreeId && workspaceById.has(worktreeId)) {
      return workspaceById.get(worktreeId);
    }
    if (pathCandidate) {
      if (workspaceByPath.has(pathCandidate)) return workspaceByPath.get(pathCandidate);
      return longestPrefix(pathCandidate, allWorkspaces);
    }
    return undefined;
  };
  return { allWorkspaces, findWorkspaceFor, prunableIds };
}

function attachSessions(
  { findWorkspaceFor }: ReturnType<typeof indexWorkspaces>,
  terminals: OrcaTerminalInfo[],
  agents: OrcaAgentInfo[],
  allPorts: OrcaPortInfo[]
) {
  const orphanTerminals: OrcaTerminalInfo[] = [];
  for (const term of terminals) {
    const ws = findWorkspaceFor(term.worktreeId, term.worktreePath ?? term.cwd);
    if (ws) {
      ws.terminals.push(term);
    } else {
      orphanTerminals.push(term);
    }
  }

  for (const agent of agents) {
    const ws = findWorkspaceFor(agent.worktreeId, agent.worktreePath);
    if (!ws) continue;
    addAgent(ws, agent);
  }

  for (const port of allPorts) {
    if (!port.worktreePath) continue;
    const ws = findWorkspaceFor(null, port.worktreePath);
    if (ws) ws.ports.push(port);
  }
  return orphanTerminals;
}

function filterWorkspaces(
  { allWorkspaces, prunableIds }: ReturnType<typeof indexWorkspaces>,
  orphanTerminals: OrcaTerminalInfo[],
  options?: { repoId?: string }
) {
  // 7. Filter out prunable ghost worktrees (unless they still have live terminals/agents),
  //    then apply exact Orca repoId filter when configured
  const repoIdFilter = options?.repoId?.trim() || null;

  const liveWorkspaces = allWorkspaces.filter(
    (ws) => !prunableIds.has(ws.id) || ws.terminals.length > 0 || ws.agents.length > 0
  );

  const filteredWorkspaces = repoIdFilter
    ? liveWorkspaces.filter((ws) => {
        const wsRepoId = ws.repoId ?? extractRepoIdFromWorktreeId(ws.id);
        return wsRepoId === repoIdFilter;
      })
    : liveWorkspaces;

  const filteredOrphanTerminals = repoIdFilter
    ? orphanTerminals.filter((t) => extractRepoIdFromWorktreeId(t.worktreeId) === repoIdFilter)
    : orphanTerminals;

  // Sort: workspaces with active/waiting/working terminals or agents first, then alphabetically
  filteredWorkspaces.sort((a, b) => {
    const score = (ws: OrcaWorkspaceInfo) => {
      const hasAttention =
        ws.terminals.some((t) => t.agentState === 'blocked' || t.agentState === 'waiting') ||
        ws.agents.some((ag) => ag.state === 'blocked' || ag.state === 'waiting');
      if (hasAttention) return 0;
      const hasWorking =
        ws.terminals.some((t) => t.agentState === 'working') ||
        ws.agents.some((ag) => ag.state === 'working');
      if (hasWorking) return 1;
      const hasRunning = ws.terminals.some((t) => t.status === 'running') || ws.agents.length > 0;
      if (hasRunning) return 2;
      if (ws.isActive) return 3;
      return 4;
    };
    const diff = score(a) - score(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  return { workspaces: filteredWorkspaces, orphanTerminals: filteredOrphanTerminals };
}

export function parseOrcaSnapshot(
  payloads: OrcaRawPayloads,
  containers: ContainerInfo[],
  options?: { repoId?: string }
): {
  orcaRuntime: OrcaRuntimeStatus;
  workspaces: OrcaWorkspaceInfo[];
  orphanTerminals: OrcaTerminalInfo[];
  allPorts: OrcaPortInfo[];
  warnings: string[];
} {
  const warnings: string[] = [];

  if (!payloads.binaryUsed) {
    return {
      orcaRuntime: {
        available: false,
        running: false,
        worktreeListAvailable: false,
        binaryUsed: null,
        version: null,
        error:
          'Orca CLI was not found on the target host (looked for `orca-ide` on Linux or `orca` on macOS). Set an explicit binary path or use Local Paired Environment mode.',
      },
      workspaces: [],
      orphanTerminals: [],
      allPorts: [],
      warnings,
    };
  }

  const probes = parseProbes(payloads);
  const { psEnv, wtEnv, termEnv, agentEnv, portsEnv } = probes;
  const { orcaRuntime, rawWorktrees } = runtimeStatus(payloads, probes);
  if (!orcaRuntime.running && !psEnv.ok && !wtEnv.ok && !termEnv.ok) {
    return {
      orcaRuntime,
      workspaces: [],
      orphanTerminals: [],
      allPorts: [],
      warnings,
    };
  }

  if (psEnv.error && !psEnv.ok) warnings.push(`orca worktree ps: ${psEnv.error}`);
  if (termEnv.error && !termEnv.ok) warnings.push(`orca terminal list: ${termEnv.error}`);

  const index = indexTerminals(termEnv.result);
  const agents = parseAgents(agentEnv.result, index);
  const allPorts = parsePorts(portsEnv.result);
  const workspaces = indexWorkspaces(rawWorktrees, psEnv.result, index);
  const orphanTerminals = attachSessions(workspaces, index.terminals, agents, allPorts);
  correlateContainersToWorkspaces(workspaces.allWorkspaces, containers);
  return {
    orcaRuntime,
    ...filterWorkspaces(workspaces, orphanTerminals, options),
    allPorts,
    warnings,
  };
}
