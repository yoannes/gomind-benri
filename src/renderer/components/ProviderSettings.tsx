import { ArrowLeft, Brain, Server, User } from 'lucide-react';
import { PROVIDER_KINDS } from '../../shared/types';
import { AccountLoginForm } from './AccountLoginForm';
import { ProviderCard } from './ProviderCard';
import type { SettingsProps } from './use-project-settings';
export function ProviderSettings({ settings }: SettingsProps) {
  const {
    section,
    initial,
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
    setSignedInId,
    setLogin,
    handleDeleteRelayAccount,
    login,
    loadRelayAccounts,
    handleSignedIn,
  } = settings;
  return (
    <section
      data-section="providers"
      hidden={section !== 'providers'}
      className="provider-settings"
    >
      {!initial ? (
        <div className="settings-card">
          <p>
            Add the project first, then return to Settings to connect Claude, Codex, or Antigravity
            on its relay server.
          </p>
          <button type="button" className="btn" onClick={() => setSection('connection')}>
            <ArrowLeft size={14} /> Project &amp; server
          </button>
        </div>
      ) : !initial.sharedRelay && (!gomindStatus?.connected || relayAccountsRequiresAuth) ? (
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
      ) : (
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
      )}
    </section>
  );
}
