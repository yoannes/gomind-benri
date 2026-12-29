import type { GomindTaskInfo, WorkflowConfig } from './types';

/** Only for display. Filtering, lifecycle checks and writes use the GoMind status. */
export function taskStatusLabel(
  status: string | null | undefined,
  config: WorkflowConfig | null | undefined
): string {
  if (!status) return '';
  const labels = config?.gomind.statusLabels;
  const key = status.trim().toLowerCase();
  return labels && Object.hasOwn(labels, key) ? labels[key] : status;
}

/** Both the cached and live Autopilot dependency lists show this note. */
export function unresolvedDependencyNote(
  id: string,
  task: GomindTaskInfo | undefined,
  config: WorkflowConfig | null
): string {
  const label = taskStatusLabel(task?.status, config);
  if (task?.lifecycle === 'done') {
    return `${task.id} is already ${label || 'done'} (no active workspace).`;
  }
  return `${id}${label ? ` (${label})` : ''} has no active workspace yet.`;
}
