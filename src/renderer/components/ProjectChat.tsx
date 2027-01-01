import {
  ArrowLeft,
  ArrowUp,
  Bot,
  Brain,
  FolderGit2,
  History,
  LoaderCircle,
  Maximize2,
  MessageCircle,
  Minimize2,
  Plug,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AgentChatStats,
  type AgentInfo,
  type AgentState,
  type AgentTranscriptEntry,
  type ClaudeUsageLimit,
  type GomindAuthStatus,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectSnapshot,
  type ProviderKind,
  providerLabel,
} from '../../shared/types';
import { AgentEfforts } from '../use-agent-efforts';
import { readAgentChoice, rememberAgentChoice } from '../workspace-preferences';
import { type ChatAction, type ChatDraft, emptyDraft, updateDraft } from './chat-draft';
import { DictationButton } from './DictationButton';
import { ProviderIcon } from './ProviderIcon';
import { useInspectorStream } from './use-inspector-stream';
import {
  defaultProviderAccountId,
  isLaunchAccountValid,
  providerAccountOptions,
  useLaunchAccounts,
} from './use-launch-accounts';
import './project-chat.css';

const AgentChat = lazy(() =>
  import('./AgentChat').then((module) => ({ default: module.AgentChat }))
);

interface Props {
  project: ProjectConfig;
  snapshot: ProjectSnapshot | null;
  gomindStatus?: GomindAuthStatus;
  tasksConfigured: boolean;
  hidden: boolean;
  onManageAccounts: () => void;
  onManageRelay: () => void;
}

const STARTER_PROMPTS = [
  'List all workspaces and tasks without a workspace',
  'Create a new task in GoMind',
  'Clean up finished workspaces',
];

function providerForAgent(agent: AgentInfo): ProviderKind | null {
  const lower = agent.agentType?.toLowerCase();
  return PROVIDER_KINDS.find((kind) => kind === lower) ?? null;
}

function ActiveProjectChatBody({
  project,
  agent,
  active,
  tasksConfigured,
  draft,
  onDraft,
}: {
  project: ProjectConfig;
  agent: AgentInfo;
  active: boolean;
  tasksConfigured: boolean;
  draft: ChatDraft;
  onDraft: (action: ChatAction) => void;
}) {
  const projectId = project.id;
  const [live, setLive] = useState(true);
  const [entries, setEntries] = useState<AgentTranscriptEntry[]>([]);
  const [agentLiveState, setAgentLiveState] = useState<AgentState | null>(null);
  const [turnId, setTurnId] = useState<string>();
  const [chat, setChat] = useState<AgentChatStats | null>(null);
  const [usageLimit, setUsageLimit] = useState<ClaudeUsageLimit | null>(null);
  const [providerSessionId, setProviderSessionId] = useState<string | null>(null);
  const [agentReadOnly, setAgentReadOnly] = useState<boolean | undefined>(undefined);
  const [limited, setLimited] = useState(false);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const prevStateRef = useRef<AgentState>(agent.state);

  const request = useMemo(
    () =>
      agent.sessionId ? { kind: 'agent' as const, projectId, sessionId: agent.sessionId } : null,
    [projectId, agent.sessionId]
  );

  const updateAgentState = (next: AgentState) => {
    const finished = prevStateRef.current === 'working' && next === 'done';
    prevStateRef.current = next;
    setAgentLiveState(next);
    if (tasksConfigured && finished) {
      void window.benri.syncProjectTasks(projectId).catch(() => {});
    }
  };

  const { subId, loading, error, source, updatedAt } = useInspectorStream(
    request,
    active && live,
    (ev) => {
      if (ev.entries) {
        setEntries(ev.entries);
        onDraft({ type: 'transcript', entries: ev.entries });
      }
      if (ev.agentState) updateAgentState(ev.agentState);
      if (ev.claudeUsageLimit !== undefined) setUsageLimit(ev.claudeUsageLimit);
      setTurnId(ev.turnId);
      if (ev.chat !== undefined) setChat(ev.chat);
      if (ev.providerSessionId !== undefined) setProviderSessionId(ev.providerSessionId);
      if (typeof ev.readOnly === 'boolean') setAgentReadOnly(ev.readOnly);
      if (typeof ev.limited === 'boolean') setLimited(ev.limited);
    }
  );

  const provider = providerForAgent(agent);
  const selectedAccountId = provider ? project[`${provider}AccountId`]?.trim() : undefined;

  return (
    <>
      <div className="project-chat-subbar">
        {provider ? <ProviderIcon provider={provider} /> : <Bot size={14} />}
        <span className="project-chat-subbar-title" title={agent.title ?? undefined}>
          {agent.title || 'Project chat'}
        </span>
        <div className="project-chat-subbar-actions" ref={setActionsHost} />
      </div>
      <div className="project-chat-body">
        <Suspense fallback={<output className="project-chat-history-empty">Loading chat…</output>}>
          <AgentChat
            projectId={projectId}
            agent={agent}
            accountId={selectedAccountId || agent.accountId || undefined}
            active={active}
            actionsHost={actionsHost}
            state={agentLiveState ?? agent.state}
            turnId={turnId}
            chat={chat}
            usageLimit={usageLimit}
            providerSessionId={providerSessionId ?? agent.providerSessionId}
            readOnly={agent.readOnly || agentReadOnly}
            entries={entries}
            loading={loading || (live && !subId && !error)}
            limited={limited}
            live={live}
            onToggleLive={() => setLive((prev) => !prev)}
            error={error}
            source={source}
            updatedAt={updatedAt}
            draft={draft}
            onDraft={onDraft}
          />
        </Suspense>
      </div>
    </>
  );
}

