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
import { useState } from 'react';
import type { AgentQuestion, AgentTranscriptEntry } from '../../shared/types';
import type { ChatAction, ChatDraft } from './chat-draft';
import './chat-requests.css';

interface Prompt extends AgentQuestion {
  approval: boolean;
}

function prompts(entry: AgentTranscriptEntry): Prompt[] {
  const approval = entry.kind === 'approval';
  if (entry.questions?.length) return entry.questions.map((item) => ({ ...item, approval }));
  const text = entry.text?.trim() || (approval ? 'Approval requested' : 'Answer requested');
  const parts = approval ? [text] : text.split(/\r?\n/).filter((line) => line.trim());
  return parts.map((question) => ({ question, approval, options: [] }));
}

interface OutboxProps {
  draft: ChatDraft;
  onSteer?: (queueId: string) => void;
  steering?: string;
  busy: boolean;
  onDraft: (action: ChatAction) => void;
}

export function ChatRequests({
  entries,
  ...outbox
}: OutboxProps & {
  entries: AgentTranscriptEntry[];
}) {
  const items = entries.flatMap(prompts);
  return (
    <>
      {items.length > 0 && (
        <RequestCard key={JSON.stringify(items.map((item) => item.question))} items={items} />
      )}
      <ChatOutbox {...outbox} />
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
    </section>
  );
}

function ChatOutbox({ draft, onSteer, steering, busy, onDraft }: OutboxProps) {
  const messages = draft.outgoing;
  if (!messages.length) return null;
  const labels = {
    sending: 'Sending…',
    queued: 'Queued for next turn',
    accepted: 'Sent',
  };
  return (
    <section className="chat-outbox" aria-label="Pending messages" aria-live="polite">
      {messages.map(({ id, text, status, queueId }) => (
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
          {status !== 'sending' && (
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
