import { AlertTriangle, Loader2, Terminal as TerminalIcon, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { OrcaTerminalInfo } from '../../shared/types';
import { TerminalStatusBadge } from './StatusBadge';

interface Props {
  terminal: OrcaTerminalInfo;
  workspaceName: string;
  onCancel: () => void;
  onConfirm: () => Promise<{ ok: boolean; error?: string }>;
}

export function ConfirmCloseTerminalModal({ terminal, workspaceName, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isBenri = terminal.source === 'benri' || terminal.handle.startsWith('benri-term-');
  const isRunning = terminal.status === 'running';

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    cancelBtn.current?.focus();
    return () => {
      if (el.open) el.close();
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
        setError(res.error ?? 'Could not remove this terminal.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove this terminal.');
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
            <h2 id={titleId}>{isBenri ? 'Remove terminal?' : 'Close Orca terminal?'}</h2>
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
          <TerminalIcon size={14} />
          <span className="mono" title={terminal.title}>
            {terminal.title}
          </span>
          <TerminalStatusBadge status={terminal.status} />
        </div>

        <p style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
          {isBenri ? (
            isRunning ? (
              <>
                This will stop the running process in <strong>{terminal.title}</strong> and remove
                it from the workspace card. Its recorded log will stay viewable in{' '}
                <strong>History</strong>.
              </>
            ) : (
              <>
                This will remove <strong>{terminal.title}</strong> from the workspace card. Its
                recorded log will stay viewable in <strong>History</strong>.
              </>
            )
          ) : (
            <>
              This will close <strong>{terminal.title}</strong> in Orca and stop any running process
              inside it.
            </>
          )}
        </p>

        {isRunning && (
          <div className="skill-warn" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>
              This terminal is currently running. Any foreground process will be terminated.
            </span>
          </div>
        )}

        {error && (
          <div className="banner banner-error">
            <div className="banner-detail">{error}</div>
          </div>
        )}

        <footer className="skill-picker-foot">
          <button ref={cancelBtn} type="button" className="btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-danger" disabled={busy}>
            {busy && <Loader2 size={13} className="spin" />}
            {busy
              ? isBenri
                ? 'Removing…'
                : 'Closing…'
              : isBenri
                ? 'Remove terminal'
                : 'Close terminal'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