function ProjectChatHistoryList({
  chats,
  selectedId,
  closingId,
  onSelect,
  onCloseChat,
}: {
  chats: AgentInfo[];
  selectedId: string | null;
  closingId: string | null;
  onSelect: (sessionId: string) => void;
  onCloseChat: (sessionId: string) => void;
}) {
  if (chats.length === 0) {
    return (
      <div className="project-chat-history-empty">
        No active project chats yet. Start one to query GoMind MCP or manage workspaces.
      </div>
    );
  }
  return (
    <div className="project-chat-history">
      {chats.map((chat) => {
        const sid = chat.sessionId;
        if (!sid) return null;
        const provider = providerForAgent(chat);
        const busy = closingId === sid;
        return (
          <div
            key={sid}
            className={`project-chat-history-row ${selectedId === sid ? 'selected' : ''}`}
          >
            <button
              type="button"
              className="project-chat-history-main"
              onClick={() => onSelect(sid)}
            >
              {provider ? <ProviderIcon provider={provider} /> : <Bot size={15} />}
              <span className="project-chat-history-text">
                <span className="project-chat-history-title">{chat.title || 'Project chat'}</span>
                <span className="project-chat-history-meta">
                  {chat.state}
                  {chat.lastReply ? ` · ${chat.lastReply}` : ''}
                </span>
              </span>
            </button>
            {chat.owned && (
              <button
                type="button"
                className="btn btn-icon btn-sm"
                aria-label={`Archive ${chat.title || 'project chat'}`}
                title="Archive chat"
                disabled={busy}
                onClick={() => onCloseChat(sid)}
              >
                {busy ? <LoaderCircle size={13} className="spin" /> : <Trash2 size={13} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ProjectChatIntro({
  gomindConnected,
  projectChatSupported,
  relayConnected,
  needsAccount,
  onSelectPrompt,
  onManageAccounts,
  onManageRelay,
}: {
  gomindConnected: boolean;
  projectChatSupported: boolean;
  relayConnected: boolean;
  needsAccount: boolean;
  onSelectPrompt: (prompt: string) => void;
  onManageAccounts: () => void;
  onManageRelay: () => void;
}) {
  return (
    <div className="project-chat-intro">
      <p>
        Ask quick project questions, query or create GoMind tasks, and create or remove workspaces
        directly from chat.
      </p>
      <div className="project-chat-caps">
        <span className={`project-chat-cap ${gomindConnected ? 'active' : ''}`}>
          <Brain size={12} />
          {gomindConnected ? 'GoMind MCP connected' : 'GoMind MCP not signed in'}
        </span>
        <span className={`project-chat-cap ${projectChatSupported ? 'active' : ''}`}>
          <FolderGit2 size={12} />
          Workspace tools
        </span>
        <span className="project-chat-cap">
          <Plug size={12} />
          Account MCPs
        </span>
      </div>
      {relayConnected && !projectChatSupported && (
        <p className="project-chat-warn" role="status">
          Update the server relay to attach Benri workspace MCP tools.{' '}
          <button type="button" className="btn btn-sm" onClick={onManageRelay}>
            Relay settings
          </button>
        </p>
      )}
      {needsAccount && (
        <p className="project-chat-warn" role="status">
          Sign in to a provider account first.{' '}
          <button type="button" className="btn btn-sm" onClick={onManageAccounts}>
            AI providers
          </button>
        </p>
      )}
      <div className="project-chat-prompts">
        {STARTER_PROMPTS.map((suggestion) => (
          <button
            key={suggestion}
            type="button"
            className="btn btn-sm"
            onClick={() => onSelectPrompt(suggestion)}
          >
            {suggestion}
          </button>
        ))}
      </div>
    </div>
  );
}

function submitOnPlainEnter(event: React.KeyboardEvent<HTMLTextAreaElement>) {
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  )
    return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.form?.requestSubmit();
}

function NewProjectChatComposer({
  project,
  relayConnected,
  projectChatSupported,
  gomindConnected,
  onStarted,
  onManageAccounts,
  onManageRelay,
}: {
  project: ProjectConfig;
  relayConnected: boolean;
  projectChatSupported: boolean;
  gomindConnected: boolean;
  onStarted: (agent: AgentInfo) => void;
  onManageAccounts: () => void;
  onManageRelay: () => void;
}) {
  const choiceKey = `project-chat:${project.id}`;
  const efforts = useContext(AgentEfforts);
  const [savedChoice] = useState(() => readAgentChoice(choiceKey));
  const [provider, setProvider] = useState<ProviderKind>(savedChoice?.agent ?? 'claude');
  const [selectedAccount, setSelectedAccount] = useState(savedChoice?.accountId ?? '');
  const [accountTouched, setAccountTouched] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const accountsState = useLaunchAccounts(project.id, relayConnected, true);
  const accountOptions = providerAccountOptions(project, provider, accountsState);
  const accountId =
    selectedAccount ||
    (project.sharedRelay ? defaultProviderAccountId(project, provider, accountOptions) : '');
  const accountValid = isLaunchAccountValid(accountId, accountOptions);

  useEffect(() => {
    if (!accountsState.loaded || accountTouched || !selectedAccount) return;
    if (!accountOptions.some((option) => option.id === selectedAccount)) {
      setSelectedAccount('');
    }
  }, [accountsState.loaded, accountTouched, selectedAccount, accountOptions]);

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  const canSend =
    !submitting &&
    relayConnected &&
    (!project.sharedRelay || Boolean(accountId)) &&
    accountValid &&
    prompt.trim().length > 0;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    setSubmitting(true);
    setError(null);
    try {
      const launch = window.benri.startProjectChat({
        projectId: project.id,
        agent: provider,
        reasoningEffort: efforts[provider],
        prompt: prompt.trim(),
        accountId: accountId || undefined,
      });
      const res = await rememberAgentChoice(
        choiceKey,
        { agent: provider, accountId: accountId || undefined },
        launch
      );
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.surface === 'chat') {
        setPrompt('');
        onStarted(res.agent);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <ProjectChatIntro
        gomindConnected={gomindConnected}
        projectChatSupported={projectChatSupported}
        relayConnected={relayConnected}
        needsAccount={Boolean(
          project.sharedRelay && accountsState.loaded && accountOptions.length === 0
        )}
        onSelectPrompt={(suggestion) => {
          setPrompt(suggestion);
          inputRef.current?.focus();
        }}
        onManageAccounts={onManageAccounts}
        onManageRelay={onManageRelay}
      />
      <form className="project-chat-start" onSubmit={(event) => void handleSubmit(event)}>
        {!relayConnected && (
          <p className="project-chat-warn" role="status">
            Reconnect the server relay to start a project chat.
          </p>
        )}
        {error && (
          <p className="project-chat-warn" role="alert">
            {error}
          </p>
        )}
        <div className="project-chat-composer">
          <textarea
            ref={inputRef}
            rows={2}
            aria-label={`Message ${project.name} project chat`}
            placeholder="Ask GoMind, create a task, or create/delete a workspace…"
            value={prompt}
            readOnly={submitting}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={submitOnPlainEnter}
          />
          <div className="project-chat-controls">
            <div className="project-chat-selects">
              <select
                aria-label="Project chat provider"
                value={provider}
                disabled={submitting}
                onChange={(event) => {
                  const next = PROVIDER_KINDS.find((k) => k === event.target.value);
                  if (!next) return;
                  setProvider(next);
                  setSelectedAccount('');
                  setAccountTouched(true);
                }}
              >
                {PROVIDER_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {providerLabel(kind)}
                  </option>
                ))}
              </select>
              <select
                aria-label="Project chat account"
                value={accountId}
                disabled={submitting}
                onChange={(event) => {
                  setSelectedAccount(event.target.value);
                  setAccountTouched(true);
                }}
              >
                {project.sharedRelay ? (
                  accountOptions.length === 0 && <option value="">No account</option>
                ) : (
                  <option value="">Server default</option>
                )}
                {accountOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
                {accountId && !accountValid && (
                  <option value={accountId} disabled>
                    {accountsState.loaded ? 'Account unavailable' : 'Loading…'}
                  </option>
                )}
              </select>
            </div>
            <div className="project-chat-actions-end">
              <DictationButton
                active={relayConnected}
                disabled={!relayConnected || submitting}
                onTranscript={(text) => {
                  setError(null);
                  setPrompt((prev) =>
                    prev.trim().length > 0 ? `${prev.trimEnd()} ${text}` : text
                  );
                  inputRef.current?.focus();
                }}
                onError={setError}
              />
              <button
                type="submit"
                className="btn btn-primary btn-icon"
                disabled={!canSend}
                aria-label="Start project chat"
                title="Send (Enter)"
              >
                {submitting ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={17} />}
              </button>
            </div>
          </div>
        </div>
      </form>
    </>
  );
}

function ProjectChatHeader({
  titleId,
  projectName,
  browsing,
  expanded,
  chatCount,
  onBack,
  onBrowse,
  onNew,
  onToggleExpand,
  onClose,
}: {
  titleId: string;
  projectName: string;
  browsing: boolean;
  expanded: boolean;
  chatCount: number;
  onBack: () => void;
  onBrowse: () => void;
  onNew: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
}) {
  return (
    <header>
      {browsing ? (
        <button
          type="button"
          className="btn btn-icon"
          title="Back to chat"
          aria-label="Back to chat"
          onClick={onBack}
        >
          <ArrowLeft size={16} />
        </button>
      ) : (
        <MessageCircle size={17} />
      )}
      <h3 id={titleId}>
        {browsing ? 'Project chats' : 'Project chat'} <span>{projectName}</span>
      </h3>
      {!browsing && (
        <button
          type="button"
          className="btn btn-sm"
          title="Project chat history"
          onClick={onBrowse}
        >
          <History size={14} />
          {chatCount > 0 ? `Chats (${chatCount})` : 'Chats'}
        </button>
      )}
      <button
        type="button"
        className="btn btn-sm project-chat-new"
        title="New project chat"
        aria-label="New project chat"
        onClick={onNew}
      >
        <Plus size={14} /> New
      </button>
      <button
        type="button"
        className="btn btn-icon"
        aria-label={expanded ? 'Compact size' : 'Expand project chat'}
        title={expanded ? 'Compact size' : 'Expand'}
        onClick={onToggleExpand}
      >
        {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      <button
        type="button"
        className="btn btn-icon"
        aria-label="Close project chat"
        title="Close (Esc)"
        onClick={onClose}
      >
        <X size={17} />
      </button>
    </header>
  );
}

export function ProjectChat({
  project,
  snapshot,
  gomindStatus,
  tasksConfigured,
  hidden,
  onManageAccounts,
  onManageRelay,
}: Props) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [startedAgent, setStartedAgent] = useState<AgentInfo | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const titleId = useId();

  const snapshotChats = useMemo(
    () => (snapshot?.projectChats ?? []).filter((chat) => !chat.archived && chat.sessionId),
    [snapshot?.projectChats]
  );

  const chats = useMemo(() => {
    if (
      startedAgent?.sessionId &&
      !snapshotChats.some((chat) => chat.sessionId === startedAgent.sessionId)
    ) {
      return [startedAgent, ...snapshotChats];
    }
    return snapshotChats;
  }, [snapshotChats, startedAgent]);

  const activeAgent = useMemo(
    () => (selectedId ? (chats.find((chat) => chat.sessionId === selectedId) ?? null) : null),
    [chats, selectedId]
  );

  const workingCount = chats.filter((chat) => chat.state === 'working').length;
  const relayConnected = snapshot?.relay?.state === 'connected';
  const projectChatSupported = snapshot?.relay?.projectChat !== false;
  const gomindConnected = Boolean(gomindStatus?.connected);

  useLayoutEffect(() => {
    if (!open && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  function closeDrawer() {
    restoreFocusRef.current = true;
    setOpen(false);
  }

  function updateChatDraft(sessionId: string, action: ChatAction) {
    setDrafts((prev) => {
      const current = prev[sessionId] ?? emptyDraft;
      const next = updateDraft(current, action);
      return current === next ? prev : { ...prev, [sessionId]: next };
    });
  }

  async function archiveChat(sessionId: string) {
    setClosingId(sessionId);
    try {
      const res = await window.benri.closeAgent(project.id, sessionId, true);
      if (res.ok) {
        if (startedAgent?.sessionId === sessionId) setStartedAgent(null);
        if (selectedId === sessionId) setSelectedId(null);
      }
    } finally {
      setClosingId(null);
    }
  }

  if (hidden) return null;

  if (!open) {
    const activity = workingCount > 0 ? ` (${workingCount} working)` : '';
    return (
      <button
        type="button"
        className="btn btn-primary project-chat-trigger"
        aria-label={`Project chat${activity}`}
        aria-haspopup="dialog"
        ref={triggerRef}
        onClick={() => {
          if (!selectedId && chats.length > 0 && chats[0].sessionId) {
            setSelectedId(chats[0].sessionId);
          }
          setOpen(true);
        }}
        title={`Open project chat for ${project.name}${activity}`}
      >
        {workingCount > 0 ? (
          <LoaderCircle size={17} className="spin" />
        ) : (
          <MessageCircle size={17} />
        )}
      </button>
    );
  }

  return (
    <dialog
      className={`project-chat ${expanded ? 'expanded' : ''}`}
      open
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (event.currentTarget.querySelector(':popover-open')) return;
          if (browsing) setBrowsing(false);
          else closeDrawer();
        }
      }}
    >
      <ProjectChatHeader
        titleId={titleId}
        projectName={project.name}
        browsing={browsing}
        expanded={expanded}
        chatCount={chats.length}
        onBack={() => setBrowsing(false)}
        onBrowse={() => setBrowsing(true)}
        onNew={() => {
          setSelectedId(null);
          setBrowsing(false);
        }}
        onToggleExpand={() => setExpanded((prev) => !prev)}
        onClose={closeDrawer}
      />

      {browsing ? (
        <ProjectChatHistoryList
          chats={chats}
          selectedId={selectedId}
          closingId={closingId}
          onSelect={(sid) => {
            setSelectedId(sid);
            setBrowsing(false);
          }}
          onCloseChat={(sid) => void archiveChat(sid)}
        />
      ) : activeAgent?.sessionId ? (
        <ActiveProjectChatBody
          key={activeAgent.sessionId}
          project={project}
          agent={activeAgent}
          active={open && !hidden}
          tasksConfigured={tasksConfigured}
          draft={drafts[activeAgent.sessionId] ?? emptyDraft}
          onDraft={(action) => {
            if (activeAgent.sessionId) updateChatDraft(activeAgent.sessionId, action);
          }}
        />
      ) : (
        <NewProjectChatComposer
          project={project}
          relayConnected={relayConnected}
          projectChatSupported={projectChatSupported}
          gomindConnected={gomindConnected}
          onStarted={(agent) => {
            setStartedAgent(agent);
            setSelectedId(agent.sessionId);
          }}
          onManageAccounts={onManageAccounts}
          onManageRelay={onManageRelay}
        />
      )}
    </dialog>
  );
}
