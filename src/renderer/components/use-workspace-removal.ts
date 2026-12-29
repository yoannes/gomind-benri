import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ContainerInfo,
  GomindTaskInfo,
  ProjectConfig,
  ProjectSnapshot,
  WorkspaceInfo,
  WorkspaceRemoveResult,
} from '../../shared/types';
import type { WorkspaceAttentionInfo } from '../../shared/workflow';
import {
  type RemovalChoice,
  rememberRemovalChoice,
  removalChoiceKey,
} from '../workspace-preferences';

export interface PendingRemoveWorkspace {
  projectId: string;
  workspace: WorkspaceInfo;
  task: GomindTaskInfo | null;
  linkedContainers: ContainerInfo[];
}

export interface RemovalReview {
  choice: RemovalChoice;
  failure: Extract<WorkspaceRemoveResult, { ok: false }>;
}

export interface WorkspaceRemovalNotice {
  id: string;
  label: string;
  result?: WorkspaceRemoveResult;
  canReview: boolean;
}

type Selection = PendingRemoveWorkspace & {
  choiceKey: string;
  projectUpdatedAt: string;
  review?: RemovalReview;
};

interface Removal {
  id: string;
  target: Selection;
  choice: RemovalChoice;
  result?: WorkspaceRemoveResult;
}

export function workspaceRemovalTitle(attention?: WorkspaceAttentionInfo) {
  return attention?.kind === 'stale_stack' && attention.runningContainers > 0
    ? 'Remove workspace and keep containers running'
    : 'Remove workspace';
}

function removalIdKey(projectId: string, workspaceId: string) {
  return JSON.stringify([projectId, workspaceId]);
}

function removalKey({ projectId, workspace }: PendingRemoveWorkspace) {
  return removalIdKey(projectId, workspace.id);
}

function canRemoveWorkspace(
  workspace: WorkspaceInfo,
  isRoot: boolean,
  snapshot: ProjectSnapshot | null
): boolean {
  if (isRoot || !workspace.path) return false;
  return workspace.kind === 'git-worktree' && Boolean(snapshot?.connected);
}

function linkedContainersFor(workspace: WorkspaceInfo, snapshot: ProjectSnapshot) {
  return snapshot.containers.filter((c) => workspace.linkedContainerIds.includes(c.id));
}

function reviewSelection(
  { target, choice, result }: Removal,
  snapshot: ProjectSnapshot | null,
  projectUpdatedAt: string | undefined
): Selection | undefined {
  if (!result || result.ok || result.code === 'unconfirmed') return;
  if (snapshot?.projectId !== target.projectId || projectUpdatedAt !== target.projectUpdatedAt)
    return;
  const previous = target.workspace;
  const workspace = snapshot.workspaces.find(
    (ws) =>
      ws.id === previous.id &&
      ws.path === previous.path &&
      ws.branch === previous.branch &&
      ws.kind === previous.kind &&
      ws.repoId === previous.repoId &&
      !ws.isMainWorktree
  );
  if (!workspace || !canRemoveWorkspace(workspace, false, snapshot)) return;
  return {
    ...target,
    workspace,
    linkedContainers: linkedContainersFor(workspace, snapshot),
    review: { choice, failure: result },
  };
}

export function useWorkspaceRemoval(
  project: ProjectConfig | null,
  userId: string | undefined,
  snapshot: ProjectSnapshot | null,
  onRemoved: (target: PendingRemoveWorkspace) => void
) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [removals, setRemovals] = useState<Removal[]>([]);
  const inFlight = useRef(new Set<string>());
  const choiceKey = project && removalChoiceKey(project, userId);
  const pending =
    selection?.choiceKey === choiceKey && selection.projectUpdatedAt === project?.updatedAt
      ? selection
      : null;

  useEffect(() => {
    if (selection && !pending) setSelection(null);
  }, [selection, pending]);

  function setPending(target: PendingRemoveWorkspace | null) {
    if (!target) {
      setSelection(null);
      return;
    }
    if (!project || !choiceKey || target.projectId !== project.id) return;
    if (inFlight.current.has(removalKey(target))) return;
    setSelection({ ...target, choiceKey, projectUpdatedAt: project.updatedAt });
  }

  const dismissNotice = useCallback((id: string) => {
    setRemovals((prev) => prev.filter((item) => item.id !== id || !item.result));
  }, []);

  async function confirm(choice: RemovalChoice) {
    const target = pending;
    if (!target) return;
    const key = removalKey(target);
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    const removal = { id: crypto.randomUUID(), target, choice };
    setSelection(null);
    setRemovals((prev) => [...prev.filter((item) => removalKey(item.target) !== key), removal]);

    const workspace = target.workspace;
    let result: WorkspaceRemoveResult;
    try {
      result = await rememberRemovalChoice(
        target.choiceKey,
        choice,
        window.benri.removeWorkspace({
          projectId: target.projectId,
          workspaceId: workspace.id,
          force: choice.force,
          deleteBranch: Boolean(workspace.branch) && choice.deleteBranch,
        })
      );
    } catch {
      result = {
        ok: false,
        code: 'unconfirmed',
        error: 'Check the workspace list to confirm whether removal finished.',
      };
    } finally {
      inFlight.current.delete(key);
    }
    setRemovals((prev) => prev.map((item) => (item === removal ? { ...item, result } : item)));
    if (result.ok) onRemoved(target);
  }

  const activeRemovalKeys = new Set(
    removals.filter((item) => !item.result).map((item) => removalKey(item.target))
  );
  const projectRemovals = removals.filter((item) => item.target.projectId === project?.id);
  const reviews = new Map<string, Selection>();
  const notices: WorkspaceRemovalNotice[] = projectRemovals
    .filter((item) => item.target.choiceKey === choiceKey)
    .map((item) => {
      const review = reviewSelection(item, snapshot, project?.updatedAt);
      if (review) reviews.set(item.id, review);
      return {
        id: item.id,
        label: item.target.task?.id || item.target.workspace.name,
        result: item.result,
        canReview: Boolean(review),
      };
    });

  function reviewNotice(id: string) {
    const target = reviews.get(id);
    if (target && !inFlight.current.has(removalKey(target))) {
      setSelection(target);
    }
  }

  function requestRemoval(item: {
    workspace: WorkspaceInfo;
    task: GomindTaskInfo | null;
    isRoot: boolean;
  }) {
    if (!project || snapshot?.projectId !== project.id) return;
    if (!canRemoveWorkspace(item.workspace, item.isRoot, snapshot)) return;
    setPending({
      projectId: project.id,
      workspace: item.workspace,
      task: item.task,
      linkedContainers: linkedContainersFor(item.workspace, snapshot),
    });
  }

  const isRemoving = (workspaceId: string | null, projectId = project?.id) =>
    Boolean(
      projectId && workspaceId && activeRemovalKeys.has(removalIdKey(projectId, workspaceId))
    );

  return {
    pending,
    setPending,
    requestRemoval,
    confirm,
    canRemove: (item: { workspace: WorkspaceInfo; isRoot: boolean }) =>
      Boolean(project && snapshot?.projectId === project.id) &&
      !isRemoving(item.workspace.id) &&
      canRemoveWorkspace(item.workspace, item.isRoot, snapshot),
    isRemoving,
    notices,
    dismissNotice,
    reviewNotice,
  };
}

export type WorkspaceRemoval = ReturnType<typeof useWorkspaceRemoval>;
