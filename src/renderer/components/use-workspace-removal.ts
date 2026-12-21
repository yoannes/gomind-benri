import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ContainerInfo,
  GomindTaskInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProjectSnapshot,
  WorkspaceRemoveResult,
} from '../../shared/types';
import {
  type RemovalChoice,
  rememberRemovalChoice,
  removalChoiceKey,
} from '../workspace-preferences';

export interface PendingRemoveWorkspace {
  projectId: string;
  workspace: OrcaWorkspaceInfo;
  task: GomindTaskInfo | null;
  linkedContainers: ContainerInfo[];
  supportsArchiveHooks: boolean;
}

export interface RemovalReview {
  choice: RemovalChoice;
  allowFailedArchiveHook: boolean;
  failure: Extract<WorkspaceRemoveResult, { ok: false }>;
}

export interface WorkspaceRemovalNotice {
  id: string;
  label: string;
  runHooks: boolean;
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
  allowFailedArchiveHook: boolean;
  runHooks: boolean;
  result?: WorkspaceRemoveResult;
}

function removalKey({ projectId, workspace }: PendingRemoveWorkspace) {
  return JSON.stringify([projectId, workspace.id]);
}

function reviewSelection(
  { target, choice, allowFailedArchiveHook, result }: Removal,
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
  if (!workspace) return;
  if (!(workspace.kind === 'git-worktree' ? snapshot.connected : snapshot.orcaRuntime.running))
    return;
  return {
    ...target,
    workspace,
    linkedContainers: snapshot.containers.filter((c) =>
      workspace.linkedContainerIds.includes(c.id)
    ),
    supportsArchiveHooks:
      workspace.kind !== 'git-worktree' || Boolean(snapshot.gitWorktrees?.hasOrcaConfig),
    review: { choice, allowFailedArchiveHook, failure: result },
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

  async function confirm(choice: RemovalChoice, allowFailedArchiveHook: boolean) {
    const target = pending;
    if (!target) return;
    const key = removalKey(target);
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    const runHooks = target.supportsArchiveHooks && choice.runHooks;
    const removal = { id: crypto.randomUUID(), target, choice, allowFailedArchiveHook, runHooks };
    setSelection(null);
    setRemovals((prev) => [...prev.filter((item) => removalKey(item.target) !== key), removal]);

    const workspace = target.workspace;
    const isWorktree = workspace.kind !== 'folder';
    let result: WorkspaceRemoveResult;
    try {
      result = await rememberRemovalChoice(
        target.choiceKey,
        choice,
        window.benri.removeWorkspace({
          projectId: target.projectId,
          workspaceId: workspace.id,
          force: isWorktree && choice.force,
          deleteBranch: isWorktree && Boolean(workspace.branch) && choice.deleteBranch,
          runHooks,
          allowFailedArchiveHook: runHooks && allowFailedArchiveHook,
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

  const projectRemovals = removals.filter((item) => item.target.projectId === project?.id);
  const removingWorkspaceIds = new Set(
    projectRemovals.filter((item) => !item.result).map((item) => item.target.workspace.id)
  );
  const reviews = new Map<string, Selection>();
  const notices: WorkspaceRemovalNotice[] = projectRemovals
    .filter((item) => item.target.choiceKey === choiceKey)
    .map((item) => {
      const review = reviewSelection(item, snapshot, project?.updatedAt);
      if (review) reviews.set(item.id, review);
      return {
        id: item.id,
        label: item.target.task?.id || item.target.workspace.name,
        runHooks: item.runHooks,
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

  return {
    pending,
    setPending,
    confirm,
    isRemoving: (workspaceId: string | null) => removingWorkspaceIds.has(workspaceId ?? ''),
    notices,
    dismissNotice,
    reviewNotice,
  };
}

export type WorkspaceRemoval = ReturnType<typeof useWorkspaceRemoval>;
