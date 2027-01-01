import { ArrowLeft, Brain, CircleAlert, Server, User, X } from 'lucide-react';
import { PROVIDER_KINDS, type ProviderKind } from '../../shared/types';
import { AccountLoginForm } from './AccountLoginForm';
import { ProviderCard } from './ProviderCard';
import type { SettingsProps } from './use-project-settings';

function MissingAccountsBanner({
  count,
  busy,
  onClearAll,
}: {
  count: number;
  busy: boolean;
  onClearAll: () => void;
}) {
  if (count === 0) return null;
  const label =
    count === 1
      ? '1 saved account was not found on this server. Remove it or add an account below, then click Save changes.'
      : `${count} saved accounts were not found on this server. Remove them or add accounts below, then click Save changes.`;
  return (
    <div className="provider-missing-alert" role="status">
      <CircleAlert size={15} className="provider-missing-alert-icon" aria-hidden="true" />
      <span className="provider-missing-text">{label}</span>
      {count > 1 && (
        <button
          type="button"
          className="btn btn-sm account-remove-missing"
          disabled={busy}
          onClick={onClearAll}
        >
          <X size={13} aria-hidden="true" />
          Remove all
        </button>
      )}
    </div>
  );
}

function findMissingProviders(settings: SettingsProps['settings']): ProviderKind[] {
  const { relayAccountsLoading, relayProviders, assigned, relayAccounts } = settings;
  if (relayAccountsLoading || !relayProviders) return [];
  return PROVIDER_KINDS.filter(
    (provider) =>
      Boolean(assigned[provider].id) &&
      !relayAccounts.some(
        (account) => account.provider === provider && account.id === assigned[provider].id
      )
  );
}

function ProviderBody({ settings }: SettingsProps) {
  const {
    initial,
    accountScopeChanged,
    setSection,
    gomindStatus,
    relayAccountsRequiresAuth,
    relayAccountsError,
    relayProviders,
    relayAccounts,
    assigned,
    signedInId,
    accountsBusy,
    relayAccountsLoading,
    assignAccount,
    clearAccounts,
    setSignedInId,
    setLogin,
    handleDeleteRelayAccount,
    login,
    loadRelayAccounts,
    handleSignedIn,
  } = settings;

  if (!initial) {
    return (
      <div className="settings-card">
        <p>
          Add the project first, then return to Settings to connect Claude, Codex, or Antigravity on
          its relay server.
        </p>
        <button type="button" className="btn" onClick={() => setSection('project')}>
          <ArrowLeft size={14} /> Back to Project
        </button>
      </div>
    );
  }

  if (accountScopeChanged) {
    return (
      <div className="settings-card">
        <p>
          Save your server or team access changes first to manage Claude, Codex, and Antigravity
          accounts on the new relay. Previous account selections will be cleared on save.
        </p>
      </div>
    );
  }

  if (!initial.sharedRelay && (!gomindStatus?.connected || relayAccountsRequiresAuth)) {
    return (
      <div className="settings-card">
        <p>
          Sign in with your Gomind account first so Benri can isolate your private Claude, Codex,
          and Antigravity sessions on{' '}
          <strong>
            {initial.sshUser && `${initial.sshUser}@`}
            {initial.serverAddress}
          </strong>
          .
        </p>
        <button type="button" className="btn btn-primary" onClick={() => setSection('gomind')}>
          <Brain size={15} /> Open Gomind settings
        </button>
      </div>
    );
  }

  const missingProviders = findMissingProviders(settings);

  return (
    <>
      <div className="provider-scope">
        <Server size={13} />
        Relay server
        <strong>
          {initial.sshUser && `${initial.sshUser}@`}
          {initial.serverAddress}
        </strong>
        {!initial.sharedRelay && gomindStatus?.user && (
          <>
            <span aria-hidden="true">·</span>
            <User size={13} />
            <strong>{gomindStatus.user.name || gomindStatus.user.email}</strong>
          </>
        )}
      </div>
      <p>
        {initial.sharedRelay
          ? 'Accounts follow your SSH login. All members can read credentials saved under the account running the shared relay.'
          : 'Your Claude, Codex, and Antigravity accounts on this server are private to your Gomind user and separate from regular CLI logins.'}
      </p>
      <MissingAccountsBanner
        count={missingProviders.length}
        busy={accountsBusy}
        onClearAll={() => clearAccounts(missingProviders)}
      />
      {relayAccountsError && (
        <div className="test-result fail" role="alert">
          {relayAccountsError}
        </div>
      )}
      {PROVIDER_KINDS.map((provider) => (
        <ProviderCard
          key={provider}
          provider={provider}
          cli={relayProviders?.[provider]}
          accounts={relayAccounts.filter((account) => account.provider === provider)}
          selected={assigned[provider]}
          justSignedIn={signedInId === assigned[provider].id}
          busy={accountsBusy}
          loading={relayAccountsLoading}
          onSelect={(account) => assignAccount(provider, account)}
          onLogin={(account) => {
            setSignedInId(null);
            setLogin({ provider, existingAccount: account });
          }}
          onDelete={handleDeleteRelayAccount}
        >
          {login?.provider === provider && (
            <AccountLoginForm
              projectId={initial.id}
              provider={provider}
              existingAccount={login.existingAccount}
              onClose={(refresh) => {
                setLogin(null);
                if (refresh) void loadRelayAccounts({ force: true, background: true });
              }}
              onSuccess={handleSignedIn}
            />
          )}
        </ProviderCard>
      ))}
    </>
  );
}

export function ProviderSettings({ settings }: SettingsProps) {
  return (
    <section
      data-section="providers"
      hidden={settings.section !== 'providers'}
      className="provider-settings"
    >
      <ProviderBody settings={settings} />
    </section>
  );
}
