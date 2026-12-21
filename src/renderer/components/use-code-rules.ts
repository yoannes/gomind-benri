import { useEffect, useRef, useState } from 'react';
import type { CodeRule, RuleLibrary, RuleResult } from '../../shared/code-rules';
import type { ProjectConfig, ProviderKind } from '../../shared/types';

const template = `---
applies-to:
  - "**/*"
---

# Rule title

`;

interface Draft extends CodeRule {
  original: string | null;
  suggested: boolean;
}

export function useCodeRules(project: ProjectConfig | null, active: boolean, identity?: string) {
  const [opened, setOpened] = useState(false);
  const [revision, reload] = useState(0);
  const [loaded, setLoaded] = useState<{ scope: string; library: RuleLibrary } | null>(null);
  const [selection, select] = useState('');
  const [failure, setFailure] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [chat, setChat] = useState(false);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState<'save' | 'ask' | 'clear' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const view = useRef('');
  const projectId = project?.id;
  const updatedAt = project?.updatedAt;
  const scope = JSON.stringify([projectId, updatedAt, identity, revision]);
  const library = loaded?.scope === scope ? loaded.library : null;
  const setLibrary = (next: RuleLibrary) => setLoaded({ scope, library: next });
  const selected = library?.files.find((file) => file.path === selection) ?? library?.files[0];
  const dirty = !!draft && draft.markdown !== draft.original;

  useEffect(() => {
    if (active) setOpened(true);
  }, [active]);

  // Keep the editor alive while switching sections. Replace it on an identity
  // change so an old account's replies cannot populate the new view.
  useEffect(() => {
    if (!opened || !projectId || !updatedAt) return;
    const id = crypto.randomUUID();
    view.current = id;
    setFailure('');
    setDraft(null);
    setBusy(null);
    setError('');
    setNotice('');
    setLoaded(null);
    setChat(false);
    setQuestion('');
    void window.benri
      .openCodeRules(projectId, updatedAt, id)
      .catch(
        (): RuleResult<RuleLibrary> => ({
          ok: false,
          code: 'unavailable',
          error: 'Couldn’t open Code Rules.',
        })
      )
      .then((result) => {
        if (view.current !== id) return;
        if (result.ok) setLoaded({ scope, library: result.value });
        else setFailure(result.error);
      });
    return () => {
      view.current = '';
      void window.benri.closeCodeRules(id).catch(() => {});
    };
  }, [opened, projectId, updatedAt, scope]);

  function reset() {
    if (busy || (dirty && !window.confirm('Discard your unsaved rule?'))) return false;
    setDraft(null);
    setChat(false);
    setError('');
    setNotice('');
    return true;
  }

  function show(path: string) {
    if (reset()) select(path);
  }

  function edit(file?: CodeRule, suggested = false) {
    if (!reset()) return;
    const original = library?.files.find((entry) => entry.path === file?.path);
    if (original) select(original.path);
    setDraft({
      path: file?.path ?? '',
      markdown: file?.markdown ?? template,
      original: original?.markdown ?? null,
      suggested,
    });
  }

  async function save() {
    if (!draft || !library || busy || !dirty) return;
    const id = view.current;
    setBusy('save');
    setError('');
    const { path, markdown, original } = draft;
    try {
      const result = await window.benri.saveCodeRule(id, { path, markdown }, original);
      if (view.current !== id) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const files = [...library.files.filter((file) => file.path !== path), result.value].sort(
        (a, b) => a.path.localeCompare(b.path)
      );
      setLibrary({ ...library, files });
      select(path);
      setDraft(null);
      setNotice('Saved in the checkout. Changes are uncommitted.');
    } catch {
      if (view.current === id)
        setError('Save couldn’t be confirmed. Copy your draft and refresh before retrying.');
    } finally {
      if (view.current === id) setBusy(null);
    }
  }

  async function ask(provider: ProviderKind, message = question.trim()) {
    const id = view.current;
    if (!library || busy || !message) return;
    setBusy('ask');
    setQuestion(message);
    setError('');
    const result = await window.benri
      .askCodeRules(id, { provider, message, selected: selected?.path ?? null })
      .catch(
        (): RuleResult<never> => ({
          ok: false,
          code: 'unavailable',
          error: 'Couldn’t reach the rule assistant.',
        })
      );
    if (view.current !== id) return;
    setBusy(null);
    if (!result.ok) {
      if (result.code !== 'cancelled') setError(result.error);
      return;
    }
    setLibrary({ ...library, ...result.value });
    setQuestion('');
  }

  async function clearChat() {
    if (
      !library ||
      busy ||
      !window.confirm(
        'Delete this rule conversation from Benri? Saved files will stay in the repository.'
      )
    )
      return;
    const id = view.current;
    setBusy('clear');
    const result = await window.benri.clearRuleChat(id).catch(() => null);
    if (view.current !== id) return;
    setBusy(null);
    if (!result?.ok) {
      setError(result?.error ?? 'Couldn’t clear this conversation.');
      return;
    }
    setError('');
    setLibrary({ ...library, turns: [], historyWarning: undefined });
  }

  return {
    library,
    failure,
    selected,
    draft,
    busy,
    dirty,
    error,
    notice,
    chat,
    question,
    viewId: view.current,
    show,
    edit,
    save,
    ask,
    clearChat,
    setQuestion,
    change: (next: Partial<CodeRule>) => {
      if (draft) setDraft({ ...draft, ...next });
      setError('');
    },
    cancel: reset,
    openChat: () => {
      if (reset()) setChat(true);
    },
    refresh: () => {
      if (reset()) reload((n) => n + 1);
    },
    stop: () =>
      void window.benri
        .stopCodeRules(view.current)
        .catch(() => setError('Couldn’t confirm the stop request.')),
  };
}
export type RulesState = ReturnType<typeof useCodeRules>;
