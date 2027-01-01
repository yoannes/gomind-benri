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
  emptyFolder?: true;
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

export type WorkspaceTreeEdit =
  | { kind: 'new-file' | 'new-folder'; path: string }
  | { kind: 'rename' | 'duplicate'; path: string; folder: boolean; name: string }
  | { kind: 'delete'; path: string; folder: boolean };

export type WorkspaceTreeResult = {
  kind: 'changed' | 'exists' | 'invalid' | 'unavailable' | 'unconfirmed' | 'python-required';
};

export function treeDestination(edit: WorkspaceTreeEdit) {
  if (edit.kind === 'delete') return null;
  if (edit.kind === 'rename' || edit.kind === 'duplicate')
    return edit.path.slice(0, edit.path.lastIndexOf('/') + 1) + edit.name;
  return edit.path;
}

export type WorkspaceFilePreview =
  | { kind: 'text'; text: string; bytes: number; version: string }
  | { kind: 'binary' | 'too-large' | 'python-required' };

export const privateWorkspaceName =
  /^(?:\.git|\.env.*|\.ssh|\.gnupg|\.aws|\.secrets?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p8|p12|pfx|jks|keystore|mobileprovision|provisionprofile))$/i;

export function isWorkspaceFilePath(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 4096 ||
    path.includes('\\') ||
    path.includes('\uFFFD') ||
    /[\uD800-\uDFFF]/u.test(path) ||
    hasControlCharacters(path)
  )
    return false;
  const parts = path.split('/');
  return (
    parts.length <= 64 &&
    parts.every((part) => part && part !== '.' && part !== '..' && !privateWorkspaceName.test(part))
  );
}

function validName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 255 &&
    !!name.trim() &&
    !name.includes('/') &&
    new TextEncoder().encode(name).length <= 255
  );
}

export function isWorkspaceTreeEdit(edit: unknown): edit is WorkspaceTreeEdit {
  if (!edit || typeof edit !== 'object' || !('kind' in edit) || !('path' in edit)) return false;
  const { kind, path } = edit;
  if (!isWorkspaceFilePath(path)) return false;
  if (kind === 'new-file' || kind === 'new-folder') return validName(path.split('/').at(-1));
  if (!('folder' in edit) || typeof edit.folder !== 'boolean') return false;
  if (kind === 'delete') return true;
  if (kind !== 'rename' && kind !== 'duplicate') return false;
  if (!('name' in edit) || !validName(edit.name)) return false;
  const { name } = edit;
  const destination = treeDestination({ kind, path, name, folder: edit.folder });
  return destination !== path && isWorkspaceFilePath(destination);
}
