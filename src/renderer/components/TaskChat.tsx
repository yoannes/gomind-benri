import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  History,
  LoaderCircle,
  MessageCircle,
  Plus,
  Settings,
  X,
} from 'lucide-react';
import {
  lazy,
  memo,
  type RefObject,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type TaskChatTurn as Turn,
  taskChatHistoryLimit,
  taskMessageLimit,
} from '../../shared/task-chat';
import {
  type GomindTaskInfo,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProviderKind,
  providerLabel,
} from '../../shared/types';
import { ProviderIcon } from './ProviderIcon';
import { TaskChatHistory } from './TaskChatHistory';
import { useTaskChat } from './use-task-chat';
import './agent-chat.css';
import './task-chat.css';

const ChatText = lazy(() => import('./ChatText').then((module) => ({ default: module.ChatText })));

interface Props {
  scope: string;
  project: ProjectConfig;
  workspaceId?: string;
  task: GomindTaskInfo;
  connected: boolean;
  onManageAccounts: () => void;
}

const Conversation = memo(function Conversation({
  turns,
  pending,
  provider,
}: {
  turns: Turn[];
  pending: string | null;
  provider?: ProviderKind;
}) {
  const latest = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  useLayoutEffect(() => {
    const turn = latest.current;
    const log = turn?.parentElement;
    if (!turn || !log || (!pending && !last)) return;
    // Show the start of a long answer and follow shorter replies through resizes.
    // Don't pull the reader back down after they scroll up to a previous turn.
    let following = true;
    const reveal = () => {
      if (following) turn.scrollIntoView({ block: 'start' });
    };
    const onScroll = () => {
      following = log.scrollHeight - log.clientHeight - log.scrollTop < 32;
    };
    reveal();
    log.addEventListener('scroll', onScroll);
    const observer = new ResizeObserver(reveal);
    observer.observe(log);
    observer.observe(turn);
    return () => {
      log.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [pending, last]);

  return (
    <div className="chat-log task-chat-log" role="log" aria-label="Task conversation">
      {turns.map((turn) => (
        <div key={turn.id} ref={turn === last && !pending ? latest : undefined}>
          <div className="chat-bubble">{turn.question}</div>
          <div className="task-chat-author">
            <ProviderIcon provider={turn.provider} />
            {providerLabel(turn.provider)}
          </div>
          <div className="chat-markdown">
            <Suspense fallback={<span role="status">Loading reply…</span>}>
              <ChatText text={turn.reply} markdown />
            </Suspense>
          </div>
        </div>
      ))}
      {pending && provider && (
        <div ref={latest}>
          <div className="chat-bubble">{pending}</div>
          <div className="chat-progress" role="status">
            <LoaderCircle size={14} className="spin" />
            {providerLabel(provider)} is thinking…
          </div>
        </div>
      )}
    </div>
  );
});

function AgentSwitchNotice({ turns, provider }: { turns: Turn[]; provider: ProviderKind }) {
  const previous = turns.at(-1);
  if (!previous || previous.provider === provider) return null;
  const count = Math.min(turns.length, taskChatHistoryLimit);
  return (
    <div className="task-chat-handoff" role="status">
      <History size={14} />
      When you send, {providerLabel(provider)} will see the last{' '}
      {count === 1 ? 'exchange' : `${count} exchanges`}.
    </div>
  );
}

function AgentPicker({
  project,
  provider,
  pending,
  hasDraft,
  onChange,
  onManageAccounts,
}: Pick<Props, 'project' | 'onManageAccounts'> & {
  provider: ProviderKind;
  pending: boolean;
  hasDraft: boolean;
  onChange: (provider: ProviderKind) => void;
}) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="btn btn-sm task-chat-agent"
        popoverTarget={id}
        aria-label={`Task chat agent, ${providerLabel(provider)}`}
        title={pending ? 'Wait for the reply to switch agents' : 'Choose agent'}
        disabled={pending}
      >
        <ProviderIcon provider={provider} />
        {providerLabel(provider)}
        <ChevronDown size={14} />
      </button>
      <section id={id} popover="auto" className="task-chat-agents" aria-label="Choose agent">
        {PROVIDER_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-pressed={kind === provider}
            title={project[`${kind}AccountLabel`]}
            disabled={pending || !project[`${kind}AccountId`]}
            onClick={() => onChange(kind)}
          >
            <ProviderIcon provider={kind} />
            {providerLabel(kind)}
            {kind === provider && <Check className="task-chat-choice-status" size={15} />}
            {!project[`${kind}AccountId`] && (
              <span className="task-chat-choice-status">Not set up</span>
            )}
          </button>
        ))}
        <hr />
        <button
          type="button"
          popoverTarget={id}
          popoverTargetAction="hide"
          aria-describedby={hasDraft ? `${id}-notice` : undefined}
          onClick={onManageAccounts}
        >
          <Settings size={15} />
          Manage AI providers
        </button>
        {hasDraft && <small id={`${id}-notice`}>Saving settings clears unsent drafts.</small>}
      </section>
    </>
  );
}

