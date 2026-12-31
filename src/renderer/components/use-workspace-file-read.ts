import { useEffect, useState } from 'react';
import type { WorkspaceFileTarget } from '../../shared/workspace-files';

export function useWorkspaceFileRead<T>(
  { projectId, workspaceId, scope }: WorkspaceFileTarget,
  kind: 'tree' | 'preview',
  read: ((target: WorkspaceFileTarget) => Promise<T | null>) | null,
  savedRevision = 0
) {
  const [reloads, setReloads] = useState(0);
  const revision = savedRevision + reloads;
  const [response, setResponse] = useState<{ revision: number; value: T | null }>();
  const loaded = response?.revision === revision;
  useEffect(() => {
    // Only the visible tab can own the preview read. Keep completed reads
    // when switching tabs and resume an interrupted load on re-selection.
    if (!read || loaded) return;
    const target = { projectId, workspaceId, scope };
    let pending = true;
    const finish = (value: T | null) => {
      if (!pending) return;
      pending = false;
      setResponse({ revision, value });
    };
    // Skip intermediate selections during rapid keyboard navigation.
    const timer = window.setTimeout(() => {
      void read(target).then(finish, () => finish(null));
    }, 80);
    return () => {
      window.clearTimeout(timer);
      if (pending) void window.benri.cancelWorkspaceFiles(target, kind).catch(() => {});
      pending = false;
    };
  }, [projectId, workspaceId, scope, kind, read, revision, loaded]);

  function refresh() {
    setReloads((prev) => prev + 1);
  }
  return { result: loaded ? response.value : undefined, refresh };
}
