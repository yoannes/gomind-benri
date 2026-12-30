import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AssistantManualContent,
  AssistantManualDoc,
  AssistantSetupEvent,
  AssistantStatusResult,
  AssistantViewContext,
  LocalCliStatus,
} from '../../shared/assistant';
import type { TaskChatConversation } from '../../shared/task-chat';
import type { ProviderKind } from '../../shared/types';

export type AssistantTab = 'chat' | 'manual';

export interface SetupRunState {
  runId: string;
  kind: 'install' | 'login';
  provider: ProviderKind;
  phase: 'running' | 'completed' | 'error';
  output: string;
  authUrl: string;
  deviceCode: string;
  needsCodeInput: boolean;
  error: string;
}

export interface StreamingTurnState {
  turnId: string;
  question: string;
  provider: ProviderKind;
  text: string;
  tool: string | null;
}

export const ASSISTANT_STARTER_PROMPTS = [
  'How does Benri work?',
  'Help me add a new project',
  'How do I connect GoMind and set up benri.yaml?',
  'Help me add AI provider accounts',
];

function preferredProvider(clis: LocalCliStatus[], current: ProviderKind): ProviderKind {
  const readyCurrent = clis.find(
    (cli) => cli.provider === current && cli.installed && cli.loggedIn
  );
  if (readyCurrent) return readyCurrent.provider;
  const anyReady = clis.find((cli) => cli.installed && cli.loggedIn);
  if (anyReady) return anyReady.provider;
  const anyInstalled = clis.find((cli) => cli.installed);
  if (anyInstalled) return anyInstalled.provider;
  return current;
}

function applySetupEvent(
  prev: SetupRunState | null,
  ev: AssistantSetupEvent
): SetupRunState | null {
  if (!prev || prev.runId !== ev.runId) return prev;
  const next: SetupRunState = {
    ...prev,
    output: ev.chunk ? (prev.output + ev.chunk).slice(-12000) : prev.output,
    authUrl: ev.authUrl || prev.authUrl,
    deviceCode: ev.deviceCode || prev.deviceCode,
    needsCodeInput: ev.needsCodeInput ? true : prev.needsCodeInput,
  };
  if (ev.event === 'completed') return { ...next, phase: 'completed', error: '' };
  if (ev.event === 'error') {
    return { ...next, phase: 'error', error: ev.error || 'Operation failed.' };
  }
  if (ev.event === 'cancelled') return null;
  return next;
}

