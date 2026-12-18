import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AutopilotConfigSnapshot,
  AutopilotSaveRequest,
  AutopilotSaveResult,
} from '../shared/autopilot';
import type { ProjectConfig } from '../shared/types';

function failedConfigSnapshot(err: unknown): AutopilotConfigSnapshot {
  return {
    ok: false,
    source: 'none',
    config: null,
    repoRoot: null,
    repoPath: null,
    benriHash: null,
    repoHash: null,
    drift: false,
    benriConfig: null,
    repoConfig: null,
    error: err instanceof Error ? err.message : String(err),
  };
}

async function fetchAutopilotConfigSnapshot(projectId: string): Promise<AutopilotConfigSnapshot> {
  try {
    return await window.benri.getAutopilotConfig(projectId);
  } catch (err) {
    return failedConfigSnapshot(err);
  }
}

export function useAutopilotConfig(
  project: ProjectConfig | null,
  onProjectsChanged: () => Promise<void>
) {
  const [snapshot, setSnapshot] = useState<AutopilotConfigSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const requestId = useRef(0);

  const projectId = project?.id ?? null;
  const projectUpdatedAt = project?.updatedAt ?? null;

  const reload = useCallback(async () => {
    if (!projectId) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    const id = ++requestId.current;
    setLoading(true);
    const next = await fetchAutopilotConfigSnapshot(projectId);
    if (requestId.current !== id) return;
    setSnapshot(next);
    setLoading(false);
  }, [projectId]);

  useEffect(() => {
    requestId.current += 1;
    setSnapshot(null);
    if (!projectId) {
      setLoading(false);
      return;
    }
    void projectUpdatedAt;
    void reload();
  }, [projectId, projectUpdatedAt, reload]);

  const saveConfig = useCallback(
    async (request: Omit<AutopilotSaveRequest, 'projectId'>): Promise<AutopilotSaveResult> => {
      if (!projectId) {
        return { ok: false, code: 'failed', error: 'Select a project first.' };
      }
      setSaving(true);
      try {
        const res = await window.benri.saveAutopilotConfig({ ...request, projectId });
        if (res.ok) {
          setSnapshot(res.snapshot);
          if (res.updated.includes('benri')) {
            await onProjectsChanged();
          }
        } else if (res.snapshot) {
          setSnapshot(res.snapshot);
        }
        return res;
      } catch (err) {
        return {
          ok: false,
          code: 'failed',
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        setSaving(false);
      }
    },
    [projectId, onProjectsChanged]
  );

  return {
    configSnap: snapshot,
    loading,
    saving,
    reload,
    saveConfig,
  };
}
