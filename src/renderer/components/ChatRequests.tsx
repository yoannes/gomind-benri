import {
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clock3,
  CornerDownRight,
  LoaderCircle,
  ShieldQuestion,
  X,
} from 'lucide-react';
import { useEffect, useEffectEvent, useState } from 'react';
import type { AgentQuestion, AgentTranscriptEntry, OrcaPendingChat } from '../../shared/types';
import { type ChatAction, type ChatDraft, queuedReceipts } from './chat-draft';
import './chat-requests.css';

interface Prompt extends AgentQuestion {
  approval: boolean;
}

function prompts(entry: AgentTranscriptEntry): Prompt[] {
  const approval = entry.kind === 'approval';
  if (entry.questions?.length) return entry.questions.map((item) => ({ ...item, approval }));
  // Orca's CLI joins the questions in a single request with line breaks.
  const text = entry.text?.trim() || (approval ? 'Approval requested' : 'Answer requested');
  const parts = approval ? [text] : text.split(/\r?\n/).filter((line) => line.trim());
  return parts.map((question) => ({ question, approval, options: [] }));
}

interface PendingChat extends OrcaPendingChat {
  receipts: Set<string>;
}

function usePendingChat(
  projectId: string,
  sessionId: string | null,
  text: string,
  draft: ChatDraft
) {
  const [details, setDetails] = useState<PendingChat | null>(null);
  const receive = useEffectEvent((result: OrcaPendingChat) => {
    setDetails({ ...result, receipts: queuedReceipts(draft, result.queued) });
  });
  useEffect(() => {
    setDetails(null);
    if (!sessionId || !text || !window.benri.getPendingChat) return;
    let stale = false;
    void window.benri
      .getPendingChat(projectId, sessionId)
      .then((result) => {
        if (!stale && result) receive(result);
      })
      .catch(() => {
        // The stream still has the question text and local receipts.
      });
    return () => {
      stale = true;
    };
  }, [projectId, sessionId, text]);
  // The CLI stream can advance while the optional history read is in flight.
  return sessionId && details?.questions.map((q) => q.question).join('\n') === text
    ? details
    : null;
}

interface OutboxProps {
  draft: ChatDraft;
  isBenri: boolean;
  onSteer?: (queueId: string) => void;
  steering?: string;
  busy: boolean;
  onDraft: (action: ChatAction) => void;
}

export function ChatRequests({
  projectId,
  sessionId,
  entries,
  ...outbox
}: OutboxProps & {
  projectId: string;
  sessionId: string | null;
  entries: AgentTranscriptEntry[];
}) {
  const questions = entries.filter((entry) => entry.kind === 'question');
  const text = questions.map((item) => item.text).join('\n');
  const details = usePendingChat(projectId, sessionId, text, outbox.draft);
  const items =
    details && !questions.some((item) => item.questions?.length)
      ? [
          ...details.questions.map((item) => ({ ...item, approval: false })),
          ...entries.filter((entry) => entry.kind === 'approval').flatMap(prompts),
        ]
      : entries.flatMap(prompts);
  return (
    <>
      {items.length > 0 && (
        <RequestCard key={JSON.stringify(items.map((item) => item.question))} items={items} />
      )}
      <ChatOutbox {...outbox} details={details} />
    </>
  );
}

function RequestCard({ items }: { items: Prompt[] }) {
  const [index, setIndex] = useState(0);
  const { question, options, approval } = items[index];
  const Icon = approval ? ShieldQuestion : CircleHelp;
  const label = approval ? 'Approval needed' : 'Waiting for your answer';
  return (
    <section className="chat-request" aria-label={label}>
      <header>
        <Icon size={16} />
        <strong>{label}</strong>
        {items.length > 1 && (
          <>
            <span>
              {index + 1} of {items.length}
            </span>
            <button
              type="button"
              disabled={index === 0}
              aria-label="Previous question"
              onClick={() => setIndex(index - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              disabled={index === items.length - 1}
              aria-label="Next question"
              onClick={() => setIndex(index + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </>
        )}
      </header>
      <div className="chat-request-body" key={question} aria-live="polite">
        <strong>{question}</strong>
        {options.length > 0 && (
          <ol>
            {options.map(({ label, description }) => (
              <li key={label}>
                {label}
                {description && <small>{description}</small>}
              </li>
            ))}
          </ol>
        )}
      </div>
      <p>
        {approval ? 'Review this request' : 'Answer this question'} in Orca. Follow-ups here go into
        the queue.
      </p>
    </section>
  );
}

function ChatOutbox({
  draft,
  isBenri,
  onSteer,
  steering,
  busy,
  onDraft,
  details,
}: OutboxProps & { details: PendingChat | null }) {
  const messages = [
    ...(details?.queued ?? []).map((text, index) => ({
      id: `queued-${index}`,
      text,
      status: 'queued' as const,
      queueId: undefined,
      remote: true,
    })),
    ...draft.outgoing
      .filter((item) => !details?.receipts.has(item.id))
      .map((item) => ({ ...item, remote: false })),
  ];
  if (!messages.length) return null;
  const labels = {
    sending: 'Sending…',
    queued: isBenri ? 'Queued for next turn' : 'Queued in Orca',
    accepted: isBenri ? 'Sent' : 'Accepted by Orca',
  };
  return (
    <section className="chat-outbox" aria-label="Pending messages" aria-live="polite">
      {messages.map(({ id, text, status, remote, queueId }) => (
        <div key={id}>
          <Clock3 size={13} />
          <strong>{labels[status]}</strong>
          <span>{text}</span>
          {status === 'queued' && queueId && onSteer && (
            <button
              type="button"
              className="chat-steer"
              title="Stop the current turn and use this message next"
              disabled={busy || !!draft.sending}
              onClick={() => onSteer(queueId)}
            >
              {steering === queueId ? (
                <>
                  <LoaderCircle size={14} className="spin" /> Steering…
                </>
              ) : (
                <>
                  <CornerDownRight size={14} /> Steer
                </>
              )}
            </button>
          )}
          {!remote && status !== 'sending' && (
            <button
              type="button"
              aria-label="Hide receipt"
              title="Hide this receipt without canceling the message"
              disabled={!!steering && queueId === steering}
              onClick={() => onDraft({ type: 'dismiss', id })}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