export function useBenriAssistant(open: boolean, viewContext: AssistantViewContext) {
  const [tab, setTab] = useState<AssistantTab>('chat');
  const [status, setStatus] = useState<AssistantStatusResult | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [provider, setProvider] = useState<ProviderKind>('claude');
  const [conversations, setConversations] = useState<TaskChatConversation[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [sessionOnly, setSessionOnly] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState<StreamingTurnState | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [setupRun, setSetupRun] = useState<SetupRunState | null>(null);
  const [docs, setDocs] = useState<AssistantManualDoc[]>([]);
  const [activeDoc, setActiveDoc] = useState<AssistantManualContent | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const loadedRef = useRef(false);
  const activeTurnRef = useRef<string | null>(null);
  const activeSetupRef = useRef<string | null>(null);
  const docRequestRef = useRef(0);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const next = await window.benri.getAssistantStatus();
      setStatus(next);
      setProvider((current) => preferredProvider(next.clis, current));
      return next;
    } catch {
      return null;
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const loadManualDoc = useCallback(async (file: string) => {
    const reqId = ++docRequestRef.current;
    setDocLoading(true);
    try {
      const content = await window.benri.readAssistantDoc(file);
      if (docRequestRef.current === reqId && content) setActiveDoc(content);
    } finally {
      if (docRequestRef.current === reqId) setDocLoading(false);
    }
  }, []);

  const openManualDoc = useCallback(
    (file: string) => {
      setTab('manual');
      void loadManualDoc(file);
    },
    [loadManualDoc]
  );

  useEffect(() => {
    if (!open) return;
    void refreshStatus();
    if (loadedRef.current) return;
    loadedRef.current = true;
    void window.benri.openAssistantHistory().then((res) => {
      if (res.ok) {
        setConversations(res.conversations);
        setSessionOnly(res.sessionOnly);
        setSelectedChatId((prev) => prev ?? res.conversations[0]?.id ?? null);
        setHistoryError(null);
      } else {
        setHistoryError(
          'Could not load saved chat history. New replies will stay in this session.'
        );
      }
    });
    void window.benri.listAssistantDocs().then((list) => {
      setDocs(list);
      if (list.length > 0) void loadManualDoc(list[0].file);
    });
  }, [open, refreshStatus, loadManualDoc]);

  const reconcileSetupCompleted = useCallback(
    async (kind: 'install' | 'login', targetProvider: ProviderKind) => {
      const nextStatus = await refreshStatus();
      const cli = nextStatus?.clis.find((item) => item.provider === targetProvider);
      if (!cli?.installed) return;
      if (kind === 'install' && !cli.loggedIn) {
        setProvider(targetProvider);
      } else if (kind === 'login' && cli.loggedIn) {
        setProvider(targetProvider);
        setSetupRun(null);
      }
    },
    [refreshStatus]
  );

  useEffect(() => {
    const unsubStream = window.benri.onAssistantStream((ev) => {
      if (ev.turnId !== activeTurnRef.current) return;
      setStreaming((prev) =>
        prev && prev.turnId === ev.turnId ? { ...prev, text: ev.text, tool: ev.tool } : prev
      );
    });
    const unsubSetup = window.benri.onAssistantSetupEvent((ev) => {
      if (ev.runId !== activeSetupRef.current) return;
      setSetupRun((prev) => applySetupEvent(prev, ev));
      if (ev.event === 'completed') {
        activeSetupRef.current = null;
        void reconcileSetupCompleted(ev.kind, ev.provider);
      } else if (ev.event === 'error' || ev.event === 'cancelled') {
        activeSetupRef.current = null;
      }
    });
    return () => {
      unsubStream();
      unsubSetup();
    };
  }, [reconcileSetupCompleted]);

  const handleSendOutcome = useCallback(
    (res: Awaited<ReturnType<typeof window.benri.sendAssistantMessage>>) => {
      if (!res.ok) {
        if (res.code !== 'cancelled') setSendError(res.error);
        if (res.code === 'not_installed' || res.code === 'not_logged_in') void refreshStatus();
        return false;
      }
      setConversations((prev) => [
        res.conversation,
        ...prev.filter((item) => item.id !== res.conversation.id),
      ]);
      setSelectedChatId(res.conversation.id);
      setSessionOnly(res.sessionOnly);
      return true;
    },
    [refreshStatus]
  );

  const sendMessage = useCallback(
    async (rawMessage: string, overrideProvider?: ProviderKind) => {
      const message = rawMessage.trim();
      if (!message || activeTurnRef.current) return false;
      const chosenProvider = overrideProvider ?? provider;
      const turnId = crypto.randomUUID();
      activeTurnRef.current = turnId;
      setSendError(null);
      setStreaming({ turnId, question: message, provider: chosenProvider, text: '', tool: null });
      try {
        const res = await window.benri.sendAssistantMessage({
          turnId,
          conversationId: selectedChatId,
          provider: chosenProvider,
          message,
          view: viewContext,
        });
        return handleSendOutcome(res);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        if (activeTurnRef.current === turnId) {
          activeTurnRef.current = null;
          setStreaming(null);
        }
      }
    },
    [provider, selectedChatId, viewContext, handleSendOutcome]
  );

  const cancelTurn = useCallback(() => {
    const turnId = activeTurnRef.current;
    if (turnId) void window.benri.cancelAssistantTurn(turnId);
  }, []);

  const deleteConversation = useCallback(
    async (conversationId: string) => {
      if (activeTurnRef.current) return;
      const res = await window.benri.deleteAssistantConversation(conversationId);
      if (res.ok) {
        setConversations(res.conversations);
        setSessionOnly(res.sessionOnly);
        if (selectedChatId === conversationId) {
          setSelectedChatId(res.conversations[0]?.id ?? null);
        }
      }
    },
    [selectedChatId]
  );

  const startInstall = useCallback(async (targetProvider: ProviderKind) => {
    if (activeSetupRef.current) return;
    const runId = crypto.randomUUID();
    activeSetupRef.current = runId;
    setSetupRun({
      runId,
      kind: 'install',
      provider: targetProvider,
      phase: 'running',
      output: '',
      authUrl: '',
      deviceCode: '',
      needsCodeInput: false,
      error: '',
    });
    const res = await window.benri.installLocalCli(targetProvider, runId);
    if (!res.ok) {
      activeSetupRef.current = null;
      setSetupRun((prev) =>
        prev && prev.runId === runId ? { ...prev, phase: 'error', error: res.error } : prev
      );
    }
  }, []);

  const startLogin = useCallback(async (targetProvider: ProviderKind) => {
    if (activeSetupRef.current) return;
    const runId = crypto.randomUUID();
    activeSetupRef.current = runId;
    setSetupRun({
      runId,
      kind: 'login',
      provider: targetProvider,
      phase: 'running',
      output: '',
      authUrl: '',
      deviceCode: '',
      needsCodeInput: false,
      error: '',
    });
    const res = await window.benri.startLocalCliLogin(targetProvider, runId);
    if (!res.ok) {
      activeSetupRef.current = null;
      setSetupRun((prev) =>
        prev && prev.runId === runId ? { ...prev, phase: 'error', error: res.error } : prev
      );
    }
  }, []);

  const submitLoginCode = useCallback(async (code: string) => {
    const runId = activeSetupRef.current;
    if (!runId || !code.trim()) return false;
    const res = await window.benri.sendLocalCliLoginInput(runId, code.trim());
    return res.ok;
  }, []);

  const cancelSetup = useCallback(() => {
    const runId = activeSetupRef.current;
    if (runId) {
      activeSetupRef.current = null;
      void window.benri.cancelLocalCliSetup(runId);
    }
    setSetupRun(null);
  }, []);

  const clis = status?.clis ?? [];
  const readyClis = clis.filter((cli) => cli.installed && cli.loggedIn);
  const selectedCli = clis.find((cli) => cli.provider === provider) ?? null;
  const activeConversation =
    (selectedChatId ? conversations.find((item) => item.id === selectedChatId) : null) ?? null;

  return {
    tab,
    setTab,
    status,
    clis,
    readyClis,
    selectedCli,
    statusLoading,
    refreshStatus,
    provider,
    setProvider,
    conversations,
    activeConversation,
    selectedChatId,
    setSelectedChatId,
    sessionOnly,
    historyError,
    streaming,
    sendError,
    setSendError,
    sendMessage,
    cancelTurn,
    deleteConversation,
    setupRun,
    startInstall,
    startLogin,
    submitLoginCode,
    cancelSetup,
    docs,
    activeDoc,
    docLoading,
    loadManualDoc,
    openManualDoc,
  };
}

export type BenriAssistantState = ReturnType<typeof useBenriAssistant>;
