import { useLayoutEffect, useRef, useState } from 'react';
import { taskChatScope } from '../shared/task-chat';
import type { GomindAuthStatus, GomindTaskInfo, ProjectConfig } from '../shared/types';

export function useTaskPage(
  project: ProjectConfig | null,
  tasks: GomindTaskInfo[],
  collection: string | null | undefined,
  auth: GomindAuthStatus | null,
  sharedOwner?: string | null
) {
  const [selection, setSelection] = useState<{ subject: string; scope: string } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  function scopeFor(task: GomindTaskInfo) {
    return project && collection && auth?.connected
      ? taskChatScope(project, null, task, collection, auth, sharedOwner)
      : null;
  }

  function open(task: GomindTaskInfo, button: HTMLButtonElement) {
    const scope = scopeFor(task);
    if (!scope) return;
    trigger.current = button;
    setSelection({ subject: task.subject, scope });
  }

  // Resolve against the live list so a new checkout, account switch or removal
  // cannot leave an old task or its conversation on screen.
  const task = selection && tasks.find((item) => item.subject === selection.subject);
  const active =
    task && scopeFor(task) === selection?.scope ? { task, scope: selection.scope } : null;
  useLayoutEffect(() => {
    if (active) return;
    if (selection) setSelection(null);
    if (project && trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
    trigger.current = null;
  }, [active, project, selection]);

  return { active, open, close: () => setSelection(null) };
}
