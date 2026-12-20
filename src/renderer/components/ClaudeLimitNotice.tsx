import { Clock3, Gauge, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AgentRetryRequest, ClaudeUsageLimit } from '../../shared/types';

const timeLabel = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

type Receipt =
  | { state: 'pending' | 'accepted'; action: AgentRetryRequest['action'] }
  | { state: 'error'; error: string };

export function ClaudeLimitNotice({
  projectId,
  sessionId,
  limit,
  available,
  autopilotStep,
}: {
  projectId: string;
  sessionId: string;
  limit: ClaudeUsageLimit;
  available: boolean;
  autopilotStep: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const requesting = useRef(false);
  const { resetAtMs, retryAtMs } = limit;
  const futureReset = resetAtMs !== null && resetAtMs > now;
  const busy =
    receipt?.state === 'pending' ||
    (receipt?.state === 'accepted' && (receipt.action === 'cancel' || retryAtMs === null));

  useEffect(() => {
    if (!resetAtMs || !futureReset) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, resetAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [futureReset, resetAtMs]);

  const target = { projectId, sessionId, limitId: limit.id };
  const update = async (request: AgentRetryRequest) => {
    if (!available || busy || requesting.current) return;
    const { action } = request;
    requesting.current = true;
    setReceipt({ state: 'pending', action });
    try {
      const result = await window.benri.retryBenriAgent(request);
      setReceipt(
        result.ok ? { state: 'accepted', action } : { state: 'error', error: result.error }
      );
    } catch {
      setReceipt({
        state: 'error',
        error: 'Could not confirm the retry request. Check the chat before trying again.',
      });
    } finally {
      requesting.current = false;
    }
  };

  const time = retryAtMs ?? resetAtMs;
  const timePrefix = retryAtMs ? 'Auto' : futureReset ? 'Resets' : 'Reset';
  const error = receipt?.state === 'error' ? receipt.error : limit.error;
  const canAct = available && !busy;

  function renderActions() {
    if (retryAtMs !== null) {
      return (
        <button
          type="button"
          disabled={!canAct}
          onClick={() => void update({ ...target, action: 'cancel' })}
        >
          <X size={14} /> Cancel retry
        </button>
      );
    }
    if (autopilotStep) {
      return <span className="chat-limit-status">Use Retry step in Autopilot</span>;
    }
    return (
      <div className="chat-limit-actions">
        {futureReset && (
          <button
            type="button"
            disabled={!canAct}
            onClick={() => void update({ ...target, action: 'schedule', resetAtMs })}
          >
            <Clock3 size={14} /> Retry at reset
          </button>
        )}
        <button
          type="button"
          disabled={!canAct}
          onClick={() => void update({ ...target, action: 'retry' })}
        >
          <RotateCcw size={14} /> Retry now
        </button>
      </div>
    );
  }

  return (
    <aside className="chat-limit" aria-label="Claude usage limit">
      <div className="chat-limit-row">
        <div className="chat-limit-status" role="status">
          <Gauge size={16} />
          <strong>Claude limit hit</strong>
          {time !== null ? (
            <span title={new Date(time).toLocaleString()}>
              {timePrefix}{' '}
              <time dateTime={new Date(time).toISOString()}>{timeLabel.format(time)}</time>
            </span>
          ) : (
            <span>Reset time unavailable</span>
          )}
          {busy && <span>Updating…</span>}
        </div>
        {renderActions()}
      </div>
      {error && (
        <div className="chat-limit-error" role="alert">
          {error}
        </div>
      )}
    </aside>
  );
}
