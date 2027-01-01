import { useLayoutEffect, useRef, useState } from 'react';
import { taskChatScope } from '../shared/task-chat';
import type { GomindAuthStatus, GomindTaskInfo, ProjectConfig } from '../shared/types';
import { findParentTask } from '../shared/workflow';
import { type unlinkedTaskData, withParentReferences } from './unlinked-task-list';

interface Selection {
  subject: string;
  scope: string;
  readOnly: boolean;
  returnTo?: string;
}

export function useTaskPage(
  project: ProjectConfig | null,
  { tasks, allTasks, openSubjects }: ReturnType<typeof unlinkedTaskData>,
  collection: string | null | undefined,
  auth: GomindAuthStatus | null,
  sharedOwner?: string | null
) {
  const [path, setPath] = useState<Selection[]>([]);
  const trigger = useRef<HTMLButtonElement>(null);

  const unlinkedSubjects = new Set(tasks.map((task) => task.subject));

  function resolve(subject: string, parent?: GomindTaskInfo) {
    if (!project || !collection || !auth?.connected) return null;
    const task = parent
      ? allTasks.find((item) => item.subject === subject && findParentTask(item, [parent]))
      : withParentReferences(tasks, allTasks).find((item) => item.task?.subject === subject)?.task;
    if (!task) return null;
    return {
      task,
      scope: taskChatScope(project, null, task, collection, auth, sharedOwner),
      readOnly: !openSubjects.has(subject),
    };
  }

  // Keep only the part of the path still linked in this project and sign-in.
  const pages: NonNullable<ReturnType<typeof resolve>>[] = [];
  for (const selection of path) {
    const page = resolve(selection.subject, pages.at(-1)?.task);
    if (!page || page.scope !== selection.scope || page.readOnly !== selection.readOnly) break;
    pages.push(page);
  }
  const active = pages.at(-1) ?? null;

  function open(task: GomindTaskInfo, button: HTMLButtonElement) {
    const page = resolve(task.subject, active?.task);
    if (!page) return;
    if (!active) trigger.current = button;
    const existing = path.findIndex((item) => item.subject === task.subject);
    const parents = path.slice(0, existing < 0 ? pages.length : existing);
    const parent = parents.at(-1);
    if (parent) parents[parents.length - 1] = { ...parent, returnTo: task.subject };
    setPath([...parents, { subject: task.subject, scope: page.scope, readOnly: page.readOnly }]);
  }

  useLayoutEffect(() => {
    if (pages.length < path.length) setPath(path.slice(0, pages.length));
    if (active) return;
    if (project && trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
    trigger.current = null;
  }, [active, pages.length, path, project]);

  return {
    active,
    parentId: pages.at(-2)?.task.id,
    returnTo: path[pages.length - 1]?.returnTo,
    unlinkedSubjects,
    open,
    back: () => setPath(path.slice(0, -1)),
    close: () => setPath([]),
  };
}
