import { useEffect, useState } from 'react';
import type {
  TaskChatHistoryResult,
  TaskChatPending,
  TaskChatResult,
  TaskChatSelection,
  TaskChatView,
} from '../../shared/task-chat';
import { PROVIDER_KINDS, type ProjectConfig, type ProviderKind } from '../../shared/types';

const errors = {
  invalid: 'Check the message or shorten the question and try again.',
  changed: 'The task, workspace or account changed. Refresh Overview before asking again.',
  account: 'Check the selected account in AI providers and sign in again.',
  checkout: 'Couldn’t verify the checkout. Refresh the project and check its workspaces.',
  busy: 'Wait for the current answer before sending another question.',
  failed: 'No answer received. Check the agent connection before sending again.',
  full: 'Task history is full. Delete a conversation in History to make room.',
  long: 'This conversation is full. Choose New to keep chatting about this task.',
} satisfies Record<Extract<TaskChatResult, { ok: false }>['code'], string>;

const readErrors = {
  changed: 'Check your GoMind account and refresh the task to load its chats.',
  unavailable: 'Couldn’t open local chat history. Check that secure storage is unlocked.',
  corrupt: 'Benri can’t read this task’s chat history. The original file is unchanged.',
  unsupported: 'This chat history needs a different version of Benri.',
} satisfies Record<Extract<TaskChatHistoryResult, { ok: false }>['code'], string>;

interface Composer {
  draft: string;
  provider?: ProviderKind;
}

// TaskChat is keyed by the live scope. In-flight turns survive navigation and
// app restarts via the main process and detached relay prompt workers.
export function useTaskChat(project: ProjectConfig, selection: TaskChatSelection, scope: string) {
  const [view, setView] = useState<TaskChatView>(() => ({
    projectId: project.id,
    ...selection,
    scope,
    viewId: crypto.randomUUID(),
  }));
  const [history, setHistory] = useState<TaskChatHistoryResult | null>(null);
  const [activePending, setActivePending] = useState<TaskChatPending | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [composers, setComposers] = useState<Record<string, Composer>>({});
  const [operation, setOperation] = useState<'send' | 'delete' | null>(null);
  const [error, setError] = useState('');

  function load() {
    setHistory(null);
    setView({ projectId: project.id, ...selection, scope, viewId: crypto.randomUUID() });
  }

  useEffect(() => {
    let current = true;
    void window.benri
      .openTaskChat(view)
      .catch((): TaskChatHistoryResult => ({ ok: false, code: 'unavailable' }))
      .then((result) => {
        if (!current) return;
        setHistory(result);
        if (result.ok) {
          const pending = result.pending ?? null;
          setActivePending(pending);
          setSelectedId(pending ? pending.conversationId : (result.conversations[0]?.id ?? null));
        }
      });
    return () => {
      current = false;
      void window.benri.endTaskChat(view.viewId).catch(() => {});
    };
  }, [view]);

  useEffect(() => {
    return window.benri.onTaskChatUpdate((event) => {
      if (event.scope !== scope) return;
      setHistory({
        ok: true,
        conversations: event.conversations,
        pending: event.pending,
        sessionOnly: event.sessionOnly,
      });
      setActivePending(event.pending);
      if (event.pending) {
        setSelectedId(event.pending.conversationId);
        return;
      }
      setOperation(null);
      if (event.error) {
        setError(errors[event.error]);
      } else if (event.conversations[0]) {
        setSelectedId(event.conversations[0].id);
      }
    });
  }, [scope]);

  const conversations = history?.ok ? history.conversations : [];
  const selected = conversations.find((entry) => entry.id === selectedId);
  const turns = selected?.turns ?? [];
  const key = selectedId ?? 'new';
  const draft = composers[key]?.draft ?? '';
  const preferred = composers[key]?.provider ?? turns.at(-1)?.provider;
  const provider =
    preferred && project[`${preferred}AccountId`]
      ? preferred
      : PROVIDER_KINDS.find((kind) => project[`${kind}AccountId`]);
  const question = draft.trim();
  const pending = activePending?.question ?? (operation === 'send' ? question : null);
  const pendingProvider = activePending?.provider ?? provider;

  function edit(next: Composer) {
    setComposers((previous) => ({ ...previous, [key]: next }));
    setError('');
  }

  function select(id: string | null) {
    if (operation || activePending) return;
    if (!id && !composers.new) {
      setComposers((previous) => ({ ...previous, new: { draft: '', provider } }));
    }
    setSelectedId(id);
    setError('');
  }

  function forgetDraft(id: string) {
    setComposers((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  async function send() {
    if (!history?.ok || !question || !provider || operation || activePending) return;
    setOperation('send');
    setError('');
    const result = await window.benri
      .sendTaskChat({ ...view, conversationId: selectedId, provider, message: question })
      .catch((): TaskChatResult => ({ ok: false, code: 'failed' }));
    setOperation(null);
    if (!result.ok) {
      setError(errors[result.code]);
      return;
    }
    const { conversation, sessionOnly } = result;
    setActivePending(null);
    setHistory({
      ok: true,
      sessionOnly,
      conversations: [conversation, ...conversations.filter((item) => item !== selected)],
    });
    setSelectedId(conversation.id);
    forgetDraft(key);
  }

  async function remove(id: string) {
    if (operation || activePending) return;
    setOperation('delete');
    setError('');
    const result = await window.benri.deleteTaskChat(view, id).catch(() => null);
    setOperation(null);
    if (!result?.ok) {
      setError('Couldn’t delete this conversation. Check your account and local storage.');
      return;
    }
    setHistory(result);
    forgetDraft(id);
    if (selectedId === id) setSelectedId(result.conversations[0]?.id ?? null);
  }

  return {
    load,
    loaded: !!history?.ok,
    loadError: history && !history.ok ? readErrors[history.code] : '',
    sessionOnly: history?.ok && history.sessionOnly,
    select,
    selectedId,
    conversations,
    turns,
    draft,
    provider,
    pendingProvider,
    setDraft: (text: string) => edit({ draft: text, provider }),
    setProvider: (agent: ProviderKind) => edit({ draft, provider: agent }),
    hasDraft: Object.values(composers).some((entry) => !!entry.draft),
    pending,
    deleting: operation === 'delete',
    error,
    send,
    remove,
  };
}
