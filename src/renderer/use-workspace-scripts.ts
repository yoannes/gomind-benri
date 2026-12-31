import { useEffect, useRef, useState } from 'react';
import type { ProjectConfig, ProjectTasksSnapshot } from '../shared/types';
import { chooseWorkflowYaml } from '../shared/workflow';
import { parseWorkspaceScriptsFromYaml } from '../shared/workspace-scripts';

export interface WorkspaceScriptsAvailability {
  hasSetup: boolean;
  hasArchive: boolean;
}

const EMPTY: WorkspaceScriptsAvailability = { hasSetup: false, hasArchive: false };

function availabilityFromYaml(
  savedYaml: string | null | undefined,
  repoYaml: string | null | undefined
): WorkspaceScriptsAvailability {
  const chosen = chooseWorkflowYaml(savedYaml, repoYaml);
  if (!chosen) return EMPTY;
  const parsed = parseWorkspaceScriptsFromYaml(chosen.yaml);
  if (!parsed.ok) return EMPTY;
  return {
    hasSetup: Boolean(parsed.scripts.setup),
    hasArchive: Boolean(parsed.scripts.archive),
  };
}

export function useWorkspaceScripts(
  project: ProjectConfig | null,
  tasksSnap: ProjectTasksSnapshot | null
): WorkspaceScriptsAvailability {
  const tasksCreate = tasksSnap?.config?.workspaceCreate;
  const [fallback, setFallback] = useState<{
    scope: string;
    value: WorkspaceScriptsAvailability;
  } | null>(null);
  const requestId = useRef(0);

  const projectId = project?.id ?? null;
  const updatedAt = project?.updatedAt ?? null;
  const savedYaml = project?.workflowYaml ?? null;
  const scope = projectId ? `${projectId}:${updatedAt ?? ''}` : '';

  useEffect(() => {
    if (!projectId || tasksCreate !== undefined) return;
    const id = ++requestId.current;
    void window.benri
      .readRepoWorkflow(projectId)
      .then((res) => {
        if (requestId.current !== id) return;
        const value = availabilityFromYaml(savedYaml, res.ok ? res.yaml : null);
        setFallback({ scope, value });
      })
      .catch(() => {
        if (requestId.current !== id) return;
        setFallback({ scope, value: availabilityFromYaml(savedYaml, null) });
      });
  }, [projectId, scope, savedYaml, tasksCreate]);

  if (tasksCreate !== undefined) {
    return {
      hasSetup: Boolean(tasksCreate.setup),
      hasArchive: Boolean(tasksCreate.archive),
    };
  }
  if (!projectId) return EMPTY;
  if (fallback?.scope === scope) return fallback.value;
  return availabilityFromYaml(savedYaml, null);
}
