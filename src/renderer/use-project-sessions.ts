import { useMemo, useState } from 'react';
import type { ProjectConfig, ProjectSnapshot } from '../shared/types';
import { useSessionClose } from './use-session-close';
import { useSessionTabs } from './use-session-tabs';
import { applyClosingSessions } from './workspace-sessions';

/**
 * Single source of truth for workspace session views, tabs and in-flight
 * closes. While a close request runs, every consumer (sidebar, overview,
 * workspace cards, tab bar and terminal counts) reads the same filtered
 * snapshots instead of drifting out of sync.
 */
export function useProjectSessions(
  rawSnapshots: Record<string, ProjectSnapshot>,
  selectedProject: ProjectConfig | null,
  query: string
) {
  const [closingByProject, setClosingByProject] = useState<Record<string, string[]>>({});
  const snapshots = useMemo(
    () => applyClosingSessions(rawSnapshots, closingByProject),
    [rawSnapshots, closingByProject]
  );
  const snapshot = selectedProject ? (snapshots[selectedProject.id] ?? null) : null;
  const rawSnapshot = selectedProject ? (rawSnapshots[selectedProject.id] ?? null) : null;
  const sessionTabs = useSessionTabs(selectedProject, snapshot, query);
  const sessionClose = useSessionClose(
    selectedProject,
    sessionTabs,
    rawSnapshot,
    setClosingByProject
  );
  return { snapshots, sessionTabs, sessionClose };
}
