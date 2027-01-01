import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  GomindAuthStatus,
  ProjectConfig,
  ProviderCliInfo,
  ProviderKind,
  RelayAccountInfo,
} from '../../shared/types';
export function useProviderAccounts(
  initial: ProjectConfig | null,
  gomindStatus: GomindAuthStatus | null
) {
  // Relay-side Benri-exclusive provider accounts.
  const [assigned, setAssigned] = useState({
    claude: { id: initial?.claudeAccountId ?? '', label: initial?.claudeAccountLabel ?? '' },
    codex: { id: initial?.codexAccountId ?? '', label: initial?.codexAccountLabel ?? '' },
    antigravity: {
      id: initial?.antigravityAccountId ?? '',
      label: initial?.antigravityAccountLabel ?? '',
    },
  });
  const savedProviderAccount = Boolean(
    initial?.claudeAccountId || initial?.codexAccountId || initial?.antigravityAccountId
  );
  const [signedInId, setSignedInId] = useState<string | null>(null);
  const assignAccount = (provider: ProviderKind, account: RelayAccountInfo | null) => {
    setSignedInId(null);
    setAssigned((prev) => ({
      ...prev,
      [provider]: { id: account?.id ?? '', label: account?.label ?? '' },
    }));
  };
  const clearAccounts = (providers: ProviderKind[]) => {
    setSignedInId(null);
    setAssigned((prev) => {
      const next = { ...prev };
      for (const provider of providers) {
        next[provider] = { id: '', label: '' };
      }
      return next;
    });
  };
  const [relayProviders, setRelayProviders] = useState<Record<
    ProviderKind,
    ProviderCliInfo
  > | null>(null);
  const [relayAccounts, setRelayAccounts] = useState<RelayAccountInfo[]>([]);
  const [relayAccountsLoading, setRelayAccountsLoading] = useState(!!initial);
  const [relayAccountsRefreshing, setRelayAccountsRefreshing] = useState(false);
  const [relayAccountsError, setRelayAccountsError] = useState<string | null>(null);
  const [relayAccountsRequiresAuth, setRelayAccountsRequiresAuth] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const accountsReqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [login, setLogin] = useState<{
    provider: ProviderKind;
    existingAccount?: RelayAccountInfo;
  } | null>(null);

  const applyAccounts = useCallback(
    (res: Awaited<ReturnType<typeof window.benri.listRelayAccounts>>) => {
      if (!res.ok) {
        setRelayAccountsRequiresAuth(Boolean(res.requiresAuth));
        setRelayAccounts([]);
        setRelayAccountsError(
          res.requiresAuth ? null : (res.error ?? 'Could not load relay accounts')
        );
        return;
      }
      setRelayAccountsRequiresAuth(false);
      setRelayProviders(res.providers);
      setRelayAccounts(res.accounts);
      setRelayAccountsLoading(false);
      setRelayAccountsRefreshing(false);
    },
    []
  );
  const loadRelayAccounts = useCallback(
    async function loadRelayAccounts(options?: { force?: boolean; background?: boolean }) {
      if (!initial?.id) return;
      const force = Boolean(options?.force);
      const background = Boolean(options?.background);
      const seq = ++accountsReqSeqRef.current;

      const current = () => mountedRef.current && accountsReqSeqRef.current === seq;
      if (background) setRelayAccountsRefreshing(true);
      else setRelayAccountsLoading(true);
      setRelayAccountsError(null);

      try {
        const res = await window.benri.listRelayAccounts(initial.id, force);
        if (!current()) return;
        applyAccounts(res);
        if (res.ok && !force && res.cached) {
          void loadRelayAccounts({ force: true, background: true });
        }
      } catch (err) {
        if (!current()) return;
        setRelayAccountsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (current()) {
          setRelayAccountsLoading(false);
          setRelayAccountsRefreshing(false);
        }
      }
    },
    [applyAccounts, initial?.id]
  );

  const handleSignedIn = (account: RelayAccountInfo) => {
    assignAccount(account.provider, account);
    setSignedInId(account.id);
    setRelayAccounts((prev) =>
      prev.some((a) => a.id === account.id)
        ? prev.map((a) => (a.id === account.id ? account : a))
        : [...prev, account]
    );
    setLogin(null);
    void loadRelayAccounts({ force: true, background: true });
  };

  const handleDeleteRelayAccount = async (acc: RelayAccountInfo) => {
    if (!initial?.id) return;
    if (
      !window.confirm(
        `Delete Benri account "${acc.label}" (${acc.provider}) from the relay server? This removes its credentials directory.`
      )
    ) {
      return;
    }
    setDeletingAccount(true);
    try {
      const res = await window.benri.deleteRelayAccount(initial.id, acc.id);
      if (!res.ok) {
        setRelayAccountsError(res.error ?? 'Could not remove this account from the server.');
        return;
      }
      if (assigned[acc.provider].id === acc.id) assignAccount(acc.provider, null);
      setRelayAccounts((prev) => prev.filter((a) => a.id !== acc.id));
      await loadRelayAccounts({ force: true, background: true });
    } catch (err) {
      setRelayAccountsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingAccount(false);
    }
  };

  const gomindOwnerId = gomindStatus?.user?.id ?? null;
  useEffect(() => {
    if (!initial?.id || initial.sharedRelay) return;
    if (gomindOwnerId) {
      setRelayAccountsRequiresAuth(false);
      void loadRelayAccounts({ force: true });
    } else if (gomindStatus?.connected === false) {
      setRelayAccounts([]);
      setRelayAccountsRequiresAuth(true);
    }
  }, [
    initial?.id,
    initial?.sharedRelay,
    gomindOwnerId,
    gomindStatus?.connected,
    loadRelayAccounts,
  ]);

  return {
    login,
    deletingAccount,
    loadRelayAccounts,
    relayProviders,
    relayAccountsRefreshing,
    relayAccountsLoading,
    relayAccountsRequiresAuth,
    relayAccountsError,
    relayAccounts,
    assigned,
    signedInId,
    assignAccount,
    clearAccounts,
    setSignedInId,
    setLogin,
    handleDeleteRelayAccount,
    handleSignedIn,
    savedProviderAccount,
    mountedRef,
  };
}
