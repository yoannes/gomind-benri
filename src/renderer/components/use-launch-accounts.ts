import { useEffect, useState } from 'react';
import type { ProjectConfig, ProviderKind, RelayAccountInfo } from '../../shared/types';

export interface LaunchAccountOption {
  id: string;
  label: string;
}

export interface LaunchAccountsState {
  loaded: boolean;
  accounts: RelayAccountInfo[];
}

export function providerAccountOptions(
  project: ProjectConfig,
  provider: ProviderKind | undefined,
  state: LaunchAccountsState
): LaunchAccountOption[] {
  if (!provider) return [];
  const defaultId = project[`${provider}AccountId`]?.trim() || '';
  const defaultLabel = project[`${provider}AccountLabel`]?.trim() || '';

  if (!state.loaded) {
    return defaultId ? [{ id: defaultId, label: defaultLabel || 'Benri account' }] : [];
  }

  const loggedIn = state.accounts
    .filter((account) => account.provider === provider && account.loggedIn)
    .map((account) => ({
      id: account.id,
      label: account.label || account.email || 'Benri account',
    }));

  loggedIn.sort((a, b) => {
    if (a.id === defaultId && b.id !== defaultId) return -1;
    if (b.id === defaultId && a.id !== defaultId) return 1;
    return 0;
  });

  return loggedIn;
}

export function defaultProviderAccountId(
  project: ProjectConfig,
  provider: ProviderKind | undefined,
  options: readonly LaunchAccountOption[]
): string {
  if (!provider) return '';
  const defaultId = project[`${provider}AccountId`]?.trim() || '';
  if (defaultId && options.some((option) => option.id === defaultId)) return defaultId;
  return options[0]?.id ?? '';
}

export function isLaunchAccountValid(
  accountId: string,
  options: readonly LaunchAccountOption[]
): boolean {
  return !accountId || options.some((option) => option.id === accountId);
}

export function useLaunchAccounts(
  projectId: string,
  relayConnected: boolean,
  enabled = true
): LaunchAccountsState {
  const [state, setState] = useState<LaunchAccountsState>({ loaded: false, accounts: [] });

  useEffect(() => {
    if (!enabled || !relayConnected) {
      setState({ loaded: false, accounts: [] });
      return;
    }
    let cancelled = false;

    const refresh = (force: boolean) => {
      void window.benri
        .listRelayAccounts(projectId, force)
        .then((res) => {
          if (cancelled || !res.ok) return;
          setState({ loaded: true, accounts: res.accounts });
          if (!force && res.cached) refresh(true);
        })
        .catch(() => {});
    };

    refresh(false);
    return () => {
      cancelled = true;
    };
  }, [projectId, relayConnected, enabled]);

  return state;
}
