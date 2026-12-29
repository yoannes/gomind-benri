import type { GomindTaskInfo, WorkflowConfig } from '../shared/types';
import { allConfiguredStatuses, hiddenUnlinkedStatuses } from '../shared/workflow';

/** Keep workflow order and spelling, then include names found only on synced tasks. */
export function taskStatusOptions(
  config: WorkflowConfig,
  tasks: readonly GomindTaskInfo[],
  scope: 'project' | 'unlinked'
) {
  const hidden = scope === 'unlinked' ? hiddenUnlinkedStatuses(config) : null;
  const options = new Map<string, { status: string; count: number }>();
  for (const status of allConfiguredStatuses(config)) {
    const value = status.toLowerCase();
    if (!hidden?.has(value)) options.set(value, { status, count: 0 });
  }
  for (const task of tasks) {
    const status = task.status?.trim();
    if (!status) continue;
    const value = status.toLowerCase();
    if (hidden?.has(value)) continue;
    const option = options.get(value);
    if (option) option.count++;
    else options.set(value, { status, count: 1 });
  }
  return [...options.values()];
}
