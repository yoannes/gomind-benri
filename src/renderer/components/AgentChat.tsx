// Adapted from Bruno Delorence's Chat Panel and Chat Composer (MIT, see THIRD_PARTY_NOTICES.md).

import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  CircleAlert,
  LoaderCircle,
  MessageSquareText,
  Pause,
  Play,
  Square,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentState,
  AgentTranscriptEntry,
  ClaudeUsageLimit,
  OrcaAgentInfo,
} from '../../shared/types';
import { ChatComposerEditor, type ChatComposerHandle } from './ChatComposerEditor';
import { ChatRequests } from './ChatRequests';
import { ChatSelectionQuote } from './ChatSelectionQuote';
import { ChatTranscript, CopyButton } from './ChatTranscript';
import { ClaudeLimitNotice } from './ClaudeLimitNotice';
import { type ChatAction, type ChatDraft, emptyDraft } from './chat-draft';
import { MCP_COMMAND, splitMcpHistory } from './chat-mcp';
import { McpPanel, type McpPanelHandle } from './McpPanel';
import { useAgentTurn } from './use-agent-turn';
import './agent-chat.css';

interface Props {
  projectId: string;
  agent: OrcaAgentInfo;
  active: boolean;
  actionsHost: HTMLElement | null;
  state: AgentState;
  turnId?: string;
  usageLimit?: ClaudeUsageLimit | null;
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
  draft: ChatDraft;
  onDraft: (action: ChatAction) => void;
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

function mcpTarget(agent: OrcaAgentInfo, available: boolean) {
  return available &&
    agent.source === 'benri' &&
    agent.agentType === 'claude' &&
    !agent.archived &&
    agent.autopilot?.role !== 'evaluator'
    ? agent.sessionId
    : null;
}

function providerName(provider: string | undefined) {
  return provider ? provider[0].toUpperCase() + provider.slice(1) : 'Agent';
}

export function AgentChat({
  projectId,
  agent,
  actionsHost,
  state,
  turnId,
  usageLimit,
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
  draft,
  onDraft,
  active,
}: Props) {
  const list = useRef<HTMLElement>(null);
  const input = useRef<ChatComposerHandle>(null);
  const mcpPanel = useRef<McpPanelHandle>(null);
  const following = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [sendNow, setSendNow] = useState(false);
  const { sessionId } = agent;
  const turn = useAgentTurn(projectId, sessionId, turnId);
  const isBenri = agent.source === 'benri' || Boolean(sessionId?.startsWith('benri-agent-'));
  const isPrivateReadOnly = Boolean(readOnly ?? agent.readOnly);
  const resumeId = providerSessionId ?? agent.providerSessionId ?? null;
  const provider = agent.agentType?.toLowerCase();
  const name = providerName(provider);
  const pending = entries.filter((entry) => entry.pending);
  const waiting = pending.length > 0;
  const working = !waiting && state === 'working';
  const waitingForRetry = usageLimit?.retryAtMs != null;
  const queue = waiting || (working && !sendNow);
  const sendLabel = queue ? 'Queue message' : 'Send message';
  const writable =
    !isPrivateReadOnly &&
    agent.kind === 'chat' &&
    !!sessionId &&
    (isBenri ? working || Boolean(resumeId) : state !== 'exited');
  const connected = active && writable && !error && live && !loading;
  const ready = connected && !draft.sending && !turn.busy && !!draft.text.trim();
  const mcp = useMemo(
    () =>
      isBenri && provider === 'claude' && agent.kind === 'chat' ? splitMcpHistory(entries) : null,
    [agent.kind, entries, isBenri, provider]
  );
  const history = mcp?.history ?? entries;
  const mcpSessionId = mcpTarget(agent, writable);
  const opensMcp = !!mcpSessionId && draft.text.trim() === MCP_COMMAND;

  useLayoutEffect(() => {
    if (active && writable) input.current?.focus();
  }, [active, writable]);

  useEffect(() => {
    if (!working) setSendNow(false);
  }, [working]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!active || !el) return;
    const follow = () => {
      if (following.current) el.scrollTop = el.scrollHeight;
    };
    follow();
    // Resizing the composer or window should keep the last reply in view.
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [active]);

  const jumpToLatest = () => {
    following.current = true;
    setShowJump(false);
    const el = list.current;
    if (!active || !el) return;
    el.scrollTop = el.scrollHeight;
  };

  const submit = async () => {
    if (!ready || !sessionId) return;
    if (opensMcp) {
      onDraft({ type: 'edit', text: '' });
      mcpPanel.current?.open();
      return;
    }
    const text = draft.text;
    const id = crypto.randomUUID();
    onDraft({ type: 'send', id, text, entries });
    jumpToLatest();
    input.current?.focus();
    try {
      const result = await window.benri.sendAgentMessage({
        projectId,
        sessionId,
        text,
        now: working && sendNow,
      });
      onDraft({ type: 'receipt', id, result });
      if (result.ok) setSendNow(false);
    } catch {
      onDraft({
        type: 'receipt',
        id,
        result: { ok: false, error: 'Delivery unconfirmed. Check the chat before sending again.' },
      });
    }
  };

  const steerMessage = (queueId: string) => {
    void turn.steer(queueId);
    jumpToLatest();
    input.current?.focus();
  };

