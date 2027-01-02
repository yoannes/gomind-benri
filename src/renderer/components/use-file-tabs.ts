import { useCallback, useEffect, useRef, useState } from 'react';
import {
  treeDestination,
  type WorkspaceFileEdit,
  type WorkspaceFileSave,
  type WorkspaceFileTarget,
  type WorkspaceTreeEdit,
  type WorkspaceTreeResult,
} from '../../shared/workspace-files';
import type { useSessionTabs } from '../use-session-tabs';
import { inTabOrder } from '../use-tab-order';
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

function closeFile(state: WorkspaceTabs, path: string, order: FileTab[]) {
  const items = state.items.filter((item) => item.path !== path);
  if (state.selected?.path !== path) return { ...state, items };
  const index = order.findIndex((item) => item.path === path);
  const neighbor = order[index + 1] ?? order[index - 1];
  const selected = neighbor ? { path: neighbor.path, view: state.selected.view } : null;
  return { ...state, items, selected };
}

function within(path: string, parent: string) {
  return path === parent || path.startsWith(`${parent}/`);
}

function affectedDraft(state: WorkspaceTabs, edit: WorkspaceTreeEdit) {
  const dest = treeDestination(edit);
  return state.items.some(
    ({ path, draft }) => draft && (within(path, edit.path) || (dest && within(path, dest)))
  );
}

function applyTreeEdit(state: WorkspaceTabs, edit: WorkspaceTreeEdit, view: SessionView) {
  const revision = state.revision + 1;
  // Never evict a draft that appeared while the request was in flight.
  if (affectedDraft(state, edit)) return { ...state, revision };
  if (edit.kind === 'delete') {
    const items = state.items.filter((item) => !within(item.path, edit.path));
    const selected =
      state.selected && within(state.selected.path, edit.path) ? null : state.selected;
    return { items, selected, revision };
  }
  const path = treeDestination(edit);
  if (!path) return state;
  const items = state.items.filter((item) => !within(item.path, path));
  if (edit.kind === 'rename') {
    const move = <T extends { path: string }>(item: T) =>
      within(item.path, edit.path)
        ? { ...item, path: path + item.path.slice(edit.path.length) }
        : item;
    return { items: items.map(move), selected: state.selected && move(state.selected), revision };
  }
  if (edit.kind === 'new-file' || (edit.kind === 'duplicate' && !edit.folder))
    return { items: openFile(items, path, true), selected: { path, view }, revision };
  return { ...state, revision };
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
    const keyFor = (path: string) => `file:${JSON.stringify([target?.scope, path])}`;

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

    function close(path: string, order: string[]) {
      if (!target || !discard(path)) return false;
      update(target.scope, (prev) => {
        const items = inTabOrder(prev.items, order, (item) => keyFor(item.path));
        return closeFile(prev, path, items);
      });
      return true;
    }

    async function editTree(
      edit: WorkspaceTreeEdit
    ): Promise<WorkspaceTreeResult['kind'] | 'dirty'> {
      if (!target) return 'unavailable';
      const { scope } = target;
      if (affectedDraft(state, edit)) return 'dirty';
      if (writes.current.has(scope)) return 'unavailable';
      const result = await window.benri
        .editWorkspaceTree(target, edit)
        .catch((): WorkspaceTreeResult => ({ kind: 'unconfirmed' }));
      if (result.kind === 'changed') update(scope, (prev) => applyTreeEdit(prev, edit, view));
      if (result.kind === 'unconfirmed')
        update(scope, (prev) => ({ ...prev, revision: prev.revision + 1 }));
      return result.kind;
    }

    return {
      items: state.items,
      keyFor,
      revision: state.revision,
      active,
      editTree,
      open,
      close,
      discard,
      createDraft,
    };
  };
}

export type WorkspaceFileTabs = ReturnType<ReturnType<typeof useFileTabs>>;
