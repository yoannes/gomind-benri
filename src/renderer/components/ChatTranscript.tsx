// Adapted from Bruno Delorence's Chat Panel and Thinking Trace (MIT, see THIRD_PARTY_NOTICES.md).

import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleStop,
  Copy,
  FoldVertical,
  ListTree,
  LoaderCircle,
  Terminal,
  UnfoldVertical,
  Wrench,
} from 'lucide-react';
import { memo, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentTranscriptEntry } from '../../shared/types';
import { ChatText } from './ChatText';
import { type ChatTool, type ChatTurn, chatTurns } from './chat-activity';
import { type MessageSegment, splitMessageSegments } from './chat-markdown';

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

const Message = memo(function Message({
  sender,
  text,
  update,
}: {
  sender: string;
  text: string;
  update?: boolean;
}) {
  const mine = sender === 'user';
  return (
    <article
      className={mine ? 'chat-mine' : 'chat-reply'}
      data-update={update || undefined}
      aria-label={mine ? 'You' : sender}
    >
      {sender === 'question' || sender === 'approval' ? (
        <div className="chat-past-request">
          <small>{sender === 'question' ? 'Question' : 'Approval request'}</small>
          <ChatText text={text} />
        </div>
      ) : mine ? (
        <UserBubble text={text} />
      ) : (
        <div className="chat-markdown">
          {sender !== 'assistant' && <small>{sender}</small>}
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

function ToolCounts({ items }: { items: ChatTool[] }) {
  const failures = items.filter(({ state }) => state === 'failed' || state === 'error').length;
  const running = items.filter(({ state }) => state === 'running').length;
  const interrupted = items.filter(({ state }) => state === 'interrupted').length;
  return (
    <>
      {failures > 0 && <span className="chat-failed">{failures} failed</span>}
      {running > 0 && <span className="chat-running">{running} running</span>}
      {interrupted > 0 && <span>{interrupted} interrupted</span>}
    </>
  );
}

function ToolList({ items, live }: { items: ChatTool[]; live: boolean }) {
  return (
    <ol className="chat-tools">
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
  );
}

function ToolTrace({
  items,
  live,
  open,
  onToggle,
}: {
  items: ChatTool[];
  live: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const shell = items.every(({ name }) => name === 'shell');
  const Icon = shell ? Terminal : Wrench;
  const label =
    items.length === 1
      ? shell
        ? 'Shell command'
        : items[0].name
      : `${items.length} ${shell ? 'shell commands' : 'tool calls'}`;
  return (
    <div className="chat-trace">
      <button type="button" className="chat-disclosure" aria-expanded={open} onClick={onToggle}>
        <ChevronRight size={13} />
        <Icon size={14} />
        <span>{label}</span>
        <ToolCounts items={items} />
      </button>
      {open && <ToolList items={items} live={live} />}
    </div>
  );
}

function ActivityMenu({
  canExpand,
  canCollapse,
  onChange,
}: {
  canExpand: boolean;
  canCollapse: boolean;
  onChange: (open: boolean) => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  function choose(open: boolean) {
    // Close before the selected action becomes disabled and loses focus.
    menu.current?.hidePopover();
    onChange(open);
  }
  return (
    <>
      <button
        type="button"
        className="chat-icon"
        popoverTarget={id}
        aria-label="Agent activity menu"
        title="Agent activity menu"
      >
        <ListTree size={15} />
      </button>
      <div className="chat-activity-menu" popover="auto" id={id} ref={menu}>
        <button type="button" disabled={!canExpand} onClick={() => choose(true)}>
          <UnfoldVertical size={14} /> Expand all
        </button>
        <button type="button" disabled={!canCollapse} onClick={() => choose(false)}>
          <FoldVertical size={14} /> Collapse all
        </button>
      </div>
    </>
  );
}

function TranscriptTurn({
  turn,
  live,
  expanded,
  onToggle,
}: {
  turn: ChatTurn;
  live: boolean;
  expanded: ReadonlySet<string>;
  onToggle: (key: string, openKeys?: string[]) => void;
}) {
  const { key, prompt, blocks, tools, updates, nested, keys } = turn;
  const open = expanded.has(key);
  return (
    <>
      {prompt && <Message sender="user" text={prompt} />}
      {keys.length > 0 && (
        <button
          type="button"
          className="chat-disclosure chat-activity"
          aria-expanded={open}
          onClick={() => onToggle(key, nested ? undefined : keys)}
        >
          <ChevronRight size={14} />
          <strong>Agent activity</strong>
          {updates > 0 && (
            <span>
              {updates} {updates === 1 ? 'update' : 'updates'}
            </span>
          )}
          {tools.length > 0 && (
            <span className={updates ? 'chat-call-count' : undefined}>
              {tools.length} {tools.length === 1 ? 'tool call' : 'tool calls'}
            </span>
          )}
          <ToolCounts items={tools} />
        </button>
      )}
      {blocks.map((block) => {
        if (!open && block.type !== 'message') return null;
        if (block.type !== 'tools') {
          return (
            <Message
              key={block.key}
              sender={block.role}
              text={block.text}
              update={block.type === 'update'}
            />
          );
        }
        return nested ? (
          <ToolTrace
            key={block.key}
            items={block.items}
            live={live}
            open={expanded.has(block.key)}
            onToggle={() => onToggle(block.key)}
          />
        ) : (
          <ToolList key={block.key} items={block.items} live={live} />
        );
      })}
    </>
  );
}

export const ChatTranscript = memo(function ChatTranscript({
  entries,
  live,
  actionsHost,
  onInspect,
}: {
  entries: AgentTranscriptEntry[];
  live: boolean;
  actionsHost: HTMLElement | null;
  onInspect: () => void;
}) {
  const turns = useMemo(() => chatTurns(entries), [entries]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const keys = turns.flatMap((turn) => turn.keys);

  function toggle(key: string, openKeys = [key]) {
    const next = new Set(keys.filter((item) => expanded.has(item)));
    if (!next.delete(key)) {
      onInspect();
      for (const item of openKeys) next.add(item);
    }
    setExpanded(next);
  }

  return (
    <>
      {actionsHost &&
        keys.length > 0 &&
        createPortal(
          <ActivityMenu
            canExpand={keys.some((key) => !expanded.has(key))}
            canCollapse={turns.some((turn) => expanded.has(turn.key))}
            onChange={(open) => {
              if (open) onInspect();
              setExpanded(new Set(open ? keys : []));
            }}
          />,
          actionsHost
        )}
      <div className="chat-log" role="log" aria-live="polite" aria-label="Conversation">
        {turns.map((turn) => (
          <TranscriptTurn
            key={turn.key}
            turn={turn}
            live={live}
            expanded={expanded}
            onToggle={toggle}
          />
        ))}
      </div>
    </>
  );
});
