import { ChevronDown, Loader2, Play, Plus, RefreshCw } from 'lucide-react';
import { useId } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo, WorkflowConfig } from '../../shared/types';
import { expandPattern, taskWorkspaceNames } from '../../shared/workflow';
import type { WorkspaceCreation } from './use-workspace-creation';

function creationDetails(task: GomindTaskInfo, config: WorkflowConfig) {
  const { name, branch } = taskWorkspaceNames(task.id, config);
  const { statusAfterCreate, worktreeRoot } = config.workspaceCreate;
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

export function CreateTaskWorkspace({
  task,
  config,
  creation,
  onChooseSkill,
}: {
  task: GomindTaskInfo;
  config: WorkflowConfig;
  creation: WorkspaceCreation;
  onChooseSkill: (task: GomindTaskInfo) => void;
}) {
  const menuId = useId();
  const request = creation.requests.find((item) => item.taskId === task.id);
  const pending = request && !request.result;
  const failed = request?.result?.ok === false;
  const { skill } = config.workspaceCreate;
  const automatic =
    skill.enabled && skill.autoRun && skill.default
      ? {
          name: skill.default,
          arguments: expandPattern(skill.arguments, task.id),
          agent: skill.agent,
        }
      : undefined;
  const details = creationDetails(task, config);
  const retry = failed;
  const selected = retry ? request.skill : automatic;
  if (selected) details.push(`${selected.agent} · ${selected.name} ${selected.arguments}`);
  const disabled = pending || request?.result?.ok;
  const { action, icon: Icon } = creationAction(Boolean(pending), retry, selected?.name);
  return (
    <>
      <div className="task-create-actions">
        <button
          className="btn btn-sm task-workspace-create"
          type="button"
          disabled={disabled}
          aria-label={`${action} for ${task.id}`}
          title={details.join(' · ')}
          onClick={() => void creation.create(task.id, selected)}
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
                onClick={() => void creation.create(task.id)}
              >
                <Plus size={13} /> Create workspace only
              </button>
              <button
                type="button"
                popoverTarget={menuId}
                popoverTargetAction="hide"
                onClick={() => onChooseSkill(task)}
              >
                <Play size={13} /> Create &amp; run skill…
              </button>
            </div>
          </>
        )}
      </div>
      {request?.result && !request.result.ok && (
        <div className="task-workspace-error" role="alert">
          {request.result.error}
        </div>
      )}
    </>
  );
}
