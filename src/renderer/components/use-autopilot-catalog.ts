import { useEffect, useState } from 'react';
import type { AutopilotAgentConfig, AutopilotCatalogResult } from '../../shared/autopilot';
import { useProviderModels } from '../use-provider-models';
import { runsAgent, type StepDraft } from './autopilot-flow-draft';

export function useAutopilotCatalog(
  projectId: string,
  step?: StepDraft,
  evaluator?: AutopilotAgentConfig
) {
  const [catalog, setCatalog] = useState<AutopilotCatalogResult | null>(null);
  const agent = evaluator ?? (step && runsAgent(step) ? step : undefined);
  const models = useProviderModels(projectId, agent?.harness, { model: agent?.model });

  useEffect(() => {
    let cancelled = false;
    void window.benri
      .listAutopilotCatalog(projectId)
      .then((res) => {
        if (cancelled) return;
        setCatalog(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setCatalog({
          ok: false,
          root: null,
          skills: [],
          harnesses: [],
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  return { catalog, models };
}
