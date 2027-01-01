import { createContext, useCallback, useState } from 'react';
import {
  isReasoningEffort,
  providerEfforts,
  type ReasoningEffort,
} from '../shared/autopilot-model';
import { PROVIDER_KINDS, type ProjectConfig, type ProviderKind } from '../shared/types';
import { useProviderModels } from './use-provider-models';
import { agentEffortKey } from './workspace-preferences';

export type EffortDefaults = Partial<Record<ProviderKind, ReasoningEffort>>;

export const AgentEfforts = createContext<EffortDefaults>({});

function load(key: string | null, revision?: string) {
  const defaults: EffortDefaults = {};
  let error: string | null = null;
  if (key) {
    try {
      for (const provider of PROVIDER_KINDS) {
        const value = window.localStorage.getItem(`${key}:${provider}`);
        if (isReasoningEffort(provider, value)) defaults[provider] = value;
      }
    } catch {
      error = 'Could not read default effort on this device.';
    }
  }
  return { key, revision, defaults, error };
}

interface Lookup {
  projectId: string;
  scope: string;
  refresh: number;
  saved: EffortDefaults;
}

function useDefaultLevels(query: Lookup, provider: ProviderKind) {
  const enabled = query.projectId && (query.refresh || query.saved[provider]);
  const models = useProviderModels(query.projectId, enabled ? provider : undefined, query);
  return providerEfforts(models);
}

export function useAgentEfforts(
  project: ProjectConfig | null,
  owner: string | null,
  connected: boolean
) {
  const key = project && (!project.sharedRelay || owner) ? agentEffortKey(project, owner) : null;
  const [saved, setSaved] = useState(() => load(key, project?.updatedAt));
  const [request, setRequest] = useState({ scope: '', refresh: 0 });
  // A project edit can change its host and clear the stored preferences.
  if (saved.key !== key || saved.revision !== project?.updatedAt) {
    setSaved(load(key, project?.updatedAt));
  }

  // Check saved defaults on connection. Opening AI usage also requests the other providers.
  const scope = JSON.stringify([key, project?.updatedAt, connected]);
  const query = {
    projectId: connected && key && project ? project.id : '',
    scope,
    refresh: request.scope === scope ? request.refresh : 0,
    saved: saved.defaults,
  };
  const levels = {
    claude: useDefaultLevels(query, 'claude'),
    codex: useDefaultLevels(query, 'codex'),
    antigravity: useDefaultLevels(query, 'antigravity'),
  };
  const defaults: EffortDefaults = {};
  for (const provider of PROVIDER_KINDS) {
    const level = saved.defaults[provider];
    if (level && levels[provider]?.includes(level)) defaults[provider] = level;
  }

  function change(provider: ProviderKind, level: string) {
    if (!key || (level && !levels[provider]?.some((item) => item === level))) return;
    const storageKey = `${key}:${provider}`;
    try {
      if (level) window.localStorage.setItem(storageKey, level);
      else window.localStorage.removeItem(storageKey);
      setSaved(load(key, project?.updatedAt));
    } catch {
      setSaved({ ...saved, error: 'Could not save default effort on this device.' });
    }
  }

  const refresh = useCallback(() => {
    setRequest((current) => ({ scope, refresh: current.refresh + 1 }));
  }, [scope]);

  return {
    defaults,
    saved: saved.defaults,
    levels,
    refresh,
    error: saved.error,
    change,
    available: !!key && connected,
  };
}
