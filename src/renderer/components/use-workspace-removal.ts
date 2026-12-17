import { useCallback, useRef, useState } from 'react';
import type { WorkspaceRemoveRequest, WorkspaceRemoveResult } from '../../shared/types';
import type { PendingRemoveWorkspace } from './ConfirmRemoveWorkspaceModal';

export interface WorkspaceRemovalNotice {
  id: string;
  projectId: string;
  label: string;
  title: string;
  warning?: string;
}

type RemoveOptions = Pick<
  WorkspaceRemoveRequest,
  'force' | 'deleteBranch' | 'runHooks' | 'allowFailedArchiveHook'
>;

export function useWorkspaceRemoval(
  projectId: string | undefined,
  onRemoved: (target: PendingRemoveWorkspace) => void
) {
  const [pending, setPending] = useState<PendingRemoveWorkspace | null>(null);
  const [notices, setNotices] = useState<WorkspaceRemovalNotice[]>([]);
  const seq = useRef(0);

  const dismissNotice = useCallback((id: string) => {
    setNotices((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const confirm = async (options: RemoveOptions): Promise<WorkspaceRemoveResult> => {
    const target = pending;
    if (!target) {
      return { ok: false, code: 'not_found', error: 'No workspace selected.' };
    }
    const result = await window.benri.removeWorkspace({
      projectId: target.projectId,
      workspaceId: target.workspace.id,
      ...options,
    });
    if (result.ok) {
      setPending((prev) =>
        prev?.projectId === target.projectId && prev.workspace.id === target.workspace.id
          ? null
          : prev
      );
      onRemoved(target);
      seq.current += 1;
      const notice: WorkspaceRemovalNotice = {
        id: `rm-${seq.current}`,
        projectId: target.projectId,
        label: target.task?.id || target.workspace.name,
        title: result.branchDeleted ? 'Workspace & branch removed' : 'Workspace removed',
        warning: result.warning,
      };
      setNotices((prev) => [...prev, notice]);
    }
    return result;
  };

  return {
    pending,
    setPending,
    confirm,
    notices: notices.filter((item) => item.projectId === projectId),
    dismissNotice,
  };
}
