import { ChevronUp, Gauge, LogIn, RefreshCw, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { type ProjectConfig, type ProviderKind, providerLabel } from '../../shared/types';
import type { AccountUsage, UsageSnapshot, UsageWindow } from '../../shared/usage';
import { needsAccountSignIn } from '../account-auth';
import type { useAgentEfforts } from '../use-agent-efforts';
import type { AccountLoginTarget } from './AccountLoginForm';
import { AccountLoginModal } from './AccountLoginModal';
import { DefaultEffortFields } from './DefaultEffortFields';
import { ProviderIcon } from './ProviderIcon';
import './usage-footer.css';

function useUsage(
  project: ProjectConfig,
  ownerUserId: string | null,
  includeUnselected: boolean,
  enabled: boolean,
  autoRefresh: boolean
) {
  const projectId = project.id;
  const key = JSON.stringify([project.id, project.updatedAt, ownerUserId]);
  const [reading, setReading] = useState<(UsageSnapshot & { key: string; busy: boolean }) | null>(
    null
  );
  const reload = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let pending = false;

    const load = async () => {
      if (pending) return;
      pending = true;
      setReading((previous) => ({
        key,
        accounts: previous?.key === key ? previous.accounts : [],
        error: null,
        busy: true,
      }));

      let snapshot: UsageSnapshot;
      try {
        snapshot = await window.benri.getProjectUsage(projectId, includeUnselected);
      } catch {
        snapshot = { accounts: [], error: 'Could not reload usage.' };
      }

      if (active) {
        setReading((previous) => ({
          ...snapshot,
          accounts:
            snapshot.error && !snapshot.accounts?.length && previous?.key === key
              ? previous.accounts
              : (snapshot.accounts ?? []),
          key,
          busy: false,
        }));
      }
      pending = false;
    };

    reload.current = () => void load();
    reload.current();
    const unsubscribe = window.benri.onAccountLoginEvent((event) => {
      if (event.projectId === projectId && event.event === 'completed') {
        void load();
      }
    });
    const timer = autoRefresh ? window.setInterval(reload.current, 120_000) : null;
    return () => {
      active = false;
      unsubscribe();
      if (timer !== null) window.clearInterval(timer);
      reload.current = () => {};
    };
  }, [projectId, key, includeUnselected, enabled, autoRefresh]);

  const current = reading?.key === key ? reading : null;
  return { current, reload: () => reload.current() };
}

