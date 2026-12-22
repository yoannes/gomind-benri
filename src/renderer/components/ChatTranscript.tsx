// Adapted from Bruno Delorence's Chat Panel and Thinking Trace (MIT, see THIRD_PARTY_NOTICES.md).

import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleStop,
  Copy,
  LoaderCircle,
  Terminal,
  Wrench,
} from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import type { AgentTranscriptEntry } from '../../shared/types';
import { ChatText } from './ChatText';
import { type MessageSegment, splitMessageSegments } from './chat-markdown';

type Tool = { key: string; name: string; state: string };
type Block = { key: string } & (
  | { type: 'tools'; items: Tool[] }
  | { type: 'message'; role: string; text: string }
);

function messageRole(entry: AgentTranscriptEntry) {
  if (entry.kind === 'question' || entry.kind === 'approval') return entry.kind;
  return entry.role || 'assistant';
}

// Active requests stay next to the composer. Their running tool trace adds
// no information until Orca resolves the request.
function historyEntries(entries: AgentTranscriptEntry[]) {
  const waiting = entries.some((entry) => entry.kind === 'question' && entry.pending);
  return entries.filter((entry) => {
    if (entry.pending) return false;
    return !(
      waiting &&
      entry.kind === 'tool' &&
      entry.state === 'running' &&
      entry.name === 'ask_question'
    );
  });
}

function groupEntries(entries: AgentTranscriptEntry[]) {
  const blocks: Block[] = [];
  // Orca returns a rolling window without stable message IDs. Anchor traces to
  // the preceding message so an open group doesn't move to an unrelated turn.
  const seen = new Map<string, number>();
  const nextKey = (prefix: string) => {
    const occurrence = seen.get(prefix) ?? 0;
    seen.set(prefix, occurrence + 1);
    return `${prefix}:${occurrence}`;
  };
  for (const entry of historyEntries(entries)) {
    if (entry.kind === 'tool') {
      const name = entry.name || 'tool';
      const tool = { key: nextKey(`tool:${name}`), name, state: entry.state || 'completed' };
      const previous = blocks.at(-1);
      if (previous?.type === 'tools') previous.items.push(tool);
      else blocks.push({ key: `tools-${previous?.key ?? 'start'}`, type: 'tools', items: [tool] });
    } else if (entry.text) {
      const role = messageRole(entry);
      const prefix = `${role}:${entry.text.slice(0, 80)}`;
      blocks.push({ key: nextKey(prefix), type: 'message', role, text: entry.text });
    }
  }
  return blocks;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <button
      type="button"
      className="chat-icon"
      aria-label={feedback || label}
      title={feedback || label}
      disabled={!text}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setFeedback('Copied');
        } catch {
          setFeedback('Copy failed');
        }
        setTimeout(() => setFeedback(''), 1400);
      }}
    >
      {feedback === 'Copied' ? (
        <Check size={15} color="var(--green)" />
      ) : feedback ? (
        <CircleAlert size={15} color="var(--red)" />
      ) : (
        <Copy size={15} />
      )}
    </button>
  );
}

function keyedSegments(segments: MessageSegment[]) {
  const seen = new Map<string, number>();
  return segments.map((segment) => {
    const id = `${segment.type}:${segment.text}`;
    const count = seen.get(id) ?? 0;
    seen.set(id, count + 1);
    return { ...segment, key: `${id}:${count}` };
  });
}

function UserBubble({ text }: { text: string }) {
  const segments = keyedSegments(splitMessageSegments(text));
  return (
    <div className="chat-bubble">
      {segments.map((segment) =>
        segment.type === 'quote' ? (
          <blockquote key={segment.key} className="chat-bubble-quote">
            {segment.text}
          </blockquote>
        ) : (
          <span key={segment.key} className="chat-bubble-text">
            <ChatText text={segment.text} />
          </span>
        )
      )}
    </div>
  );
}

const Message = memo(function Message({ role, text }: { role: string; text: string }) {
  const mine = role === 'user';
  return (
    <article className={mine ? 'chat-mine' : 'chat-reply'} aria-label={mine ? 'You' : role}>
      {role === 'question' || role === 'approval' ? (
        <div className="chat-past-request">
          <small>{role === 'question' ? 'Question' : 'Approval request'}</small>
          <ChatText text={text} />
        </div>
      ) : mine ? (
        <UserBubble text={text} />
      ) : (
        <div className="chat-markdown">
          {role !== 'assistant' && <small>{role}</small>}
          <ChatText text={text} markdown />
        </div>
      )}
      <CopyButton text={text} label="Copy message" />
    </article>
  );
});

function toolStatus(state: string) {
  if (state === 'running') return { icon: LoaderCircle, className: 'chat-running' };
  if (state === 'failed' || state === 'error')
    return { icon: CircleAlert, className: 'chat-failed' };
  return { icon: state === 'interrupted' ? CircleStop : CircleCheck, className: '' };
}

function ToolTrace({ items, live }: { items: Tool[]; live: boolean }) {
  const failures = items.filter(({ state }) => state === 'failed' || state === 'error').length;
  const running = items.filter(({ state }) => state === 'running').length;
  const interrupted = items.filter(({ state }) => state === 'interrupted').length;
  const shell = items.every(({ name }) => name === 'shell');
  const Icon = shell ? Terminal : Wrench;
  const label =
    items.length === 1
      ? shell
        ? 'Shell command'
        : items[0].name
      : `${items.length} ${shell ? 'shell commands' : 'tool calls'}`;
  return (
    <details className="chat-trace">
      <summary>
        <Icon size={14} />
        <span>{label}</span>
        {failures > 0 && <span className="chat-failed">{failures} failed</span>}
        {running > 0 && <span className="chat-running">{running} running</span>}
        {interrupted > 0 && <span>{interrupted} interrupted</span>}
        <ChevronDown size={13} />
      </summary>
      <ol>
        {items.map(({ key, name, state }) => {
          const { icon: Status, className } = toolStatus(state);
          return (
            <li key={key} className={className}>
              <Status size={13} className={state === 'running' && live ? 'spin' : undefined} />
              <code>{name}</code>
              <span>{state}</span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

export const ChatTranscript = memo(function ChatTranscript({
  entries,
  live,
}: {
  entries: AgentTranscriptEntry[];
  live: boolean;
}) {
  const blocks = useMemo(() => groupEntries(entries), [entries]);
  return (
    <div className="chat-log" role="log" aria-live="polite" aria-label="Conversation">
      {blocks.map((block) =>
        block.type === 'message' ? (
          <Message key={block.key} role={block.role} text={block.text} />
        ) : (
          <ToolTrace key={block.key} items={block.items} live={live} />
        )
      )}
    </div>
  );
});
