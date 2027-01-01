import {
  Check,
  CircleAlert,
  CircleCheck,
  Ellipsis,
  Loader2,
  LogIn,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { type ReactNode, useId, useRef, useState } from 'react';
import {
  type ProviderCliInfo,
  type ProviderKind,
  providerLabel,
  type RelayAccountInfo,
} from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  provider: ProviderKind;
  cli?: ProviderCliInfo;
  accounts: RelayAccountInfo[];
  selected: Pick<RelayAccountInfo, 'id' | 'label'>;
  justSignedIn: boolean;
  busy: boolean;
  loading: boolean;
  onSelect: (account: RelayAccountInfo | null) => void;
  onLogin: (account?: RelayAccountInfo) => void;
  onDelete: (account: RelayAccountInfo) => void;
  children: ReactNode;
}

function MissingAccountRow({
  name,
  label,
  loading,
  serverChecked,
  hasAlternatives,
  busy,
  onRemove,
}: {
  name: string;
  label: string;
  loading: boolean;
  serverChecked: boolean;
  hasAlternatives: boolean;
  busy: boolean;
  onRemove: () => void;
}) {
  if (loading) {
    return (
      <div className="account-row account-row-unavailable">
        <span className="account-missing-body">
          <span className="account-name">{label}</span>
        </span>
        <span className="account-status">Checking…</span>
      </div>
    );
  }
  const description = !serverChecked
    ? 'Saved for this project. Server accounts are currently unavailable.'
    : hasAlternatives
      ? 'Not found on this server. Choose an account below or remove this selection.'
      : 'Not found on this server. Remove this selection or add an account.';
  return (
    <div
      className={`account-row ${serverChecked ? 'account-row-missing' : 'account-row-unavailable'}`}
      role={serverChecked ? 'status' : undefined}
    >
      {serverChecked && (
        <CircleAlert size={15} className="account-missing-icon" aria-hidden="true" />
      )}
      <span className="account-missing-body">
        <span className="account-name">{label}</span>
        <span className="account-description">{description}</span>
      </span>
      <button
        type="button"
        className="btn btn-sm account-remove-missing"
        disabled={busy}
        aria-label={`Remove missing ${name} account`}
        onClick={onRemove}
      >
        <X size={13} aria-hidden="true" />
        Remove
      </button>
    </div>
  );
}

