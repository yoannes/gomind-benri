import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkspaceFileEdit,
  WorkspaceFileSave,
  WorkspaceFileTarget,
} from '../../shared/workspace-files';
import type { useSessionTabs } from '../use-session-tabs';
import { FileDraft } from './file-draft';

type SessionView = ReturnType<typeof useSessionTabs>['view'];

interface FileTab {
  path: string;
  preview: boolean;
  draft?: FileDraft;
}

interface WorkspaceTabs {
  items: FileTab[];
  selected: { path: string; view: SessionView } | null;
  revision: number;
}

const empty: WorkspaceTabs = { items: [], selected: null, revision: 0 };

function openFile(items: FileTab[], path: string, keep: boolean) {
  const existing = items.find((item) => item.path === path);
  if (existing) {
    if (!keep || !existing.preview) return items;
    return items.map((item) => (item === existing ? { ...item, preview: false } : item));
  }
  return [...items.filter((item) => !item.preview), { path, preview: !keep }];
}

function closeFile(state: WorkspaceTabs, path: string) {
  const index = state.items.findIndex((item) => item.path === path);
  const items = state.items.filter((item) => item.path !== path);
  if (state.selected?.path !== path) return { ...state, items };
  const neighbor = items[index] ?? items[index - 1];
  const selected = neighbor ? { path: neighbor.path, view: state.selected.view } : null;
  return { ...state, items, selected };
}

export function useFileTabs() {
  const [byScope, setByScope] = useState<Record<string, WorkspaceTabs>>({});
  const writes = useRef(new Map<string, Promise<WorkspaceFileSave>>());
  const dirty = Object.values(byScope).some(({ items }) => items.some((item) => item.draft));

  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = false;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const update = useCallback((scope: string, change: (tabs: WorkspaceTabs) => WorkspaceTabs) => {
    setByScope((prev) => ({ ...prev, [scope]: change(prev[scope] ?? empty) }));
  }, []);

  const track = useCallback(
    (scope: string, path: string, draft: FileDraft | undefined) => {
      // Pin on the first edit. Undo, reload and save can clear the dot without
      // turning this file back into a replaceable preview.
      update(scope, (prev) => ({
        ...prev,
        items: prev.items.map((item) =>
          item.path === path ? { path, preview: false, draft } : item
        ),
      }));
    },
    [update]
  );

  const createDraft = useCallback(
    (target: WorkspaceFileTarget, file: WorkspaceFileEdit) => {
      const { scope } = target;
      return new FileDraft(
        file,
        (draft) => track(scope, file.path, draft),
        async (edit) => {
          // The main process allows one write per checkout. Queue distinct
          // tabs here so each request still goes through its own permission check.
          const pending = writes.current;
          const save = (pending.get(scope) ?? Promise.resolve())
            .then(() => window.benri.saveWorkspaceFile(target, edit))
            .catch((): WorkspaceFileSave => ({ kind: 'unconfirmed' }));
          pending.set(scope, save);
          const result = await save;
          if (pending.get(scope) === save) pending.delete(scope);
          if (result.kind === 'saved') {
            update(scope, (prev) => ({ ...prev, revision: prev.revision + 1 }));
          }
          return result;
        }
      );
    },
    [track, update]
  );

  return function fileTabsFor(target: WorkspaceFileTarget | null, view: SessionView) {
    const state = target ? (byScope[target.scope] ?? empty) : empty;
    // Selecting a session creates a new view, leaving the files open in the background.
    const active = state.selected?.view === view ? state.selected.path : null;

    function open(path: string, keep = false) {
      if (!target) return;
      update(target.scope, (prev) => ({
        ...prev,
        items: openFile(prev.items, path, keep),
        selected: { path, view },
      }));
    }

    function discard(path: string) {
      if (!target) return false;
      const draft = state.items.find((item) => item.path === path)?.draft;
      if (!draft) return true;
      if (draft.snapshot() === 'saving') return false;
      if (!window.confirm(`Discard unsaved changes to ${path}?`)) return false;
      track(target.scope, path, undefined);
      return true;
    }

    function close(path: string) {
      if (!target || !discard(path)) return false;
      update(target.scope, (prev) => closeFile(prev, path));
      return true;
    }

    return {
      items: state.items,
      revision: state.revision,
      active,
      open,
      close,
      discard,
      createDraft,
    };
  };
}

export type WorkspaceFileTabs = ReturnType<ReturnType<typeof useFileTabs>>;
