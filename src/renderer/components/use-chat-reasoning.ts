import { useContext, useState } from 'react';
import { providerEfforts, type ReasoningEffort } from '../../shared/autopilot-model';
import type { AgentChatStats, ProviderKind } from '../../shared/types';
import { AgentEfforts } from '../use-agent-efforts';
import { useProviderModels } from '../use-provider-models';

interface Options {
  projectId: string;
  sessionId: string | null;
  connected: boolean;
  accountId?: string;
  active: boolean;
  customizable: boolean;
  provider?: ProviderKind;
  chat?: AgentChatStats | null;
  autopilot: boolean;
  draft?: ReasoningEffort | null;
}

export function useChatReasoning({
  projectId,
  sessionId,
  connected,
  accountId,
  active,
  customizable,
  provider: kind,
  chat,
  autopilot,
  draft,
}: Options) {
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const defaults = useContext(AgentEfforts);
  const provider = active && customizable ? kind : undefined;
  const inherited = provider && !autopilot ? defaults[provider] : undefined;
  const previous = chat?.effortFromDefault ? null : chat?.reasoningEffort;
  const selected = draft === undefined ? previous : draft;
  // A resumed chat may use a different model or account from the project's default.
  const lookup = connected && (open || selected || inherited) ? provider : undefined;
  const models = useProviderModels(projectId, lookup, {
    sessionId: sessionId ?? undefined,
    model: chat?.model,
    scope: accountId,
    refresh: retry,
  });
  const levels = providerEfforts(models, chat?.model);
  const effort = selected && levels?.includes(selected) ? selected : null;
  const defaultEffort = inherited && levels?.includes(inherited) ? inherited : undefined;
  const options = effortOptions(effort, defaultEffort);
  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next && models === null) setRetry((count) => count + 1);
  }
  return { provider, levels, effort, defaultEffort, options, onOpenChange };
}

function effortOptions(effort: ReasoningEffort | null, defaultEffort?: ReasoningEffort) {
  if (effort) return { reasoningEffort: effort };
  if (defaultEffort) return { reasoningEffort: defaultEffort, effortFromDefault: true };
  return {};
}
