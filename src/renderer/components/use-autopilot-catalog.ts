import { useEffect, useRef, useState } from 'react';
import type { AutopilotAgentConfig, AutopilotCatalogResult } from '../../shared/autopilot';
import type { CodexModelChoice } from '../../shared/autopilot-model';
import { runsAgent, type StepDraft } from './autopilot-flow-draft';

export function useAutopilotCatalog(
  projectId: string,
  step?: StepDraft,
  evaluator?: AutopilotAgentConfig
) {
  const [catalog, setCatalog] = useState<AutopilotCatalogResult | null>(null);
  const [codexModels, setCodexModels] = useState<CodexModelChoice[] | null>();
  const needModels =
    evaluator?.harness === 'codex' || (step?.harness === 'codex' && runsAgent(step));
  // The dialog is keyed by project, owner and Codex account. Reuse the request
  // within that dialog even if a different step is selected while it loads.
  const pending = useRef<Promise<CodexModelChoice[] | null> | null>(null);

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

  useEffect(() => {
    if (!needModels || codexModels !== undefined) return;
    let cancelled = false;
    pending.current ??= window.benri.listAutopilotCodexModels(projectId).catch(() => null);
    void pending.current.then((items) => {
      if (!cancelled) setCodexModels(items);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, needModels, codexModels]);
  return { catalog, codexModels };
}