  const quoteSelection = (text: string) => {
    input.current?.insertQuote(text);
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
        <ChatComposerEditor
          ref={input}
          value={draft.text}
          doc={draft.doc}
          ariaLabel={`Message ${name}`}
          placeholder={waiting ? 'Queue a follow-up…' : `Message ${name}…`}
          readOnly={!!draft.sending}
          onChange={(text, doc) => onDraft({ type: 'edit', text, doc })}
          onSubmit={() => void submit()}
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
              disabled={!!draft.sending}
            >
              <option value="queue">Queue after reply</option>
              <option value="now">Send now</option>
            </select>
            <ChevronDown size={13} />
          </label>
        ) : (
          <span className="chat-state">
            {name}
            {waitingForRetry
              ? ' · Waiting to retry'
              : stateLabels[state] && ` · ${stateLabels[state]}`}
            {isBenri && working ? ' · Messages queue after turn' : ''}
          </span>
        )}
      </>
    );
  }

  function renderControls() {
    const actionLabel = opensMcp ? 'Open MCP servers' : sendLabel;
    return (
      <div className="chat-controls">
        {renderDelivery()}
        <span className="chat-hint" role="status">
          {draft.sending ? 'Sending…' : 'Shift + Enter for a new line'}
        </span>
        {renderMcpPanel()}
        <button
          type="submit"
          className="chat-send"
          aria-label={actionLabel}
          title={`${actionLabel} (Enter)`}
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

  function renderMcpPanel() {
    if (!active || !mcp || (!mcpSessionId && !mcp.status.latest)) return null;
    return (
      <McpPanel
        key={JSON.stringify([projectId, sessionId, mcpSessionId])}
        ref={mcpPanel}
        projectId={projectId}
        sessionId={mcpSessionId}
        status={mcp.status}
        available={connected && !working && !waiting && !draft.sending && !turn.busy}
        connected={connected}
        working={working}
      />
    );
  }

  function renderLimitNotice() {
    if (!usageLimit || !sessionId || isPrivateReadOnly || agent.archived) return null;
    return (
      <ClaudeLimitNotice
        key={JSON.stringify([projectId, sessionId, usageLimit.id])}
        projectId={projectId}
        sessionId={sessionId}
        limit={usageLimit}
        autopilotStep={agent.autopilot?.role === 'step'}
        available={active && live && !loading && !error && !draft.sending && !turn.busy}
      />
    );
  }

  function renderFooter() {
    const canSteer = connected && isBenri && working && !agent.archived && !!turnId;
    return (
      <footer className="chat-foot">
        <ChatRequests
          projectId={projectId}
          sessionId={connected && !isBenri ? sessionId : null}
          entries={pending}
          draft={isPrivateReadOnly ? emptyDraft : draft}
          isBenri={isBenri}
          onSteer={canSteer ? steerMessage : undefined}
          steering={turn.steering}
          busy={turn.busy}
          onDraft={onDraft}
        />
        {(error || (connected && turn.error)) && (
          <div className="chat-notice chat-failed" role="alert">
            <CircleAlert size={15} />
            {error || turn.error}
          </div>
        )}
        {!live && (
          <button type="button" className="chat-notice chat-resume" onClick={onToggleLive}>
            <Play size={13} /> Resume live updates
          </button>
        )}
        {renderLimitNotice()}
        {!writable ? (
          <div className="chat-readonly">
            {readOnlyReason()} · Read only
            {renderMcpPanel()}
          </div>
        ) : (
          renderComposer()
        )}
      </footer>
    );
  }

  function renderTabActions() {
    return (
      <>
        <LiveToggle
          live={live}
          error={error}
          loading={loading}
          onToggleLive={onToggleLive}
          source={source}
          updatedAt={updatedAt}
        />
        {isBenri && working && !waitingForRetry && sessionId && !isPrivateReadOnly && (
          <button
            type="button"
            className="chat-icon"
            disabled={turn.busy}
            aria-label="Stop agent"
            title="Stop running agent"
            onClick={() => void turn.stop()}
          >
            <Square size={14} />
          </button>
        )}
        <CopyButton
          text={resumeId || sessionId || ''}
          label={resumeId ? `Copy ${name} session ID (${resumeId})` : 'Copy session ID'}
        />
      </>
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
            <div className="chat-limited">Showing the latest {history.length} entries</div>
          )}
          {!history.length && (
            <div className="chat-empty">
              {loading && live ? <LoaderCircle className="spin" /> : <MessageSquareText />}
              {loading && live
                ? isBenri
                  ? 'Loading session history…'
                  : 'Connecting to Orca…'
                : 'No messages yet'}
            </div>
          )}
          <ChatTranscript entries={history} live={live && !error} />
          {working && !waitingForRetry && live && !loading && !error && !mcp?.mcpTurn && (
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
        <ChatSelectionQuote
          containerRef={list}
          enabled={active && writable && !draft.sending}
          onQuote={quoteSelection}
        />
      </div>
    );
  }

  return (
    <div className="chat-panel">
      {actionsHost && createPortal(renderTabActions(), actionsHost)}
      {renderHistory()}
      {renderFooter()}
    </div>
  );
}
