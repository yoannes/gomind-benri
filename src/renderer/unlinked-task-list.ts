import type { GomindTaskInfo, ProjectTasksSnapshot } from '../shared/types';
import type { tasksWithoutWorkspace } from '../shared/workflow';

type Entry =
  | { kind: 'task'; id: string; task: GomindTaskInfo }
  | { kind: 'reference'; id: string; task: GomindTaskInfo | undefined };

export type UnlinkedTaskRow = Entry & { children: UnlinkedTaskRow[] };

const subtaskOrder = new Intl.Collator(undefined, { numeric: true });

export function unlinkedTaskData(
  { open, searchable }: ReturnType<typeof tasksWithoutWorkspace>,
  snapshot: ProjectTasksSnapshot
) {
  const openSubjects = new Set(open.map((task) => task.subject));
  const { parentReferences } = snapshot;
  if (!parentReferences?.length)
    return { tasks: searchable, openSubjects, allTasks: snapshot.tasks };
  const bySubject = new Map(snapshot.tasks.map((task) => [task.subject, task]));
  for (const parent of parentReferences) {
    const current = bySubject.get(parent.subject);
    // Preserve status edits made after sync. A reference alone never grants actions.
    bySubject.set(
      parent.subject,
      current?.status
        ? {
            ...parent,
            status: current.status,
            lifecycle: current.lifecycle,
            updatedAt: current.updatedAt ?? parent.updatedAt,
          }
        : parent
    );
  }
  return {
    tasks: searchable.map((task) => bySubject.get(task.subject) ?? task),
    openSubjects,
    allTasks: [...bySubject.values()],
  };
}

export function withParentReferences(
  visible: readonly GomindTaskInfo[],
  allTasks: readonly GomindTaskInfo[]
) {
  const byId = new Map(allTasks.map((task) => [task.id.toLowerCase(), task]));
  const included = new Set(visible.map((task) => task.id.toLowerCase()));
  const entries: Entry[] = [];
  for (const task of visible) {
    entries.push({ kind: 'task', id: task.id, task });
    // Keep visible parents in their ranked position. A reference takes the
    // position of its first matching descendant, even if the parent isn't synced.
    let id = task.parentId?.trim();
    while (id && !included.has(id.toLowerCase())) {
      const key = id.toLowerCase();
      included.add(key);
      const parent = byId.get(key);
      entries.push({ kind: 'reference', id: parent?.id ?? id, task: parent });
      id = parent?.parentId?.trim();
    }
  }
  return entries;
}

export function listUnlinkedTasks(
  visible: readonly GomindTaskInfo[],
  allTasks: readonly GomindTaskInfo[],
  expanded: boolean
): UnlinkedTaskRow[] {
  if (!expanded) {
    return visible.slice(0, 3).map((task) => ({
      kind: 'task',
      id: task.id,
      task,
      children: [],
    }));
  }
  const entries = withParentReferences(visible, allTasks);
  const childrenByParent = new Map<string, Entry[]>();
  const roots: Entry[] = [];
  for (const entry of entries) {
    const parentKey = entry.task?.parentId?.trim().toLowerCase();
    if (!parentKey) {
      roots.push(entry);
      continue;
    }
    const children = childrenByParent.get(parentKey) ?? [];
    children.push(entry);
    childrenByParent.set(parentKey, children);
  }
  const out: UnlinkedTaskRow[] = [];
  const placed = new Set<string>();
  function append(entry: Entry, siblings: UnlinkedTaskRow[]) {
    const key = entry.id.toLowerCase();
    if (placed.has(key)) return;
    placed.add(key);
    const children: UnlinkedTaskRow[] = [];
    siblings.push({ ...entry, children });
    const childEntries = childrenByParent.get(key);
    if (!childEntries) return;
    childEntries.sort((a, b) => subtaskOrder.compare(a.id, b.id));
    for (const child of childEntries) append(child, children);
  }
  for (const root of roots) append(root, out);
  // Cyclic parent links have no root. Still show each task once.
  for (const entry of entries) append(entry, out);
  return out;
}
