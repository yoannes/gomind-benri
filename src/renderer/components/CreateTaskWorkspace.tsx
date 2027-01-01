import { ChevronDown, Loader2, Play, Plus, RefreshCw, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo, SkillSelection, WorkflowConfig } from '../../shared/types';
import {
  expandPattern,
  taskWorkspaceNames,
  workspaceCreationDefaults,
} from '../../shared/workflow';
import { TaskDependencyList } from './TaskDependencies';
import type { WorkspaceCreation } from './use-workspace-creation';
import './skill-run.css';

interface TaskTarget {
  task: GomindTaskInfo;
  tasks: readonly GomindTaskInfo[];
  config: WorkflowConfig;
}

function creationDetails(
  task: GomindTaskInfo,
  config: WorkflowConfig,
  statusAfterCreate: string | null
) {
  const { name, branch } = taskWorkspaceNames(task.id, config);
  const { worktreeRoot } = config.workspaceCreate;
  const details = ['Git', `${worktreeRoot.replace(/\/+$/, '')}/${name}`, branch];
  if (statusAfterCreate) details.push(`Move to ${taskStatusLabel(statusAfterCreate, config)}`);
  return details;
}

function creationAction(pending: boolean, retry: boolean, skillName?: string) {
  if (pending) return { action: 'Creating…', icon: Loader2 };
  const action = skillName
    ? `Create & run ${skillName}`
    : retry
      ? 'Retry creation'
      : 'Create workspace';
  return { action, icon: retry ? RefreshCw : skillName ? Play : Plus };
}

function ConfirmCreation({
  task,
  tasks,
  config,
  action,
  onCancel,
  onConfirm,
}: TaskTarget & {
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const { statusAfterCreate } = workspaceCreationDefaults(task, config);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    const card = el.closest('.task-card');
    const view = el.closest('.task-section, .task-page');
    el.showModal();
    cancel.current?.focus();
    return () => {
      el.close();
      // Native focus restoration can lose its target when creation starts or a sync removes the row.
      queueMicrotask(() => {
        if (
          document.activeElement !== document.body &&
          !document.activeElement?.matches(':disabled')
        )
          return;
        const scope = card?.isConnected ? card : view;
        scope
          ?.querySelector<HTMLElement>(
            '.task-open, .task-list-filters input, .overview-header button'
          )
          ?.focus({ preventScroll: true });
      });
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="skill-picker"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      closedby="any"
      onCancel={onCancel}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onConfirm();
        }}
      >
        <header className="skill-picker-head">
          <div>
            <h2 id={titleId}>Create workspace?</h2>
            <p id={descriptionId}>
              <span className="skill-key mono">{task.id}</span>
              {task.title !== task.id && task.title}
            </p>
          </div>
          <button type="button" className="btn btn-icon" aria-label="Close" onClick={onCancel}>
            <X size={16} />
          </button>
        </header>
        <TaskDependencyList task={task} tasks={tasks} config={config} />
        {statusAfterCreate && (
          <p className="skill-warn">
            Benri will move this task to {taskStatusLabel(statusAfterCreate, config)}.
          </p>
        )}
        <footer className="skill-picker-foot">
          <button ref={cancel} type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary task-create-confirm">
            {action}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

export function CreateTaskWorkspace({
  task,
  tasks,
  config,
  creation,
  onChooseSkill,
}: TaskTarget & {
  creation: WorkspaceCreation;
  onChooseSkill: (task: GomindTaskInfo) => void;
}) {
  const menuId = useId();
  const [confirmation, setConfirmation] = useState<{ skill?: SkillSelection } | null>(null);
  const needsConfirmation = task.dependsOn.length > 0;
  const request = creation.requests.find((item) => item.taskId === task.id);
  const pending = request && !request.result;
  const failed = request?.result?.ok === false;
  const { skill } = config.workspaceCreate;
  const { autoRun, statusAfterCreate } = workspaceCreationDefaults(task, config);
  const automatic =
    skill.enabled && autoRun && skill.default
      ? {
          name: skill.default,
          arguments: expandPattern(skill.arguments, task.id),
          agent: skill.agent,
        }
      : undefined;
  const details = creationDetails(task, config, statusAfterCreate);
  const retry = failed;
  const selected = retry ? request.skill : automatic;
  if (selected) details.push(`${selected.agent} · ${selected.name} ${selected.arguments}`);
  const disabled = pending || request?.result?.ok;
  const { action, icon: Icon } = creationAction(Boolean(pending), retry, selected?.name);

  function requestCreation(skill?: SkillSelection) {
    if (needsConfirmation) setConfirmation({ skill });
    else void creation.create(task.id, skill);
  }

  return (
    <>
      <div className="task-create-actions">
        <button
          className="btn btn-sm task-workspace-create"
          type="button"
          disabled={disabled}
          aria-haspopup={needsConfirmation ? 'dialog' : undefined}
          aria-label={`${action} for ${task.id}`}
          title={details.join(' · ')}
          onClick={() => requestCreation(selected)}
        >
          <Icon size={12} className={pending ? 'spin' : undefined} />
          <span>{action}</span>
        </button>
        {skill.enabled && (
          <>
            <button
              type="button"
              className="btn btn-sm task-workspace-create task-create-options"
              disabled={disabled}
              popoverTarget={menuId}
              title="Workspace options"
              aria-label={`Workspace options for ${task.id}`}
            >
              <ChevronDown size={13} />
            </button>
            <div id={menuId} popover="auto" className="task-create-menu">
              <button
                type="button"
                popoverTarget={menuId}
                popoverTargetAction="hide"
                aria-haspopup={needsConfirmation ? 'dialog' : undefined}
                onClick={() => requestCreation()}
              >
                <Plus size={13} /> Create workspace only
              </button>
              <button
                type="button"
                popoverTarget={menuId}
                popoverTargetAction="hide"
                aria-haspopup="dialog"
                onClick={() => onChooseSkill(task)}
              >
                <Play size={13} /> Create &amp; run skill…
              </button>
            </div>
          </>
        )}
      </div>
      {confirmation && !disabled && (
        <ConfirmCreation
          task={task}
          tasks={tasks}
          config={config}
          action={creationAction(false, retry, confirmation.skill?.name).action}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            void creation.create(task.id, confirmation.skill);
          }}
        />
      )}
      {request?.result && !request.result.ok && (
        <div className="task-workspace-error" role="alert">
          {request.result.error}
        </div>
      )}
    </>
  );
}
