import {
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Compass,
  FolderPlus,
  History,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minimize2,
  Plus,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  type AssistantAction,
  type AssistantViewContext,
  parseAssistantReply,
} from '../../shared/assistant';
import type { TaskChatConversation, TaskChatTurn } from '../../shared/task-chat';
import { PROVIDER_KINDS, providerLabel } from '../../shared/types';
import { BenriAssistantManual } from './BenriAssistantManual';
import { BenriAssistantSetup } from './BenriAssistantSetup';
import { ChatText } from './ChatText';
import { DictationButton } from './DictationButton';
import { ProviderIcon } from './ProviderIcon';
import {
  ASSISTANT_STARTER_PROMPTS,
  type BenriAssistantState,
  type StreamingTurnState,
  useBenriAssistant,
} from './use-benri-assistant';
import './benri-assistant.css';

interface OverlayProps {
  open: boolean;
  viewContext: AssistantViewContext;
  onClose: () => void;
  onAction: (action: AssistantAction) => void;
}

function ActionIcon({ kind }: { kind: AssistantAction['kind'] }) {
  if (kind === 'open_add_project') return <FolderPlus size={14} aria-hidden="true" />;
  if (kind === 'open_project_settings') return <SlidersHorizontal size={14} aria-hidden="true" />;
  if (kind === 'open_app_settings') return <Settings size={14} aria-hidden="true" />;
  return <BookOpen size={14} aria-hidden="true" />;
}