export function ProviderCard({
  provider,
  cli,
  accounts,
  selected,
  justSignedIn,
  busy,
  loading,
  onSelect,
  onLogin,
  onDelete,
  children,
}: Props) {
  const name = providerLabel(provider);
  const cliName = provider === 'antigravity' ? 'agy' : name;
  const groupId = useId();
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [search, setSearch] = useState('');
  const searchable = accounts.length > 2;
  const query = searchable ? search.trim().toLowerCase() : '';
  const visible = accounts.filter((account) =>
    [account.label, account.email, account.plan].join(' ').toLowerCase().includes(query)
  );
  const missing = selected.id && !accounts.some((account) => account.id === selected.id);
  const canLogin = !busy && cli?.installed;
  const selectedMark = (
    <span className="account-selected">
      <Check size={11} />
      Selected
    </span>
  );

  const startLogin = (account?: RelayAccountInfo) => {
    setSearch('');
    onLogin(account);
  };

  const handleClearMissing = () => {
    onSelect(null);
    requestAnimationFrame(() => {
      if (addButtonRef.current && !addButtonRef.current.disabled) {
        addButtonRef.current.focus();
      }
    });
  };

  function emptyLabel() {
    if (loading) return 'Checking accounts…';
    if (!cli) return 'Accounts unavailable.';
    return cli.installed
      ? `No ${name} accounts on this server yet.`
      : `Install the ${cliName} CLI on the relay server, then refresh.`;
  }

  function renderAccount(account: RelayAccountInfo) {
    const active = account.id === selected.id;
    const menuId = `${groupId}-${account.id}`;
    const authLabel =
      account.authMethod === 'chatgpt'
        ? 'ChatGPT'
        : account.authMethod === 'google'
          ? 'Google'
          : account.authMethod;
    const description = account.plan || authLabel;

    return (
      <div className="account-row" key={account.id}>
        <label className="account-choice">
          <input
            type="radio"
            name={groupId}
            checked={active}
            disabled={busy}
            onChange={() => onSelect(account)}
          />
          <span>
            <span className="account-name">
              {account.label}
              {active && selectedMark}
            </span>
            {description && <span className="account-description">{description}</span>}
          </span>
        </label>
        {account.loggedIn ? (
          <span className="account-status" title={account.statusText}>
            Signed in
          </span>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            title={account.statusText}
            disabled={!canLogin}
            onClick={() => startLogin(account)}
          >
            Sign in
          </button>
        )}
        <button
          type="button"
          className="account-more"
          aria-label={`Manage ${account.label}`}
          popoverTarget={menuId}
          disabled={busy}
        >
          <Ellipsis size={16} />
        </button>
        <div id={menuId} className="account-actions" popover="auto">
          <button
            type="button"
            popoverTarget={menuId}
            popoverTargetAction="hide"
            disabled={!canLogin}
            onClick={() => startLogin(account)}
          >
            <LogIn size={14} />
            {account.loggedIn ? 'Sign in again' : 'Sign in'}
          </button>
          <button
            type="button"
            popoverTarget={menuId}
            popoverTargetAction="hide"
            disabled={busy}
            onClick={() => onDelete(account)}
          >
            <Trash2 size={14} />
            Remove from server…
          </button>
        </div>
      </div>
    );
  }

  function renderAccounts() {
    return (
      <>
        {missing && (
          <MissingAccountRow
            name={name}
            label={selected.label || selected.id}
            loading={loading}
            serverChecked={Boolean(cli)}
            hasAlternatives={accounts.length > 0}
            busy={busy}
            onRemove={handleClearMissing}
          />
        )}
        {accounts.length === 0 ? (
          !missing && !children && <p className="provider-empty">{emptyLabel()}</p>
        ) : (
          <div
            className="account-list"
            role="radiogroup"
            aria-label={`${name} account for this project`}
          >
            <label className="account-row">
              <input
                type="radio"
                name={groupId}
                checked={!selected.id}
                disabled={busy}
                onChange={() => onSelect(null)}
              />
              No account
              {!selected.id && <Check size={14} color="var(--accent-hover)" />}
            </label>
            {visible.map(renderAccount)}
            {query && visible.length === 0 && (
              <p className="provider-empty">No matching accounts.</p>
            )}
          </div>
        )}
      </>
    );
  }

  return (
    <section className="provider-card" aria-label={`${name} accounts`}>
      <div className="provider-heading">
        <h2>
          <ProviderIcon provider={provider} />
          {name}
        </h2>
        {cli && (
          <span
            className="provider-cli"
            title={[cli.version, cli.binary].filter(Boolean).join('\n')}
          >
            {cli.installed ? (
              <>
                <CircleCheck size={12} color="var(--green)" />
                CLI installed
              </>
            ) : (
              <>
                <CircleAlert size={12} color="var(--amber)" />
                CLI not installed
              </>
            )}
          </span>
        )}
        <button
          ref={addButtonRef}
          type="button"
          className="btn btn-sm"
          aria-label={`Add ${name} account`}
          disabled={!canLogin}
          onClick={() => startLogin()}
        >
          <Plus size={12} />
          {children && <Loader2 size={12} className="spin" />}
          Add account
        </button>
      </div>

      {children}
      {justSignedIn && (
        <div className="account-success" role="status">
          <CircleCheck size={14} />
          Signed in to {selected.label}. Save changes to use this account.
        </div>
      )}

      {searchable && (
        <div className="account-search">
          <Search size={13} />
          <input
            type="search"
            aria-label={`Search ${name} accounts`}
            placeholder="Search accounts…"
            value={search}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
            onChange={(e) => setSearch(e.target.value)}
          />
          <span>{visible.length}</span>
        </div>
      )}

      {renderAccounts()}
    </section>
  );
}