function TaskChatTrigger({
  ref,
  task,
  workspaceId,
  pending,
  onOpen,
}: Pick<Props, 'task' | 'workspaceId'> & {
  ref: RefObject<HTMLButtonElement | null>;
  pending: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="btn btn-primary task-chat-trigger"
      aria-label={workspaceId ? 'Ask agent' : undefined}
      aria-haspopup="dialog"
      ref={ref}
      onClick={onOpen}
      title={`Ask an agent about ${task.id}`}
    >
      {pending ? <LoaderCircle size={17} className="spin" /> : <MessageCircle size={17} />}
      {!workspaceId && <span>Task chat · {task.id}</span>}
    </button>
  );
}

export function TaskChat({
  project,
  workspaceId,
  task,
  scope,
  connected,
  onManageAccounts,
}: Props) {
  const chat = useTaskChat(
    project,
    workspaceId === undefined ? { taskSubject: task.subject } : { workspaceId },
    scope
  );
  const { pending, deleting, loaded } = chat;
  const [open, setOpen] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const titleId = useId();

  useLayoutEffect(() => {
    if (!open) {
      if (restoreFocus.current) trigger.current?.focus();
    } else if (browsing && !deleting) {
      back.current?.focus();
    } else if (loaded) {
      (input.current ?? close.current)?.focus();
    } else {
      close.current?.focus();
    }
  }, [open, loaded, browsing, deleting]);

  function minimize() {
    restoreFocus.current = true;
    setOpen(false);
  }

  function select(id: string | null) {
    chat.select(id);
    setBrowsing(false);
    input.current?.focus();
  }

  if (!open) {
    return (
      <TaskChatTrigger
        ref={trigger}
        task={task}
        workspaceId={workspaceId}
        pending={!!pending}
        onOpen={() => setOpen(true)}
      />
    );
  }

  return (
    <dialog
      className="task-chat"
      open
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (event.currentTarget.querySelector(':popover-open')) return;
          if (browsing) {
            if (!deleting) select(chat.selectedId);
          } else minimize();
        }
      }}
    >
      <header>
        {browsing ? (
          <button
            type="button"
            className="btn btn-icon"
            title="Back to chat"
            aria-label="Back to chat"
            ref={back}
            disabled={deleting}
            onClick={() => select(chat.selectedId)}
          >
            <ArrowLeft size={16} />
          </button>
        ) : (
          <MessageCircle size={17} />
        )}
        <h3 id={titleId}>
          {browsing ? 'Chat history' : 'Task chat'} <span className="mono">{task.id}</span>
        </h3>
        {!browsing && (
          <button
            type="button"
            className="btn btn-sm"
            title="Chat history"
            disabled={!loaded || !!pending}
            onClick={() => {
              chat.select(chat.selectedId);
              setBrowsing(true);
            }}
          >
            <History size={14} /> History
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm task-chat-new"
          title="New conversation"
          aria-label="New conversation"
          disabled={!loaded || !!pending || deleting}
          onClick={() => select(null)}
        >
          <Plus size={14} /> New
        </button>
        <button
          type="button"
          className="btn btn-icon"
          aria-label="Close task chat"
          title="Close (Esc)"
          ref={close}
          onClick={minimize}
        >
          <X size={17} />
        </button>
      </header>
      {chat.sessionOnly && (
        <p className="task-chat-warning" role="status">
          Couldn’t save securely. Recent changes will be lost when you quit Benri.
        </p>
      )}
      {!loaded && (
        <div className="task-chat-empty">
          {chat.loadError ? (
            <>
              <span role="alert">{chat.loadError}</span>
              <button type="button" className="btn btn-sm" onClick={chat.load}>
                Retry
              </button>
            </>
          ) : (
            <span role="status">Loading chat history…</span>
          )}
        </div>
      )}
      {browsing && (
        <TaskChatHistory
          conversations={chat.conversations}
          selectedId={chat.selectedId}
          onSelect={select}
          onRemove={chat.remove}
          deleting={deleting}
        />
      )}
      {loaded && !browsing && (
        <Discussion
          chat={chat}
          task={task}
          workspaceId={workspaceId}
          project={project}
          connected={connected}
          input={input}
          onManageAccounts={onManageAccounts}
        />
      )}
      {browsing && chat.error && (
        <p className="task-chat-warning" role="alert">
          {chat.error}
        </p>
      )}
    </dialog>
  );
}