function periodLabel(minutes: number | null) {
  if (!minutes || minutes < 1) return '';
  if (minutes === 10_080) return 'wk';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function windowLabel(window: UsageWindow) {
  const group = window.label
    ?.replace(/^(Gemini) Models$/i, '$1')
    .replace(/^Claude and GPT models$/i, 'Claude/GPT');
  return [group, periodLabel(window.windowMinutes)].filter(Boolean).join(' · ') || 'Usage';
}

function planLabel(plan: string) {
  if (plan === 'prolite') return 'Pro Lite';
  return plan.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function durationLabel(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

function resetLabel(window: UsageWindow, now: number) {
  if (window.resetsAt && window.resetsAt <= now) return 'Reset due';
  if (window.resetsAt) return `Resets in ${durationLabel(window.resetsAt - now)}`;
  if (window.resetDescription) return `Resets ${window.resetDescription}`;
  return null;
}

function UsageMeter({
  window,
  label,
  decorative = false,
}: {
  window: UsageWindow;
  label: string;
  decorative?: boolean;
}) {
  return (
    <meter
      className={`usage-meter${window.usedPercent >= 100 ? ' usage-meter-full' : ''}`}
      min={0}
      max={100}
      high={85}
      optimum={0}
      value={Math.min(100, window.usedPercent)}
      aria-label={label}
      aria-valuetext={`${Math.round(window.usedPercent)}% used`}
      aria-hidden={decorative || undefined}
    />
  );
}

function AccountDetails({
  usage,
  now,
  busy,
  canSignIn,
  onSignIn,
}: {
  usage: AccountUsage;
  now: number;
  busy: boolean;
  canSignIn: boolean;
  onSignIn: (usage: AccountUsage) => void;
}) {
  const name = providerLabel(usage.provider);
  const signedOut = usage.loggedIn === false || needsAccountSignIn(usage.error);
  return (
    <section className="usage-provider">
      <div className="usage-provider-heading">
        <ProviderIcon provider={usage.provider} />
        <h3>{name}</h3>
        {usage.plan && <span className="usage-plan">{planLabel(usage.plan)}</span>}
        <span className="usage-account" title={usage.accountLabel}>
          {usage.accountLabel}
        </span>
        {usage.selected && <span className="account-selected">Selected</span>}
        {signedOut && canSignIn ? (
          <button
            type="button"
            className="btn btn-sm usage-signin-button"
            onClick={() => onSignIn(usage)}
            aria-label={`Sign in to ${name} (${usage.accountLabel})`}
          >
            <LogIn size={12} />
            Sign in
          </button>
        ) : usage.updatedAt ? (
          <span className="usage-updated" title={new Date(usage.updatedAt).toLocaleString()}>
            {now - usage.updatedAt < 60_000
              ? 'Updated just now'
              : `Updated ${durationLabel(now - usage.updatedAt)} ago`}
          </span>
        ) : null}
      </div>
      {usage.error && <p className="usage-provider-error">{usage.error}</p>}
      {!usage.error && !usage.windows.length && (
        <p className="usage-provider-error">{busy ? 'Reading usage…' : 'No limits reported'}</p>
      )}
      {usage.windows.length > 0 && (
        <ul className="usage-windows">
          {usage.windows.map((window) => {
            const label = windowLabel(window);
            const reset = resetLabel(window, now);
            return (
              <li
                key={`${label}:${window.windowMinutes}:${window.resetsAt}`}
                className="usage-window"
              >
                <div className="usage-window-label">
                  <span title={label}>{label}</span>
                  <strong>{Math.round(window.usedPercent)}% used</strong>
                </div>
                <UsageMeter window={window} label={`${name} ${label}`} />
                {reset && (
                  <span
                    className="usage-reset"
                    title={window.resetsAt ? new Date(window.resetsAt).toLocaleString() : undefined}
                  >
                    {reset}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface Props {
  project: ProjectConfig;
  relayConnected: boolean;
  ownerUserId: string | null;
  efforts: ReturnType<typeof useAgentEfforts>;
  visible: boolean;
  autoRefresh: boolean;
  nowMs: number;
  onManageAccounts: () => void;
}

function usagePlaceholder(busy: boolean, error?: string | null) {
  if (busy) return 'Reading usage…';
  return error ? 'Usage unavailable' : 'No accounts saved in AI providers';
}

export function UsageFooter({
  project,
  relayConnected,
  ownerUserId,
  efforts,
  visible,
  autoRefresh,
  nowMs,
  onManageAccounts,
}: Props) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const refreshEfforts = efforts.refresh;
  useEffect(() => {
    if (open && visible && relayConnected) refreshEfforts();
  }, [open, visible, relayConnected, refreshEfforts]);
  const [loginTarget, setLoginTarget] = useState<{
    projectId: string;
    provider: ProviderKind;
    existingAccount: AccountLoginTarget;
  } | null>(null);
  const activeLogin = loginTarget?.projectId === project.id ? loginTarget : null;
  const unavailable = !relayConnected
    ? 'Waiting for the project relay…'
    : !ownerUserId
      ? 'Connect Gomind to read your AI provider accounts.'
      : null;
  const { current, reload } = useUsage(
    project,
    ownerUserId,
    open,
    visible && !unavailable,
    autoRefresh
  );
  const accounts = current?.accounts ?? [];
  const selectedAccounts = accounts.filter((account) => account.selected);
  const busy = !unavailable && (current?.busy ?? true);
  const emptyRoster = unavailable || usagePlaceholder(busy, current?.error);
  const emptySummary =
    accounts.length && !selectedAccounts.length
      ? 'No accounts selected for this project'
      : emptyRoster;

  useEffect(() => {
    if (!visible) {
      panel.current?.hidePopover();
      setLoginTarget(null);
    }
  }, [visible]);

  const startSignIn = (usage: AccountUsage) => {
    panel.current?.hidePopover();
    setLoginTarget({
      projectId: project.id,
      provider: usage.provider,
      existingAccount: {
        id: usage.accountId,
        label: usage.accountLabel,
        authMode: usage.authMode,
      },
    });
  };

  const finishSignIn = (reopen: boolean) => {
    setLoginTarget(null);
    if (reopen && visible) {
      panel.current?.showPopover();
    }
  };

  function renderUsagePanel() {
    return (
      <div
        ref={panel}
        id={id}
        popover="auto"
        className="usage-popover"
        role="dialog"
        aria-labelledby={`${id}-heading`}
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        <header className="usage-popover-header">
          <h2 id={`${id}-heading`}>AI usage limits</h2>
          <button type="button" className="btn btn-sm" onClick={onManageAccounts}>
            Manage AI providers
          </button>
          <button
            type="button"
            className="usage-icon-button"
            onClick={() => {
              reload();
              efforts.refresh();
            }}
            disabled={busy || Boolean(unavailable)}
            aria-label="Refresh usage"
            title="Refresh usage"
          >
            <RefreshCw size={14} className={busy ? 'spin' : undefined} />
          </button>
          <button
            type="button"
            className="usage-icon-button"
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-label="Close usage limits"
          >
            <X size={16} />
          </button>
        </header>
        <DefaultEffortFields efforts={efforts} />
        {current?.error && (
          <p className="usage-message usage-error" role="status">
            {current.error}
          </p>
        )}
        {!current?.error && !accounts.length && (
          <p className="usage-message" role="status">
            {emptyRoster}
          </p>
        )}
        {accounts.map((usage) => (
          <AccountDetails
            key={usage.accountId}
            usage={usage}
            now={nowMs}
            busy={busy}
            canSignIn={!unavailable}
            onSignIn={startSignIn}
          />
        ))}
      </div>
    );
  }

  return (
    <section className="usage-footer" aria-label="AI usage limits">
      <button
        type="button"
        className="usage-footer-toggle"
        popoverTarget={id}
        aria-haspopup="dialog"
        title="View usage for Benri AI providers"
      >
        <span className="usage-footer-title">
          <Gauge size={15} aria-hidden="true" />
          AI usage
        </span>
        <span className="usage-footer-source">AI providers</span>
        <span className="usage-footer-readings">
          {selectedAccounts.length ? (
            selectedAccounts.map((usage) => {
              const name = providerLabel(usage.provider);
              const windows = usage.windows;
              if (!windows.length) {
                const signedOut = usage.loggedIn === false || needsAccountSignIn(usage.error);
                return (
                  <span
                    className="usage-footer-provider"
                    key={usage.accountId}
                    title={usage.error ?? 'Reading usage…'}
                  >
                    <ProviderIcon provider={usage.provider} />
                    <span className="usage-footer-name">{name}</span>
                    {signedOut ? (
                      <span className="usage-footer-signin">Sign in</span>
                    ) : (
                      <span role="img" aria-label="Usage unavailable">
                        —
                      </span>
                    )}
                  </span>
                );
              }
              const highest = windows.reduce((max, window) =>
                window.usedPercent > max.usedPercent ? window : max
              );
              const percent = Math.round(highest.usedPercent);
              const title = [
                `${name} · ${windowLabel(highest)}`,
                `${percent}% used`,
                resetLabel(highest, nowMs),
              ]
                .filter(Boolean)
                .join('\n');
              return (
                <span className="usage-footer-provider" key={usage.accountId} title={title}>
                  <ProviderIcon provider={usage.provider} />
                  <span className="usage-footer-name">{name}</span>
                  <UsageMeter
                    window={highest}
                    label={`${name} ${windowLabel(highest)}`}
                    decorative
                  />
                  <strong className={highest.usedPercent >= 100 ? 'usage-at-limit' : undefined}>
                    {percent}%
                  </strong>
                  <span className="usage-footer-period">{periodLabel(highest.windowMinutes)}</span>
                </span>
              );
            })
          ) : (
            <span className="usage-footer-empty">{emptySummary}</span>
          )}
        </span>
        <ChevronUp size={13} className="usage-footer-chevron" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="usage-icon-button"
        onClick={reload}
        disabled={busy || Boolean(unavailable)}
        aria-label="Refresh usage"
        title="Refresh usage"
      >
        <RefreshCw size={14} className={busy ? 'spin' : undefined} />
      </button>

      {renderUsagePanel()}
      {activeLogin && (
        <AccountLoginModal
          projectId={activeLogin.projectId}
          provider={activeLogin.provider}
          existingAccount={activeLogin.existingAccount}
          onClose={(refresh) => {
            finishSignIn(true);
            if (refresh) reload();
          }}
          onSuccess={() => {
            finishSignIn(true);
            reload();
          }}
        />
      )}
    </section>
  );
}
