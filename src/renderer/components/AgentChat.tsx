// Adapted from Bruno Delorence's Chat Panel and Chat Composer (MIT, see THIRD_PARTY_NOTICES.md).

import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  LoaderCircle,
  LogIn,
  MessageSquareText,
  Pause,
  Play,
  ShieldCheck,
  Square,
} from 'lucide-react';
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  type AgentChatStats,
  type AgentInfo,
  type AgentState,
  type AgentTranscriptEntry,
  type ClaudeUsageLimit,
  PROVIDER_KINDS,
  type ProviderKind,
} from '../../shared/types';
import { needsAccountSignIn, pickSignInTarget } from '../account-auth';
import type { AccountLoginTarget } from './AccountLoginForm';
import { AccountLoginModal } from './AccountLoginModal';
import { ChatComposerEditor, type ChatComposerHandle } from './ChatComposerEditor';
import { useChatImages } from './ChatImages';
import { ChatReasoning } from './ChatReasoning';
import { ChatRequests } from './ChatRequests';
import { ChatSelectionQuote } from './ChatSelectionQuote';
import { ChatTranscript } from './ChatTranscript';
import { ClaudeLimitNotice } from './ClaudeLimitNotice';
import { CopyButton } from './CopyButton';
import { type ChatAction, type ChatDraft, emptyDraft } from './chat-draft';
import { draftImages } from './chat-image-node';
import { MCP_COMMAND, splitMcpHistory } from './chat-mcp';
import { DictationButton } from './DictationButton';
import { McpPanel, type McpPanelHandle } from './McpPanel';
import { useAgentTurn } from './use-agent-turn';
import { useChatReasoning } from './use-chat-reasoning';
import { useChatScroll } from './use-chat-scroll';
import './agent-chat.css';