function Discussion({
  chat,
  input,
  project,
  task,
  workspaceId,
  connected,
  onManageAccounts,
}: Pick<Props, 'project' | 'task' | 'workspaceId' | 'connected' | 'onManageAccounts'> & {
  chat: ReturnType<typeof useTaskChat>;
  input: RefObject<HTMLTextAreaElement | null>;
}) {
  const { provider, pendingProvider, draft, turns, pending } = chat;
  const ready = connected && !pending && !!draft.trim();
  return (
    <>
      {(turns.length > 0 || pending) && (
        <Conversation turns={turns} pending={pending} provider={pendingProvider} />
      )}
      {!turns.length && !pending && (
        <div className="task-chat-intro">
          <strong>{task.title}</strong>
          {provider && (
            <>
              <p>
                {workspaceId
                  ? 'The agent gets this task’s details, recent comments and available Git changes.'
                  : 'The agent gets this task’s details and recent comments. You can chat before creating a workspace.'}
              </p>
              <div className="task-chat-prompts">
                {['What’s the latest?', 'What’s left to verify?'].map((prompt) => (
                  <button
                    type="button"
                    className="btn btn-sm"
                    key={prompt}
                    onClick={() => {
                      chat.setDraft(prompt);
                      input.current?.focus();
                    }}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {!provider && (
        <div className="task-chat-intro">
          <p>Select and save a project account to chat with an agent.</p>
          <button type="button" className="btn" onClick={onManageAccounts}>
            Open AI providers
          </button>
        </div>
      )}
      {chat.error && (
        <p className="task-chat-warning" role="alert">
          {chat.error}
        </p>
      )}
      {provider && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            input.current?.focus();
            void chat.send();
          }}
        >
          {!connected && <p role="status">Reconnect the project relay to send a question.</p>}
          {!pending && <AgentSwitchNotice turns={turns} provider={provider} />}
          <div className="task-chat-composer">
            <textarea
              ref={input}
              rows={2}
              aria-label={`Ask about ${task.id}`}
              placeholder={`Ask about ${task.id}…`}
              value={pending ? '' : draft}
              maxLength={taskMessageLimit}
              readOnly={!!pending}
              onChange={(event) => chat.setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter' ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                )
                  return;
                event.preventDefault();
                if (!event.repeat) event.currentTarget.form?.requestSubmit();
              }}
            />
            <div className="task-chat-controls">
              <AgentPicker
                project={project}
                provider={provider}
                pending={!!pending}
                hasDraft={chat.hasDraft}
                onChange={(next) => {
                  chat.setProvider(next);
                  input.current?.focus();
                }}
                onManageAccounts={onManageAccounts}
              />
              <button
                type="submit"
                className="btn btn-primary btn-icon"
                disabled={!ready}
                aria-label="Send question"
                title="Send (Enter)"
              >
                <ArrowUp size={17} />
              </button>
            </div>
          </div>
        </form>
      )}
    </>
  );
}
