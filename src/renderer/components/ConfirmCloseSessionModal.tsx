import { AlertTriangle, Bot, Loader2, Terminal as TerminalIcon, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { OrcaAgentInfo, OrcaTerminalInfo } from '../../shared/types';
import { sessionTitle } from '../workspace-sessions';
import { AgentStateBadge, TerminalStatusBadge } from './StatusBadge';

export type CloseSessionTarget =
  | { kind: 'terminal'; terminal: OrcaTerminalInfo }
  | { kind: 'agent'; agent: OrcaAgentInfo };

interface Props {
  target: CloseSessionTarget;
  workspaceName: string;
  /** Shown on open, for a close that already failed without a dialog. */
  initialError?: string | null;
  onCancel: () => void;
  onConfirm: () => Promise<{ ok: boolean; error?: string }>;
  /** Offered when the dialog came from a tab: hides it and leaves the session running. */
  onCloseTab?: () => void;
}

function copy(target: CloseSessionTarget) {
  if (target.kind === 'agent') {
    const title = sessionTitle(target.agent);
    const working = target.agent.state === 'working';
    return {
      icon: <Bot size={14} />,
      title,
      badge: <AgentStateBadge state={target.agent.state} />,
      heading: 'Stop and close chat?',
      body: (
        <>
          This will stop <strong>{title}</strong> and move it to <strong>History</strong>, where the
          conversation stays viewable.
        </>
      ),
      warning: working ? 'The agent is working. Its current turn will be stopped.' : null,
      action: 'Stop and close',
      busy: 'Closing…',
      fallbackError: 'Could not close this chat.',
    };
  }
  const { terminal } = target;
  const isBenri = terminal.source === 'benri' || terminal.handle.startsWith('benri-term-');
  const isRunning = terminal.status === 'running';
  return {
    icon: <TerminalIcon size={14} />,
    title: terminal.title,
    badge: <TerminalStatusBadge status={terminal.status} />,
    heading: isBenri ? 'Remove terminal?' : 'Close Orca terminal?',
    body: isBenri ? (
      isRunning ? (
        <>
          This will stop the running process in <strong>{terminal.title}</strong> and remove it from
          the workspace card. Its recorded log will stay viewable in <strong>History</strong>.
        </>
      ) : (
        <>
          This will remove <strong>{terminal.title}</strong> from the workspace card. Its recorded
          log will stay viewable in <strong>History</strong>.
        </>
      )
    ) : (
      <>
        This will close <strong>{terminal.title}</strong> in Orca and stop any running process
        inside it.
      </>
    ),
    warning: isRunning
      ? 'This terminal is currently running. Any foreground process will be terminated.'
      : null,
    action: isBenri ? 'Remove terminal' : 'Close terminal',
    busy: isBenri ? 'Removing…' : 'Closing…',
    fallbackError: 'Could not remove this terminal.',
  };
}

export function ConfirmCloseSessionModal({
  target,
  workspaceName,
  initialError = null,
  onCancel,
  onConfirm,
  onCloseTab,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const text = copy(target);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.showModal();
    cancelBtn.current?.focus();
    return () => {
      if (el.open) el.close();
      if (opener?.isConnected) {
        opener.focus();
        return;
      }
      // The tab that opened the dialog is gone: continue from the selected tab.
      document
        .querySelector<HTMLElement>('.terminal-tab-strip [role="tab"][aria-selected="true"]')
        ?.focus();
    };
  }, []);

  const handleConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onConfirm();
      if (!res.ok) {
        setError(res.error ?? text.fallbackError);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : text.fallbackError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="skill-picker"
      style={{ width: 'min(440px, 100% - 48px)' }}
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onCancel();
      }}
      onMouseDown={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <form onSubmit={(event) => void handleConfirm(event)}>
        <header className="skill-picker-head">
          <div>
            <h2 id={titleId}>{text.heading}</h2>
            <p>{workspaceName}</p>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Cancel"
            disabled={busy}
            onClick={onCancel}
          >
            <X size={16} />
          </button>
        </header>

        <div className="skill-target">
          {text.icon}
          <span className="mono" title={text.title}>
            {text.title}
          </span>
          {text.badge}
        </div>

        <p style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>{text.body}</p>

        {text.warning && (
          <div className="skill-warn" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>{text.warning}</span>
          </div>
        )}

        {error && (
          <div className="banner banner-error">
            <div className="banner-detail">{error}</div>
          </div>
        )}

        <footer className="skill-picker-foot">
          {onCloseTab && (
            <button type="button" className="btn" disabled={busy} onClick={onCloseTab}>
              Close tab only
            </button>
          )}
          <button ref={cancelBtn} type="button" className="btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-danger" disabled={busy}>
            {busy && <Loader2 size={13} className="spin" />}
            {busy ? text.busy : text.action}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