interface Props {
  projectId: string;
  agent: AgentInfo;
  accountId?: string;
  canAutoRecheck?: boolean;
  autoRecheck?: boolean;
  autopilotRechecking?: boolean;
  active: boolean;
  actionsHost: HTMLElement | null;
  state: AgentState;
  turnId?: string;
  chat?: AgentChatStats | null;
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

function mcpTarget(agent: AgentInfo, available: boolean) {
  return available &&
    agent.source === 'benri' &&
    agent.agentType === 'claude' &&
    !agent.archived &&
    agent.autopilot?.role !== 'evaluator'
    ? agent.sessionId
    : null;
}

function canCustomizeTurn(agent: AgentInfo, writable: boolean) {
  return (
    writable &&
    agent.source === 'benri' &&
    !agent.archived &&
    (!agent.autopilot || agent.autopilot.role === 'step')
  );
}

function providerName(provider: string | undefined) {
  return provider ? provider[0].toUpperCase() + provider.slice(1) : 'Agent';
}

function sendActionLabel(queue: boolean, autoRecheck: boolean): string {
  if (autoRecheck) return queue ? 'Queue & auto-recheck' : 'Send & auto-recheck';
  return queue ? 'Queue message' : 'Send message';
}

function workingSuffix(working: boolean, autoRecheckArmed: boolean): string {
  if (autoRecheckArmed) return ' · Auto-recheck armed';
  return working ? ' · Messages queue after turn' : '';
}

function AutoRecheckToggle({
  enabled,
  disabled,
  onToggle,
}: {
  enabled: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const title = enabled
    ? 'Auto-recheck on: Autopilot will re-evaluate and continue when this reply finishes. Click to send without rechecking.'
    : 'Auto-recheck off: Send a follow-up without triggering Autopilot. Click to enable.';
  return (
    <button
      type="button"
      className="chat-auto-recheck"
      data-active={enabled}
      aria-pressed={enabled}
      disabled={disabled}
      title={title}
      onClick={onToggle}
    >
      <ShieldCheck size={13} />
      Auto-recheck
    </button>
  );
}

function useComposerFocus(
  input: RefObject<ChatComposerHandle | null>,
  active: boolean,
  writable: boolean,
  sending: boolean
) {
  const wasSending = useRef(sending);

  useLayoutEffect(() => {
    if (active && writable) input.current?.focus();
  }, [active, writable, input]);

  useEffect(() => {
    const finishedSend = wasSending.current && !sending;
    wasSending.current = sending;
    if (finishedSend && active && writable) {
      input.current?.focus({ ifUnclaimed: true });
    }
  }, [active, writable, sending, input]);
}

export function AgentChat({
  projectId,
  agent,
  accountId,
  canAutoRecheck,
  autoRecheck,
  autopilotRechecking,
  actionsHost,
  state,
  turnId,
  chat,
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
  const { list, trackPosition, inspectActivity, showJump, jumpToLatest } = useChatScroll(active);
  const input = useRef<ChatComposerHandle>(null);
  const mcpPanel = useRef<McpPanelHandle>(null);
  const { sessionId } = agent;
  const turn = useAgentTurn(projectId, sessionId, turnId);
  const isPrivateReadOnly = Boolean(readOnly ?? agent.readOnly);
  const resumeId = providerSessionId ?? agent.providerSessionId ?? null;
  const provider = agent.agentType?.toLowerCase();
  const providerKind: ProviderKind | undefined = PROVIDER_KINDS.find((kind) => kind === provider);
  const [loginModal, setLoginModal] = useState<{
    provider: ProviderKind;
    existingAccount?: AccountLoginTarget;
    candidates?: AccountLoginTarget[];
  } | null>(null);
  const [loadingSignIn, setLoadingSignIn] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [autoRecheckEnabled, setAutoRecheckEnabled] = useState(true);
  const [recheckNotice, setRecheckNotice] = useState<string | null>(null);
  const prevAutoRecheck = useRef({ sessionId, canAutoRecheck: Boolean(canAutoRecheck) });
  useEffect(() => {
    const prev = prevAutoRecheck.current;
    const eligible = Boolean(canAutoRecheck);
    if (prev.sessionId !== sessionId || (!prev.canAutoRecheck && eligible)) {
      setAutoRecheckEnabled(true);
      setRecheckNotice(null);
    }
    prevAutoRecheck.current = { sessionId, canAutoRecheck: eligible };
  }, [sessionId, canAutoRecheck]);
  const name = providerName(provider);
  const pending = entries.filter((entry) => entry.pending);
  const waiting = pending.length > 0;
  const working = !waiting && state === 'working';
  const waitingForRetry = usageLimit?.retryAtMs != null;
  const queue = waiting || working;
  const willAutoRecheck = Boolean(canAutoRecheck && autoRecheckEnabled);
  const autoRecheckArmed = Boolean(working && (autoRecheck ?? agent.autoRecheck));
  const sendLabel = sendActionLabel(queue, willAutoRecheck);
  const writable =
    !isPrivateReadOnly &&
    agent.kind === 'chat' &&
    !!sessionId &&
    (working || Boolean(resumeId) || agent.source === 'benri');
  const connected = active && writable && !error && live && !loading;
  const images = useMemo(() => draftImages(draft.doc), [draft.doc]);
  const customizable = canCustomizeTurn(agent, writable);
  const reasoning = useChatReasoning({
    projectId,
    sessionId,
    connected,
    accountId,
    active,
    customizable,
    provider: providerKind,
    chat,
    autopilot: !!agent.autopilot,
    draft: draft.effort,
  });
  const attachments = useChatImages(input, images, customizable, active, !!draft.sending);
  const ready =
    connected && !draft.sending && !turn.busy && attachments.ready && !!draft.text.trim();
  const mcp = useMemo(
    () => (provider === 'claude' && agent.kind === 'chat' ? splitMcpHistory(entries) : null),
    [agent.kind, entries, provider]
  );
  const history = mcp?.history ?? entries;
  const mcpSessionId = mcpTarget(agent, writable);
  const opensMcp = !!mcpSessionId && draft.text.trim() === MCP_COMMAND;

  const sending = Boolean(draft.sending);
  useComposerFocus(input, active, writable, sending);

  const submit = async () => {
    if (!ready || !sessionId) return;
    setVoiceError(null);
    setRecheckNotice(null);
    if (opensMcp) {
      onDraft({ type: 'edit', text: '' });
      mcpPanel.current?.open();
      return;
    }
    const text = draft.text;
    const requestAutoRecheck = willAutoRecheck;
    const id = crypto.randomUUID();
    onDraft({ type: 'send', id, text, entries });
    jumpToLatest();
    input.current?.focus();
    try {
      const result = await window.benri.sendAgentMessage({
        projectId,
        sessionId,
        text,
        ...(images.length ? { images: images.map((image) => image.src) } : {}),
        ...reasoning.options,
        ...(requestAutoRecheck ? { autoRecheck: true } : {}),
      });
      if (requestAutoRecheck && result.ok && result.autoRecheck === false) {
        setRecheckNotice(
          'Message sent, but update the server relay before auto-recheck can run automatically.'
        );
      }
      onDraft({ type: 'receipt', id, result });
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

  const insertDictation = (text: string) => {
    setVoiceError(null);
    input.current?.insertText(text);
  };

  const openQuickSignIn = async () => {
    if (!providerKind || loadingSignIn) return;
    setLoadingSignIn(true);
    try {
      const roster = await window.benri.listRelayAccounts(projectId);
      const target = roster.ok ? pickSignInTarget(roster.accounts, providerKind, accountId) : {};
      setLoginModal({ provider: providerKind, ...target });
    } catch {
      setLoginModal({ provider: providerKind });
    } finally {
      setLoadingSignIn(false);
    }
  };

  function renderComposer() {
    const suggestion =
      connected &&
      state === 'done' &&
      !queue &&
      !turn.busy &&
      !draft.outgoing.length &&
      !sending &&
      attachments.ready &&
      !draft.error &&
      !draft.text &&
      !images.length
        ? chat?.promptSuggestion
        : undefined;
    const composerError = attachments.error || draft.error || voiceError;
    const showSignIn = Boolean(providerKind && needsAccountSignIn(draft.error));
    return (
      <form
        className="chat-composer"
        data-dragging={attachments.dragging}
        {...attachments.events}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            if (sending) return;
            event.preventDefault();
            input.current?.focus();
          }
        }}
      >
        {attachments.tray}
        <ChatComposerEditor
          key={sending ? 'sending' : 'draft'}
          ref={input}
          value={draft.text}
          doc={draft.doc}
          ariaLabel={`Message ${name}`}
          placeholder={waiting ? 'Queue a follow-up…' : `Message ${name}…`}
          suggestion={suggestion}
          readOnly={!!draft.sending}
          onPreviewImage={attachments.openPreview}
          onChange={(text, doc) => {
            if (attachments.error) attachments.clearError();
            if (voiceError) setVoiceError(null);
            if (recheckNotice) setRecheckNotice(null);
            onDraft({ type: 'edit', text, doc });
          }}
          onSubmit={() => void submit()}
        />
        {recheckNotice && !composerError && (
          <div className="chat-notice chat-warn" role="status">
            <CircleAlert size={14} />
            <span>{recheckNotice}</span>
          </div>
        )}
        {composerError && (
          <div className="chat-notice chat-failed" role="alert">
            <CircleAlert size={14} />
            <span>{composerError}</span>
            {showSignIn && (
              <button
                type="button"
                className="chat-signin"
                disabled={loadingSignIn}
                onClick={() => void openQuickSignIn()}
              >
                {loadingSignIn ? <LoaderCircle size={12} className="spin" /> : <LogIn size={12} />}
                Sign in
              </button>
            )}
          </div>
        )}
        {renderControls()}
      </form>
    );
  }

  function renderDelivery() {
    return (
      <span className="chat-state">
        {[!reasoning.provider && name, waitingForRetry ? 'Waiting to retry' : stateLabels[state]]
          .filter(Boolean)
          .join(' · ')}
        <span className="chat-state-extra">{workingSuffix(working, autoRecheckArmed)}</span>
      </span>
    );
  }

  function renderControls() {
    const actionLabel = opensMcp ? 'Open MCP servers' : sendLabel;
    return (
      <div className="chat-controls">
        {attachments.controls}
        {renderDelivery()}
        <span className="chat-hint" role="status">
          {draft.sending ? 'Sending…' : 'Shift + Enter for a new line'}
        </span>
        {canAutoRecheck && (
          <AutoRecheckToggle
            enabled={autoRecheckEnabled}
            disabled={Boolean(draft.sending)}
            onToggle={() => {
              setAutoRecheckEnabled((prev) => !prev);
              input.current?.focus();
            }}
          />
        )}
        {renderMcpPanel()}
        <div className="chat-send-controls">
          {reasoning.provider && (
            <ChatReasoning
              key={JSON.stringify([projectId, sessionId, accountId, reasoning.provider])}
              provider={reasoning.provider}
              levels={reasoning.levels}
              onOpenChange={reasoning.onOpenChange}
              chat={chat}
              entries={history}
              effort={reasoning.effort}
              defaultEffort={reasoning.defaultEffort}
              disabled={sending || !connected}
              onChange={(level) => {
                onDraft({ type: 'effort', effort: level });
                input.current?.focus();
              }}
            />
          )}
          <DictationButton
            active={active}
            disabled={!connected || Boolean(draft.sending)}
            onTranscript={insertDictation}
            onError={setVoiceError}
          />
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
      </div>
    );
  }

  function readOnlyReason() {
    if (agent.kind === 'terminal') return 'Terminal transcript';
    if (isPrivateReadOnly) return "Another user's private account";
    return 'No resumable session ID reported';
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
    const canSteer = connected && working && !agent.archived && !!turnId;
    return (
      <footer className="chat-foot">
        <ChatRequests
          entries={pending}
          draft={isPrivateReadOnly ? emptyDraft : draft}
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
        {working && !waitingForRetry && sessionId && !isPrivateReadOnly && (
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
          onScroll={trackPosition}
        >
          {limited && (
            <div className="chat-limited">Showing the latest {history.length} entries</div>
          )}
          {!history.length && (
            <div className="chat-empty">
              {loading && live ? <LoaderCircle className="spin" /> : <MessageSquareText />}
              {loading && live ? 'Loading session history…' : 'No messages yet'}
            </div>
          )}
          <ChatTranscript
            entries={history}
            live={live && !error}
            actionsHost={actionsHost}
            onInspect={inspectActivity}
          />
          {working && !waitingForRetry && live && !loading && !error && !mcp?.mcpTurn && (
            <div className="chat-progress" role="status">
              <LoaderCircle size={14} className="spin" />
              <span>
                {autoRecheckArmed
                  ? `${name} is working · Will auto-recheck when done`
                  : `${name} is working`}
              </span>
            </div>
          )}
          {!working && autopilotRechecking && live && !loading && !error && (
            <div className="chat-progress" role="status">
              <LoaderCircle size={14} className="spin" />
              <span>Autopilot is rechecking this step</span>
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
      {loginModal && (
        <AccountLoginModal
          projectId={projectId}
          provider={loginModal.provider}
          existingAccount={loginModal.existingAccount}
          candidates={loginModal.candidates}
          onClose={() => setLoginModal(null)}
          onSuccess={() => {
            setLoginModal(null);
            onDraft({ type: 'edit', text: draft.text, doc: draft.doc });
            input.current?.focus();
          }}
        />
      )}
    </div>
  );
}
