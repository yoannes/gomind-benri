import { basename } from 'node:path/posix';
import type { ContainerInfo, ProjectConfig, WorkspaceInfo } from '../../src/shared/types';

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
  workspaces: WorkspaceInfo[],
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

/**
 * Derive project-scoped container IDs from the workspaces and repo path.
 * Returns null for a server-wide view.
 */
export function resolveProjectContainerIds(
  project: Pick<ProjectConfig, 'repositoryPath'>,
  workspaces: WorkspaceInfo[],
  containers: ContainerInfo[]
): string[] | null {
  if (!project.repositoryPath) return null;

  const matchedIds = new Set<string>();
  const basePaths = new Set<string>();

  for (const ws of workspaces) {
    for (const cid of ws.linkedContainerIds) matchedIds.add(cid);
    if (ws.path) basePaths.add(ws.path);
  }

  addRepoRoot(project.repositoryPath, basePaths);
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
