import { hasControlCharacters } from './control-characters';
import type { ProjectConfig, WorkspaceInfo } from './types';

export interface WorkspaceFileTarget {
  projectId: string;
  workspaceId: string;
  scope: string;
}

export function workspaceFileTarget(
  project: ProjectConfig,
  workspace: WorkspaceInfo,
  owner: string | null | undefined
): WorkspaceFileTarget {
  return {
    projectId: project.id,
    workspaceId: workspace.id,
    scope: JSON.stringify([
      project.id,
      project.updatedAt,
      workspace.id,
      workspace.repoId,
      workspace.kind,
      workspace.path,
      workspace.branch,
      owner,
    ]),
  };
}

export interface WorkspaceFile {
  path: string;
  change: 'M' | 'A' | '?' | 'U' | null;
}

export interface WorkspaceFileIndex {
  files: WorkspaceFile[];
  partial: boolean;
}

export const workspaceFileLimit = 1024 * 1024;

export interface WorkspaceFileEdit {
  path: string;
  version: string;
  text: string;
}

export type WorkspaceFileSave =
  | { kind: 'saved'; version: string }
  | { kind: 'conflict' | 'unavailable' | 'invalid' | 'unconfirmed' };

export type WorkspaceFilePreview =
  | { kind: 'text'; text: string; bytes: number; version: string }
  | { kind: 'binary' | 'too-large' | 'python-required' };

const privateName =
  /^(?:\.git|\.env.*|\.ssh|\.gnupg|\.aws|\.secrets?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p8|p12|pfx|jks|keystore|mobileprovision|provisionprofile))$/i;

export function isWorkspaceFilePath(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 4096 ||
    path.includes('\\') ||
    path.includes('\uFFFD') ||
    hasControlCharacters(path)
  )
    return false;
  const parts = path.split('/');
  return (
    parts.length <= 64 &&
    parts.every((part) => part && part !== '.' && part !== '..' && !privateName.test(part))
  );
}