function ActionCards({
  actions,
  onAction,
}: {
  actions: AssistantAction[];
  onAction: (action: AssistantAction) => void;
}) {
  if (actions.length === 0) return null;
  const seen = new Set<string>();
  const unique = actions.filter((action) => {
    const key = JSON.stringify(action);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return (
    <div className="assistant-actions">
      {unique.map((action) => (
        <button
          key={JSON.stringify(action)}
          type="button"
          className="btn btn-sm assistant-action-card"
          onClick={() => onAction(action)}
        >
          <ActionIcon kind={action.kind} />
          <span>{action.label}</span>
        </button>
      ))}
    </div>
  );
}

function TurnEntry({
  turn,
  onAction,
}: {
  turn: TaskChatTurn;
  onAction: (action: AssistantAction) => void;
}) {
  const { text, actions } = parseAssistantReply(turn.reply);
  return (
    <div className="assistant-turn">
      <div className="assistant-msg-user">
        <ChatText text={turn.question} />
      </div>
      <div className="assistant-msg-agent">
        <div className="assistant-msg-author">
          <ProviderIcon provider={turn.provider} />
          <span>{providerLabel(turn.provider)}</span>
        </div>
        {text && (
          <div className="chat-md">
            <ChatText text={text} markdown />
          </div>
        )}
        <ActionCards actions={actions} onAction={onAction} />
      </div>
    </div>
  );
}

function StreamingTurnEntry({
  streaming,
  onAction,
}: {
  streaming: StreamingTurnState;
  onAction: (action: AssistantAction) => void;
}) {
  const parsed = streaming.text ? parseAssistantReply(streaming.text) : null;
  return (
    <div className="assistant-turn">
      <div className="assistant-msg-user">
        <ChatText text={streaming.question} />
      </div>
      <div className="assistant-msg-agent">
        <div className="assistant-msg-author">
          <ProviderIcon provider={streaming.provider} />
          <span>{providerLabel(streaming.provider)}</span>
          <span className="assistant-streaming-pill">
            <LoaderCircle size={12} className="spin" />
            {streaming.tool ? `Reading manual (${streaming.tool})…` : 'Thinking…'}
          </span>
        </div>
        {parsed?.text && (
          <div className="chat-md">
            <ChatText text={parsed.text} markdown />
          </div>
        )}
        {parsed && <ActionCards actions={parsed.actions} onAction={onAction} />}
      </div>
    </div>
  );
}

function HistoryList({
  conversations,
  selectedId,
  disabled,
  onSelect,
  onDelete,
}: {
  conversations: TaskChatConversation[];
  selectedId: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  if (conversations.length === 0) {
    return (
      <div className="assistant-history-empty">
        No saved assistant conversations yet. Ask anything about Benri to start one.
      </div>
    );
  }
  return (
    <div className="assistant-history">
      {conversations.map((chat) => {
        const firstQuestion = chat.turns[0]?.question ?? 'Benri Assistant chat';
        const turnCount = chat.turns.length;
        return (
          <div
            key={chat.id}
            className={`assistant-history-row ${selectedId === chat.id ? 'selected' : ''}`}
          >
            <button
              type="button"
              className="assistant-history-main"
              onClick={() => onSelect(chat.id)}
            >
              <Compass size={14} aria-hidden="true" />
              <span className="assistant-history-text">
                <span className="assistant-history-title">{firstQuestion}</span>
                <span className="assistant-history-meta">
                  {turnCount} {turnCount === 1 ? 'exchange' : 'exchanges'}
                </span>
              </span>
            </button>
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label={`Delete conversation: ${firstQuestion}`}
              title="Delete conversation"
              disabled={disabled}
              onClick={() => onDelete(chat.id)}
            >
              <Trash2 size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function ChatSurface({
  assistant,
  onAction,
}: {
  assistant: BenriAssistantState;
  onAction: (action: AssistantAction) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const turns = assistant.activeConversation?.turns ?? [];
  const busy = Boolean(assistant.streaming);

  const scrollMarker = `${turns.length}:${assistant.streaming?.text.length ?? 0}:${assistant.streaming?.tool ?? ''}`;

  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && scrollMarker) el.scrollTop = el.scrollHeight;
  }, [scrollMarker]);

  useEffect(() => {
    if (!busy) inputRef.current?.focus();
  }, [busy]);

  async function submit(text = prompt) {
    if (!text.trim() || busy) return;
    const prev = prompt;
    setPrompt('');
    const ok = await assistant.sendMessage(text);
    if (!ok) setPrompt(prev);
  }

  return (
    <div className="assistant-chat">
      <div className="assistant-chat-log" ref={logRef} role="log" aria-label="Benri Assistant chat">
        {turns.length === 0 && !assistant.streaming ? (
          <div className="assistant-intro">
            <p>
              Ask how Benri works, set up a new project over SSH or Tailscale, connect AI providers,
              or configure GoMind and <code>benri.yaml</code>.
            </p>
            <div className="assistant-starters">
              {ASSISTANT_STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void submit(starter)}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {turns.map((turn) => (
              <TurnEntry key={turn.id} turn={turn} onAction={onAction} />
            ))}
            {assistant.streaming && (
              <StreamingTurnEntry streaming={assistant.streaming} onAction={onAction} />
            )}
          </>
        )}
      </div>

      {assistant.historyError && <p className="assistant-note">{assistant.historyError}</p>}
      {assistant.sessionOnly && !assistant.historyError && (
        <p className="assistant-note">History is kept for this session only.</p>
      )}
      {assistant.sendError && (
        <p className="assistant-error" role="alert">
          {assistant.sendError}
        </p>
      )}

      <form
        className="assistant-composer-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="assistant-composer">
          <textarea
            ref={inputRef}
            rows={2}
            aria-label="Ask Benri Assistant"
            placeholder="Ask how Benri works or ask for setup help…"
            value={prompt}
            readOnly={busy}
            onChange={(event) => {
              assistant.setSendError(null);
              setPrompt(event.target.value);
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
          <div className="assistant-composer-bar">
            <select
              aria-label="Local CLI provider"
              value={assistant.provider}
              disabled={busy}
              onChange={(event) => {
                const next = PROVIDER_KINDS.find((kind) => kind === event.target.value);
                if (next) assistant.setProvider(next);
              }}
            >
              {assistant.clis.map((cli) => (
                <option key={cli.provider} value={cli.provider}>
                  {providerLabel(cli.provider)}
                  {cli.installed && cli.loggedIn ? '' : cli.installed ? ' (sign in)' : ' (install)'}
                </option>
              ))}
            </select>

            <div className="assistant-composer-end">
              <DictationButton
                active
                disabled={busy}
                onTranscript={(text) => {
                  assistant.setSendError(null);
                  setPrompt((prev) =>
                    prev.trim().length > 0 ? `${prev.trimEnd()} ${text}` : text
                  );
                  inputRef.current?.focus();
                }}
                onError={assistant.setSendError}
              />
              {busy ? (
                <button
                  type="button"
                  className="btn btn-icon"
                  aria-label="Stop reply"
                  title="Stop"
                  onClick={assistant.cancelTurn}
                >
                  <Square size={14} />
                </button>
              ) : (
                <button
                  type="submit"
                  className="btn btn-primary btn-icon"
                  disabled={!prompt.trim()}
                  aria-label="Send message"
                  title="Send (Enter)"
                >
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}

function AssistantHeader({
  titleId,
  browsing,
  expanded,
  assistant,
  onBack,
  onBrowse,
  onNew,
  onToggleExpand,
  onClose,
}: {
  titleId: string;
  browsing: boolean;
  expanded: boolean;
  assistant: BenriAssistantState;
  onBack: () => void;
  onBrowse: () => void;
  onNew: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
}) {
  const showChatActions = !browsing && assistant.tab === 'chat';
  return (
    <header className="assistant-header">
      {browsing ? (
        <button
          type="button"
          className="btn btn-icon"
          aria-label="Back to assistant"
          title="Back"
          onClick={onBack}
        >
          <ArrowLeft size={16} />
        </button>
      ) : (
        <Sparkles size={16} aria-hidden="true" />
      )}
      <h3 id={titleId}>{browsing ? 'Assistant chats' : 'Benri Assistant'}</h3>

      {showChatActions && (
        <>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onBrowse}
            title="Assistant chat history"
          >
            <History size={13} />
            {assistant.conversations.length > 0
              ? `Chats (${assistant.conversations.length})`
              : 'Chats'}
          </button>
          <button
            type="button"
            className="btn btn-sm assistant-new-btn"
            onClick={onNew}
            disabled={Boolean(assistant.streaming)}
            title="New conversation"
          >
            <Plus size={13} />
            New
          </button>
        </>
      )}

      <button
        type="button"
        className="btn btn-icon"
        aria-label={expanded ? 'Compact width' : 'Expand assistant'}
        title={expanded ? 'Compact size' : 'Expand'}
        onClick={onToggleExpand}
      >
        {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      <button
        type="button"
        className="btn btn-icon"
        aria-label="Close Benri Assistant"
        title="Close (Esc)"
        onClick={onClose}
      >
        <X size={16} />
      </button>
    </header>
  );
}

function AssistantBody({
  assistant,
  browsing,
  onSelectChat,
  onAction,
}: {
  assistant: BenriAssistantState;
  browsing: boolean;
  onSelectChat: (id: string) => void;
  onAction: (action: AssistantAction) => void;
}) {
  if (assistant.tab === 'manual') {
    return (
      <BenriAssistantManual
        docs={assistant.docs}
        activeDoc={assistant.activeDoc}
        loading={assistant.docLoading}
        onSelectDoc={(file) => void assistant.loadManualDoc(file)}
      />
    );
  }
  if (browsing) {
    return (
      <HistoryList
        conversations={assistant.conversations}
        selectedId={assistant.selectedChatId}
        disabled={Boolean(assistant.streaming)}
        onSelect={onSelectChat}
        onDelete={(id) => void assistant.deleteConversation(id)}
      />
    );
  }
  const selectedReady = Boolean(
    assistant.selectedCli?.installed && assistant.selectedCli?.loggedIn
  );
  if (assistant.setupRun || !selectedReady) {
    return (
      <BenriAssistantSetup
        clis={assistant.clis}
        loading={assistant.statusLoading}
        setupRun={assistant.setupRun}
        onInstall={(target) => void assistant.startInstall(target)}
        onLogin={(target) => void assistant.startLogin(target)}
        onUseProvider={(target) => assistant.setProvider(target)}
        onSubmitCode={assistant.submitLoginCode}
        onCancelSetup={assistant.cancelSetup}
        onRefresh={() => void assistant.refreshStatus()}
        onOpenManual={() => assistant.setTab('manual')}
      />
    );
  }
  return <ChatSurface assistant={assistant} onAction={onAction} />;
}

export function BenriAssistant({ open, viewContext, onClose, onAction }: OverlayProps) {
  const [expanded, setExpanded] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const titleId = useId();
  const assistant = useBenriAssistant(open, viewContext);

  if (!open) return null;

  function handleAction(action: AssistantAction) {
    if (action.kind === 'open_manual') {
      assistant.openManualDoc(action.file);
      return;
    }
    onAction(action);
  }

  return (
    <dialog
      className={`benri-assistant ${expanded ? 'expanded' : ''}`}
      open
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (browsing) setBrowsing(false);
          else onClose();
        }
      }}
    >
      <AssistantHeader
        titleId={titleId}
        browsing={browsing}
        expanded={expanded}
        assistant={assistant}
        onBack={() => setBrowsing(false)}
        onBrowse={() => setBrowsing(true)}
        onNew={() => {
          assistant.setSelectedChatId(null);
          assistant.setSendError(null);
          setBrowsing(false);
        }}
        onToggleExpand={() => setExpanded((prev) => !prev)}
        onClose={onClose}
      />

      <div className="assistant-tabs" role="tablist" aria-label="Benri Assistant view">
        <button
          type="button"
          role="tab"
          aria-selected={assistant.tab === 'chat'}
          className={assistant.tab === 'chat' ? 'active' : ''}
          onClick={() => {
            assistant.setTab('chat');
            setBrowsing(false);
          }}
        >
          <MessageSquare size={13} aria-hidden="true" />
          Assistant
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={assistant.tab === 'manual'}
          className={assistant.tab === 'manual' ? 'active' : ''}
          onClick={() => {
            assistant.setTab('manual');
            setBrowsing(false);
          }}
        >
          <BookOpen size={13} aria-hidden="true" />
          Manual
        </button>
      </div>

      <AssistantBody
        assistant={assistant}
        browsing={browsing}
        onSelectChat={(id) => {
          assistant.setSelectedChatId(id);
          setBrowsing(false);
        }}
        onAction={handleAction}
      />
    </dialog>
  );
}
