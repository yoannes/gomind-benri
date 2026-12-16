// Adapted from Bruno Delorence's Chat Panel and Thinking Trace (MIT, see THIRD_PARTY_NOTICES.md).

import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Copy,
  LoaderCircle,
  Terminal,
  Wrench,
} from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentTranscriptEntry } from '../../shared/types';

type Tool = { key: string; name: string; state: string };
type Block = { key: string } & (
  | { type: 'tools'; items: Tool[] }
  | { type: 'message'; role: string; text: string }
);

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
  for (const entry of entries) {
    if (entry.kind === 'tool') {
      const name = entry.name || 'tool';
      const tool = { key: nextKey(`tool:${name}`), name, state: entry.state || 'completed' };
      const previous = blocks.at(-1);
      if (previous?.type === 'tools') previous.items.push(tool);
      else blocks.push({ key: `tools-${previous?.key ?? 'start'}`, type: 'tools', items: [tool] });
    } else if (entry.text) {
      const role = entry.role || 'assistant';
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

// Transcript content comes from the remote host. Keep rendering inert and avoid remote media.
const markdownComponents: Components = {
  img: ({ alt }) => <span>{alt || '[Image]'}</span>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a
        href={href}
        title={href}
        onClick={(event) => {
          event.preventDefault();
          void window.benri.openExternalUrl(href);
        }}
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  table: ({ children }) => (
    <div className="chat-table">
      <table>{children}</table>
    </div>
  ),
};

const Message = memo(function Message({ role, text }: { role: string; text: string }) {
  const mine = role === 'user';
  return (
    <article className={mine ? 'chat-mine' : 'chat-reply'} aria-label={mine ? 'You' : role}>
      {mine ? (
        <div className="chat-bubble">{text}</div>
      ) : (
        <div className="chat-markdown">
          {role !== 'assistant' && <small>{role}</small>}
          <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>
            {text}
          </Markdown>
        </div>
      )}
      <CopyButton text={text} label="Copy message" />
    </article>
  );
});

function ToolTrace({ items, live }: { items: Tool[]; live: boolean }) {
  const failures = items.filter(({ state }) => state === 'failed' || state === 'error').length;
  const running = items.filter(({ state }) => state === 'running').length;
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
        <ChevronDown size={13} />
      </summary>
      <ol>
        {items.map(({ key, name, state }) => {
          const failed = state === 'failed' || state === 'error';
          const busy = state === 'running';
          const Status = busy ? LoaderCircle : failed ? CircleAlert : CircleCheck;
          return (
            <li key={key} className={failed ? 'chat-failed' : busy ? 'chat-running' : ''}>
              <Status size={13} className={busy && live ? 'spin' : undefined} />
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
