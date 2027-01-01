import { ChevronDown, ChevronRight, CornerDownRight, ListTree, User } from 'lucide-react';
import { type ReactNode, type Ref, useState } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo, WorkflowConfig } from '../../shared/types';
import { canCreateTaskWorkspace, findParentTask } from '../../shared/workflow';
import { CreateTaskWorkspace } from './CreateTaskWorkspace';
import { TaskPriorityBadge } from './StatusBadge';
import { TaskDependencyBadges } from './TaskDependencies';
import { TaskFieldLabel, TaskLabels } from './TaskFields';
import { TaskStatusSelect } from './TaskStatusSelect';
import type { WorkspaceCreation } from './use-workspace-creation';
import './tasks-without-workspace.css';

interface Props {
  /** A parent can be known only by its ID until the next sync. */
  task: GomindTaskInfo | string;
  heading?: 'h3' | 'h5';
  reference?: boolean;
  allTasks: readonly GomindTaskInfo[];
  preview?: boolean;
  isMine: boolean;
  group?: { collapsed: boolean; onToggle: () => void };
  config: WorkflowConfig;
  statusEdit?: { projectId: string; fetchedAt: string | null; disabled: boolean };
  creation?: WorkspaceCreation;
  openRef?: Ref<HTMLButtonElement>;
  onOpenTask: (task: GomindTaskInfo, button: HTMLButtonElement) => void;
  onChooseSkill: (task: GomindTaskInfo) => void;
}

function PreviewParent({
  task,
  allTasks,
  label,
}: {
  task: GomindTaskInfo;
  allTasks: readonly GomindTaskInfo[];
  label?: string;
}) {
  const parent = findParentTask(task, allTasks);
  const id = parent?.id ?? task.parentId;
  if (!id) return null;
  return (
    <div className="task-list-parent">
      <CornerDownRight size={12} />
      <TaskFieldLabel label={label} />
      <span className="mono">{id}</span>
      {parent && parent.title !== id && <span>{parent.title}</span>}
    </div>
  );
}

const statusTone = {
  queued: 'gray',
  active: 'blue',
  review: 'green',
  done: 'green',
  unknown: 'gray',
} as const;

function TaskHeading({
  task,
  config,
  statusEdit,
  heading: Heading = 'h3',
  children,
}: Pick<Props, 'config' | 'heading' | 'statusEdit'> & {
  task: GomindTaskInfo | undefined;
  children: ReactNode;
}) {
  const { fields } = config.gomind;
  return (
    <div className="task-card-heading">
      {children}
      {task && task.title !== task.id && (
        <Heading className="task-card-title" title={task.title}>
          <TaskFieldLabel label={fields.title.label} />
          {task.title}
        </Heading>
      )}
      <TaskPriorityBadge priority={task?.priority ?? null} label={fields.priority?.label} />
      {task && statusEdit ? (
        <TaskStatusSelect
          {...statusEdit}
          task={task}
          config={config}
          badge={statusTone[task.lifecycle]}
        />
      ) : task?.status ? (
        <span className={`task-state ${statusTone[task.lifecycle]}`}>
          <span>
            <TaskFieldLabel label={fields.status.label} />
            {taskStatusLabel(task.status, config)}
          </span>
        </span>
      ) : null}
    </div>
  );
}

function TaskMetadata({
  task,
  fields,
  isMine,
  expanded,
}: {
  task: GomindTaskInfo;
  fields: WorkflowConfig['gomind']['fields'];
  isMine: boolean;
  expanded: boolean;
}) {
  return (
    <>
      <span className="task-meta-pill" title={task.assignee ?? undefined}>
        <User size={12} />
        <span>
          <TaskFieldLabel label={fields.assignee?.label} />
          {isMine && !expanded ? 'You' : task.assignee || 'Unassigned'}
        </span>
        {isMine && expanded && <span className="badge badge-blue">You</span>}
      </span>
      <TaskDependencyBadges ids={task.dependsOn} label={fields.dependsOn?.label} />
      {expanded && <TaskLabels label={fields.labels?.label} labels={task.labels} />}
    </>
  );
}

function TaskBody({
  task,
  config,
  isMine,
  expanded,
  children,
}: Pick<Props, 'config' | 'isMine'> & {
  task: GomindTaskInfo;
  expanded: boolean;
  children: ReactNode;
}) {
  const { fields } = config.gomind;
  const [details, setDetails] = useState(false);
  const hasDetails = Boolean(
    task.description || task.updatedAt || (!expanded && task.labels.length)
  );
  return (
    <>
      <div className="task-card-footer">
        <TaskMetadata task={task} fields={fields} isMine={isMine} expanded={expanded} />
        {hasDetails && (
          <button
            type="button"
            className="workspace-details-toggle"
            aria-label={`Details for ${task.id}`}
            aria-expanded={details}
            onClick={() => setDetails(!details)}
          >
            Details <ChevronDown size={12} />
          </button>
        )}
        {children}
      </div>
      {hasDetails && (
        <div className="task-details-panel" inert={!details}>
          <div className="task-card-details">
            {task.description && (
              <p>
                <TaskFieldLabel label={fields.description?.label} />
                {task.description}
              </p>
            )}
            {!expanded && <TaskLabels label={fields.labels?.label} labels={task.labels} />}
            {task.updatedAt && (
              <span>
                {fields.updatedAt?.label ?? 'Updated'} {task.updatedAt}
              </span>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function TaskCard({
  task: source,
  heading,
  reference,
  allTasks,
  preview,
  isMine,
  group,
  config,
  statusEdit,
  creation,
  openRef,
  onOpenTask,
  onChooseSkill,
}: Props) {
  const [id, task] = typeof source === 'string' ? [source, undefined] : [source.id, source];
  const expanded = !preview;
  const Card = task ? 'article' : 'div';
  const toggleLabel = `${group?.collapsed ? 'Expand' : 'Collapse'} subtasks for ${id}`;
  return (
    <Card
      className={reference ? 'task-card task-reference' : 'task-card'}
      aria-label={task ? `Task ${id}` : undefined}
      aria-description={expanded && task?.parentId ? `Subtask of ${task.parentId}` : undefined}
    >
      <TaskHeading task={task} config={config} heading={heading} statusEdit={statusEdit}>
        {group && (
          <button
            type="button"
            className="task-group-toggle"
            aria-expanded={!group.collapsed}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={group.onToggle}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        )}
        {task ? (
          <button
            type="button"
            ref={openRef}
            className="task-open workspace-key mono"
            aria-label={`Open task ${id}`}
            onClick={(event) => onOpenTask(task, event.currentTarget)}
          >
            {id}
          </button>
        ) : (
          <span className="workspace-key mono">{id}</span>
        )}
        {reference && (
          <span className="badge badge-gray">
            <ListTree size={11} aria-hidden="true" />
            {config.gomind.fields.parent?.label ?? 'Parent'}
          </span>
        )}
        {!task && <span>Details unavailable</span>}
      </TaskHeading>
      {preview && task && (
        <PreviewParent task={task} allTasks={allTasks} label={config.gomind.fields.parent?.label} />
      )}
      {task && (
        <TaskBody task={task} config={config} isMine={isMine} expanded={expanded}>
          {creation && canCreateTaskWorkspace(task, config) && (
            <CreateTaskWorkspace
              task={task}
              tasks={allTasks}
              config={config}
              creation={creation}
              onChooseSkill={onChooseSkill}
            />
          )}
        </TaskBody>
      )}
    </Card>
  );
}
