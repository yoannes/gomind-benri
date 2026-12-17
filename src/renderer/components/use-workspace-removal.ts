import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProjectConfig,
  WorkspaceRemoveRequest,
  WorkspaceRemoveResult,
} from '../../shared/types';
import { removalChoiceKey } from '../workspace-preferences';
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
  project: ProjectConfig | null,
  userId: string | undefined,
  onRemoved: (target: PendingRemoveWorkspace) => void
) {
  const [selection, setSelection] = useState<
    (PendingRemoveWorkspace & { choiceKey: string }) | null
  >(null);
  const [notices, setNotices] = useState<WorkspaceRemovalNotice[]>([]);
  const seq = useRef(0);
  const choiceKey = project && removalChoiceKey(project, userId);
  const pending = selection?.choiceKey === choiceKey ? selection : null;

  // Never switch to a different user's saved options inside an open confirmation.
  useEffect(() => {
    if (selection && !pending) setSelection(null);
  }, [selection, pending]);

  function setPending(target: PendingRemoveWorkspace | null) {
    setSelection(
      target && choiceKey && target.projectId === project?.id ? { ...target, choiceKey } : null
    );
  }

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
      setSelection((prev) => (prev === target ? null : prev));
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
    notices: notices.filter((item) => item.projectId === project?.id),
    dismissNotice,
  };
}
