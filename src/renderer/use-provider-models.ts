import { useEffect, useState } from 'react';
import { type ProviderModelChoice, validModelId } from '../shared/autopilot-model';
import type { ProviderKind } from '../shared/types';

// Codex and Claude return catalogs. Antigravity reports one model at a time.
export function useProviderModels(
  projectId: string,
  provider: ProviderKind | undefined,
  {
    model,
    sessionId,
    scope,
    refresh,
  }: { model?: string; sessionId?: string; scope?: string; refresh?: number } = {}
) {
  const requested = provider === 'antigravity' ? model : undefined;
  const key = JSON.stringify([projectId, provider, requested, sessionId, scope]);
  const [loaded, setLoaded] = useState<{ key: string; items: ProviderModelChoice[] | null }>();
  const valid = requested === undefined || validModelId(requested);
  useEffect(() => {
    if (!provider || !valid) {
      setLoaded(undefined);
      return;
    }
    // Keep a verified project default active during a refresh of the same account.
    setLoaded((current) =>
      refresh && current?.items && current.key === key ? current : undefined
    );
    let cancelled = false;
    // Wait for typing to settle before starting a CLI for an Antigravity model ID.
    const timer = window.setTimeout(
      () => {
        void window.benri
          .listProviderModels(projectId, provider, requested, sessionId)
          .catch(() => null)
          .then((items) => {
            if (!cancelled) setLoaded({ key, items });
          });
      },
      requested && !sessionId ? 350 : 0
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [key, projectId, provider, requested, sessionId, valid, refresh]);
  if (!valid) return null;
  return loaded?.key === key ? loaded.items : undefined;
}
