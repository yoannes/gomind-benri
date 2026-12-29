import { ChevronDown, CircleDot, Loader2 } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo, WorkflowConfig } from '../../shared/types';
import { allConfiguredStatuses } from '../../shared/workflow';
import { TaskFieldLabel } from './TaskFields';

interface Props {
  projectId: string;
  task: GomindTaskInfo;
  config?: WorkflowConfig | null;
  badge?: boolean;
  disabled?: boolean;
  fetchedAt?: string | null;
}

function statusOptions(config: Props['config'], current: string | null) {
  const options = config ? allConfiguredStatuses(config) : [];
  if (current && !options.includes(current)) options.unshift(current);
  return options;
}

function statusControlText(label: string | undefined, id: string, canChange: boolean) {
  return {
    name: `${label ?? 'Status'} for ${id}`,
    title: canChange ? `Change GoMind task ${label ?? 'status'}` : 'No other statuses configured',
    empty: label ? 'None' : 'No status',
  };
}

type SaveState = 'saving' | { failedAt: number; status: string | null } | null;

export function TaskStatusSelect({ projectId, task, config, badge, disabled, fetchedAt }: Props) {
  const errorId = useId();
  const restoreFocus = useRef<HTMLSelectElement | null>(null);
  const [save, setSave] = useState<SaveState>(null);
  const saving = save === 'saving';
  const failed =
    save &&
    !saving &&
    save.status === task.status &&
    (!fetchedAt || save.failedAt >= Date.parse(fetchedAt));
  const options = statusOptions(config, task.status);
  const canChange = options.some((status) => status !== task.status);

  // Disabling a native select drops focus. Don't take it back if the user moved on.
  useLayoutEffect(() => {
    if (saving) return;
    if (document.activeElement === document.body) restoreFocus.current?.focus();
    restoreFocus.current = null;
  }, [saving]);

  async function changeStatus(select: HTMLSelectElement) {
    const newStatus = select.value;
    if (disabled || saving || !newStatus || newStatus === task.status) return;
    if (document.activeElement === select) restoreFocus.current = select;
    setSave('saving');
    const result = await window.benri
      .updateTaskStatus({ projectId, taskId: task.id, newStatus })
      .catch(() => null);
    setSave(result?.ok ? null : { failedAt: Date.now(), status: task.status });
  }

  const tone = task.lifecycle === 'done' ? 'green' : 'blue';
  const label = config?.gomind.fields.status.label;
  const text = statusControlText(label, task.id, canChange);
  return (
    <>
      <label className="task-status-control">
        <TaskFieldLabel label={label} />
        <span
          className={badge ? `overview-task-status badge badge-${tone}` : 'task-status-wrap'}
          title={text.title}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <CircleDot size={badge ? 11 : 12} />}
          <select
            className={badge ? undefined : 'task-status-select'}
            aria-label={text.name}
            aria-describedby={failed ? errorId : undefined}
            aria-busy={saving}
            value={task.status ?? ''}
            disabled={disabled || saving || !canChange}
            onChange={(event) => void changeStatus(event.currentTarget)}
          >
            {!task.status && <option value="">{text.empty}</option>}
            {options.map((status) => (
              <option key={status} value={status}>
                {taskStatusLabel(status, config)}
              </option>
            ))}
          </select>
          {badge && canChange && <ChevronDown size={11} />}
        </span>
      </label>
      {failed && (
        <span className="task-status-error" role="alert" id={errorId}>
          Couldn’t confirm the status change. Refresh tasks to check.
        </span>
      )}
    </>
  );
}
