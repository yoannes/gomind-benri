import type { ProjectConfig, WorkspaceInfo } from '../../src/shared/types';
import { type WorkspaceFileTarget, workspaceFileTarget } from '../../src/shared/workspace-files';

type ReadKind = 'git' | 'tree' | 'preview';
type Kind = ReadKind | 'save';
type Selection = { project: ProjectConfig; workspace: WorkspaceInfo; owner?: string | null };
type Operation<T> = (
  project: ProjectConfig,
  workspace: WorkspaceInfo,
  current: () => boolean,
  signal: AbortSignal
) => Promise<T | null>;

export function isFileTarget(value: unknown): value is WorkspaceFileTarget {
  return (
    !!value &&
    typeof value === 'object' &&
    'scope' in value &&
    typeof value.scope === 'string' &&
    value.scope.length <= 32768 &&
    'projectId' in value &&
    'workspaceId' in value &&
    typeof value.projectId === 'string' &&
    typeof value.workspaceId === 'string'
  );
}

// The main window has one overview, tree and editor. A save may outlive a
// workspace switch, so track writes independently for each checkout.
export class WorkspaceOperations {
  private readonly pending = new Map<
    string,
    WorkspaceFileTarget & { controller: AbortController }
  >();

  private readonly resolve: (id: string, workspaceId: string) => Selection | null;

  constructor(resolve: WorkspaceOperations['resolve']) {
    this.resolve = resolve;
  }

  async run<T>(
    kind: Kind,
    id: unknown,
    workspaceId: unknown,
    authorized: () => boolean,
    operation: Operation<T>,
    scope?: string
  ) {
    if (
      !authorized() ||
      typeof id !== 'string' ||
      !id.trim() ||
      id.length > 256 ||
      typeof workspaceId !== 'string' ||
      !workspaceId.trim() ||
      workspaceId.length > 8192
    )
      return null;
    const selection = this.resolve(id, workspaceId);
    if (!selection) return null;
    const { project, workspace, owner } = selection;
    if (project.sharedRelay && !owner) return null;
    const target = workspaceFileTarget(project, workspace, owner);
    if (kind !== 'git' && scope !== target.scope) return null;
    const controller = new AbortController();
    const current = () => {
      if (controller.signal.aborted || !authorized()) return false;
      const next = this.resolve(id, workspaceId);
      return (
        next?.project === project &&
        workspaceFileTarget(project, next.workspace, next.owner).scope === target.scope
      );
    };
    // Never cancel a write to start another one. A lost reply does not
    // establish whether the remote file was already replaced.
    const key = kind === 'save' ? `save:${target.scope}` : kind;
    if (kind === 'save' && this.pending.has(key)) return null;
    this.pending.get(key)?.controller.abort();
    this.pending.set(key, { ...target, controller });
    try {
      const result = await operation(project, workspace, current, controller.signal);
      return current() ? result : null;
    } catch {
      // Keep remote errors and checkout paths out of IPC failures.
      return null;
    } finally {
      if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
    }
  }

  cancel(kind: ReadKind, id: unknown, workspaceId: unknown, scope?: string) {
    const read = this.pending.get(kind);
    if (
      read &&
      read.projectId === id &&
      read.workspaceId === workspaceId &&
      (kind === 'git' || read.scope === scope)
    )
      read.controller.abort();
  }

  clear() {
    for (const read of this.pending.values()) read.controller.abort();
    this.pending.clear();
  }
}
