import { useCallback, useState } from 'react';
import {
  PROVIDER_KINDS,
  type SkillSelection,
  type TaskWorkspaceRequest,
  type TaskWorkspaceResult,
} from '../../shared/types';
import type { EffortDefaults } from '../use-agent-efforts';

export interface Creation extends TaskWorkspaceRequest {
  existing?: string;
  result?: TaskWorkspaceResult;
}

// Requests survive closing the popover, changing tabs and switching projects.
export function useWorkspaceCreation(projectId: string | undefined, efforts: EffortDefaults) {
  const [requests, setRequests] = useState<Creation[]>([]);
  const dismiss = useCallback((request: Creation) => {
    setRequests((prev) => prev.filter((item) => item !== request));
  }, []);
  async function create(taskId: string, selection?: SkillSelection, existing?: string) {
    if (!projectId) return;
    const provider = PROVIDER_KINDS.find((kind) => kind === selection?.agent);
    const skill =
      selection && provider ? { ...selection, reasoningEffort: efforts[provider] } : selection;
    const request = { projectId, taskId, skill, existing };
    setRequests((prev) => [
      ...prev.filter((item) => item.projectId !== projectId || item.taskId !== taskId),
      request,
    ]);
    let result: TaskWorkspaceResult;
    try {
      if (existing && skill) {
        const run = await window.benri.runWorkspaceSkill({
          projectId,
          taskId,
          workspaceId: existing,
          skill,
        });
        result = { ok: true, workspaceId: existing, skill: run };
      } else {
        result = await window.benri.createTaskWorkspace({ projectId, taskId, skill });
      }
    } catch (err) {
      result = {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not confirm the request.',
      };
    }
    setRequests((prev) => prev.map((item) => (item === request ? { ...item, result } : item)));
    return result;
  }
  return {
    requests: requests.filter((item) => item.projectId === projectId),
    creatingForProject: (targetProjectId: string) =>
      requests.filter(
        (item) => item.projectId === targetProjectId && !item.result && !item.existing
      ),
    create,
    dismiss,
  };
}

export type WorkspaceCreation = ReturnType<typeof useWorkspaceCreation>;
