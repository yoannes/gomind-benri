// Adapted from Bruno Delorence's Chat Panel and Chat Composer (MIT, see THIRD_PARTY_NOTICES.md).

import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  FolderGit2,
  LoaderCircle,
  MessageSquareText,
  Pause,
  Play,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentState, AgentTranscriptEntry } from '../../shared/types';
import { ChatTranscript, CopyButton } from './ChatTranscript';
import type { InspectorTarget } from './InspectorDrawer';
import { ProviderIcon } from './ProviderIcon';
import './agent-chat.css';

export interface ChatDraft {
  text: string;
  sending?: boolean;
  error?: string;
}

interface Props {
  target: Extract<InspectorTarget, { kind: 'agent' }>;
  state: AgentState;
  providerSessionId?: string | null;
  readOnly?: boolean;
  entries: AgentTranscriptEntry[];
  loading: boolean;
  limited: boolean;
  live: boolean;
  onToggleLive: () => void;
  error: string | null;
  source: string | null;
  updatedAt: string | null;
  draft?: ChatDraft;
  setDraft: (draft: ChatDraft) => void;
  onClose: () => void;
}

const stateLabels: Record<AgentState, string> = {
  working: 'Working',
  waiting: 'Waiting for input',
  blocked: 'Blocked',
  done: 'Done',
  exited: 'Exited',
  idle: 'Idle',
  unknown: '',
};

function LiveToggle({
  live,
  error,
  loading,
  onToggleLive,
  source,
  updatedAt,
}: Pick<Props, 'live' | 'error' | 'loading' | 'onToggleLive' | 'source' | 'updatedAt'>) {
  const liveAction = live ? 'Pause live updates' : 'Resume live updates';
  const liveLabel = !live ? 'Paused' : error ? 'Offline' : loading ? 'Connecting' : 'Live';
  return (
    <button
      type="button"
      className="chat-live"
      data-live={live && !error}
      onClick={onToggleLive}
      aria-label={liveAction}
      title={[liveAction, source, updatedAt && `Updated ${updatedAt}`].filter(Boolean).join(' · ')}
    >
      {live ? <Pause size={12} /> : <Play size={12} />}
      {liveLabel}
    </button>
  );
}

function deliveryMessage(isBenri: boolean, queued: boolean) {
  if (isBenri) return queued ? 'Queued for next turn' : 'Sent';
  return queued ? 'Queued in Orca' : 'Accepted by Orca';
}

export function AgentChat({
  target,
  state,
  providerSessionId,
  readOnly,
  entries,
  loading,
  limited,
  live,
  onToggleLive,
  error,
  source,
  updatedAt,
  draft = { text: '' },
  setDraft,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [receipt, setReceipt] = useState('');
  const [sendNow, setSendNow] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { agent, projectId, workspaceName } = target;
  const { sessionId } = agent;
  const isBenri = agent.source === 'benri' || Boolean(sessionId?.startsWith('benri-agent-'));
  const isPrivateReadOnly = Boolean(readOnly ?? agent.readOnly);
  const resumeId = providerSessionId ?? agent.providerSessionId ?? null;
  const provider = agent.agentType?.toLowerCase();
  const name = provider ? provider[0].toUpperCase() + provider.slice(1) : 'Agent';
  const title = agent.title || agent.lastPrompt || `${name} chat`;
  const working = state === 'working';
  const writable =
    !isPrivateReadOnly &&
    agent.kind === 'chat' &&
    !!sessionId &&
    (isBenri ? working || Boolean(resumeId) : state !== 'exited');
  const ready = writable && !draft.sending && !!draft.text.trim() && !error && live && !loading;

  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    panel.showModal();
    input.current?.focus();
    return () => panel.close();
  }, []);

  useEffect(() => {
    if (!working) setSendNow(false);
  }, [working]);

  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(''), 3500);
    return () => clearTimeout(timer);
  }, [receipt]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const follow = () => {
      if (following.current) el.scrollTop = el.scrollHeight;
    };
    follow();
    // Resizing the composer or window should keep the last reply in view.
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, []);

  const jumpToLatest = () => {
    following.current = true;
    setShowJump(false);
    const el = list.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  };

  const submit = async () => {
    if (!ready || !sessionId) return;
    const text = draft.text;
    setDraft({ text, sending: true });
    setReceipt('');
    jumpToLatest();
    input.current?.focus();
    try {
      const result = await window.benri.sendAgentMessage({
        projectId,
        sessionId,
        text,
        now: working && sendNow,
      });
      if (!result.ok) {
        setDraft({ text, error: result.error });
        return;
      }
      // The transcript is authoritative. A busy chat may echo an accepted message later.
      setDraft({ text: '' });
      setReceipt(deliveryMessage(isBenri, Boolean(result.queued)));
      setSendNow(false);
    } catch {
      setDraft({ text, error: 'Delivery unconfirmed. Check the chat before sending again.' });
    }
  };

  function renderComposer() {
    return (
      <form
        className="chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            input.current?.focus();
          }
        }}
      >
        <textarea
          ref={input}
          aria-label={`Message ${name}`}
          placeholder={`Message ${name}…`}
          rows={1}
          readOnly={draft.sending}
          value={draft.text}
          onChange={(event) => {
            setDraft({ text: event.target.value });
            setReceipt('');
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              if (!event.repeat) void submit();
            }
          }}
        />
        {draft.error && (
          <div className="chat-notice chat-failed" role="alert">
            <CircleAlert size={14} />
            {draft.error}
          </div>
        )}
        {renderControls()}
      </form>
    );
  }

  function renderDelivery() {
    return (
      <>
        {working && !isBenri ? (
          <label className="chat-delivery">
            <select
              aria-label="Delivery while the agent is working"
              value={sendNow ? 'now' : 'queue'}
              onChange={(event) => setSendNow(event.target.value === 'now')}
              disabled={draft.sending}
            >
              <option value="queue">Queue after reply</option>
              <option value="now">Send now</option>
            </select>
            <ChevronDown size={13} />
          </label>
        ) : (
          <span className="chat-state">
            {name}
            {stateLabels[state] && ` · ${stateLabels[state]}`}
            {isBenri && working ? ' · Messages queue after turn' : ''}
          </span>
        )}
      </>
    );
  }

  function renderControls() {
    return (
      <div className="chat-controls">
        {renderDelivery()}
        <span className="chat-hint" role="status">
          {draft.sending ? (
            'Sending…'
          ) : receipt ? (
            <>
              <Check size={13} /> {receipt}
            </>
          ) : (
            'Shift + Enter for a new line'
          )}
        </span>
        <button
          type="submit"
          className="chat-send"
          aria-label={working && !sendNow ? 'Queue message' : 'Send message'}
          title={working && !sendNow ? 'Queue message (Enter)' : 'Send message (Enter)'}
          disabled={!ready}
        >
          {draft.sending ? (
            <LoaderCircle size={17} className="spin" />
          ) : (
            <ArrowUp size={18} strokeWidth={2.4} />
          )}
        </button>
      </div>
    );
  }

  function readOnlyReason() {
    if (agent.kind === 'terminal') return 'Terminal transcript';
    if (isPrivateReadOnly) return "Another user's private account";
    return isBenri ? 'No resumable session ID reported' : 'Session unavailable';
  }

  function renderFooter() {
    return (
      <footer className="chat-foot">
        {error && (
          <div className="chat-notice chat-failed" role="alert">
            <CircleAlert size={15} />
            {error}
          </div>
        )}
        {!live && (
          <button type="button" className="chat-notice chat-resume" onClick={onToggleLive}>
            <Play size={13} /> Resume live updates
          </button>
        )}
        {!writable ? (
          <div className="chat-readonly">{readOnlyReason()} · Read only</div>
        ) : (
          renderComposer()
        )}
      </footer>
    );
  }

  function renderHeader() {
    return (
      <header className="chat-head">
        <div className="chat-avatar">
          {provider === 'claude' || provider === 'codex' || provider === 'antigravity' ? (
            <ProviderIcon provider={provider} />
          ) : (
            <Bot size={20} />
          )}
        </div>
        <div className="chat-identity">
          <h2 id="chat-title" title={title}>
            {title}
          </h2>
          <div>
            <FolderGit2 size={13} />
            <span title={workspaceName}>{workspaceName}</span>
          </div>
        </div>
        <LiveToggle
          live={live}
          error={error}
          loading={loading}
          onToggleLive={onToggleLive}
          source={source}
          updatedAt={updatedAt}
        />
        {isBenri && working && sessionId && !isPrivateReadOnly && (
          <button
            type="button"
            className="chat-icon"
            disabled={stopping}
            aria-label="Stop agent"
            title="Stop running agent"
            onClick={async () => {
              setStopping(true);
              try {
                await window.benri.stopBenriAgent(projectId, sessionId);
              } finally {
                setStopping(false);
              }
            }}
          >
            <Square size={14} />
          </button>
        )}
        <CopyButton
          text={resumeId || sessionId || ''}
          label={resumeId ? `Copy ${name} session ID (${resumeId})` : 'Copy session ID'}
        />
        <button
          type="button"
          className="chat-icon"
          aria-label="Close chat"
          title="Close chat (Esc)"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </header>
    );
  }

  function renderHistory() {
    return (
      <div className="chat-history">
        <section
          className="chat-scroll"
          ref={list}
          aria-label="Message history"
          onScroll={({ currentTarget: el }) => {
            following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            setShowJump(!following.current);
          }}
        >
          {limited && (
            <div className="chat-limited">Showing the latest {entries.length} entries</div>
          )}
          {!entries.length && (
            <div className="chat-empty">
              {loading && live ? <LoaderCircle className="spin" /> : <MessageSquareText />}
              {loading && live
                ? isBenri
                  ? 'Loading session history…'
                  : 'Connecting to Orca…'
                : 'No messages yet'}
            </div>
          )}
          <ChatTranscript entries={entries} live={live && !error} />
          {working && live && !loading && !error && (
            <div className="chat-progress" role="status">
              <LoaderCircle size={14} className="spin" />
              <span>{name} is working</span>
            </div>
          )}
        </section>
        {showJump && (
          <button type="button" className="chat-jump" onClick={jumpToLatest}>
            <ArrowDown size={14} /> Jump to latest
          </button>
        )}
      </div>
    );
  }

  return (
    <dialog
      className="chat-panel"
      aria-labelledby="chat-title"
      ref={dialog}
      onCancel={onClose}
      closedby="any"
    >
      {renderHeader()}

      {renderHistory()}

      {renderFooter()}
    </dialog>
  );
}
