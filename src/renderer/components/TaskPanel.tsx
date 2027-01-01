import {
  Brain,
  CornerDownRight,
  GitPullRequest,
  ListTree,
  MessageSquare,
  RefreshCw,
  User,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { githubPullUrl, type PullRequestStatus } from '../../shared/pull-request';
import { taskStatusLabel } from '../../shared/task-status';
import type {
  GomindTaskComment,
  GomindTaskInfo,
  ProjectTasksSnapshot,
  WorkspaceInfo,
} from '../../shared/types';
import { findChildTasks, findParentTask } from '../../shared/workflow';
import { PullRequestChip } from './PullRequestChip';
import { TaskPriorityBadge } from './StatusBadge';
import { TaskDependencyList } from './TaskDependencies';
import { TaskFieldLabel, TaskLabels } from './TaskFields';
import { TaskStatusSelect } from './TaskStatusSelect';

interface Props {
  projectId: string;
  task: GomindTaskInfo | null;
  isMine: boolean;
  readOnly?: boolean;
  relatedTasks?: readonly GomindTaskInfo[];
  renderSubtasks?: (children: GomindTaskInfo[]) => ReactNode;
  workspace?: WorkspaceInfo;
  connected: boolean;
  tasks: ProjectTasksSnapshot | null;
  prByUrl: Record<string, PullRequestStatus>;
}

function TaskText({
  text,
  label,
  showFull = false,
}: {
  text: string;
  label?: string;
  showFull?: boolean;
}) {
  const [expanded, setExpanded] = useState(showFull);
  const long = text.length > 450 || text.split('\n').length > 6;
  const preview = text.slice(0, 450).split('\n', 6).join('\n');
  return (
    <div>
      <p className="overview-note">
        <TaskFieldLabel label={label} />
        {long && !expanded ? `${preview}…` : text}
      </p>
      {long && (
        <button
          type="button"
          className="overview-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : 'Read more'}
        </button>
      )}
    </div>
  );
}

function RecentComments({
  label,
  projectId,
  taskId,
  fetchedAt,
}: {
  label?: string;
  projectId: string;
  taskId: string;
  fetchedAt: string | null;
}) {
  const [comments, setComments] = useState<GomindTaskComment[] | null>();
  useEffect(() => {
    if (!fetchedAt) return;
    let closed = false;
    const timer = window.setTimeout(async () => {
      const result = await window.benri
        .getTaskComments(projectId, taskId, 'recent')
        .catch(() => null);
      if (!closed) setComments(result?.ok ? result.comments.reverse() : null);
    }, 100);
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [projectId, taskId, fetchedAt]);
  return (
    <div className="overview-comments">
      <h4>
        <MessageSquare size={13} /> {label ?? 'Recent comments'}
      </h4>
      {comments === undefined && <p role="status">Loading comments…</p>}
      {comments === null && (
        <p role="status" className="overview-warning">
          Couldn’t load comments. Refresh the task to retry.
        </p>
      )}
      {comments?.length === 0 && <p>No comments yet.</p>}
      {comments?.map((comment) => (
        <div key={comment.subject}>
          <div className="overview-inline">
            <strong>{comment.author || 'Unknown author'}</strong>
            {comment.createdAt}
          </div>
          <TaskText text={comment.body || 'No comment text available.'} />
        </div>
      ))}
    </div>
  );
}

interface RelatedTaskProps {
  task: GomindTaskInfo;
  tasks: readonly GomindTaskInfo[];
  config: ProjectTasksSnapshot['config'];
}

function TaskRelation({ label, ids }: { label: string; ids: readonly string[] }) {
  if (!ids.length) return null;
  return (
    <>
      <dt className="task-field-label">
        <CornerDownRight size={13} aria-hidden="true" />
        {label}
      </dt>
      <dd className="mono">
        {ids.map((id, index) => (
          <span key={id}>
            {id}
            {index < ids.length - 1 && ', '}
          </span>
        ))}
      </dd>
    </>
  );
}

function TaskRelations({ task, tasks, config }: RelatedTaskProps) {
  const parentId = findParentTask(task, tasks)?.id ?? task.parentId;
  const taskId = task.id.toLowerCase();
  const blocking = tasks
    .filter((other) => other.dependsOn.some((id) => id.toLowerCase() === taskId))
    .map((other) => other.id);
  if (!parentId && !blocking.length) return null;
  return (
    <dl className="overview-relations">
      {parentId && (
        <TaskRelation label={config?.gomind.fields.parent?.label ?? 'Parent'} ids={[parentId]} />
      )}
      <TaskRelation label="Blocking" ids={blocking} />
    </dl>
  );
}

function Subtasks({
  task,
  tasks,
  config,
  renderSubtasks,
}: RelatedTaskProps & Pick<Props, 'renderSubtasks'>) {
  const children = findChildTasks(task, tasks);
  if (!children.length) return null;
  const doneCount = children.filter((child) => child.lifecycle === 'done').length;
  return (
    <div className="overview-subtasks">
      <h4>
        <ListTree size={13} /> Subtasks ({doneCount}/{children.length} done)
      </h4>
      {renderSubtasks?.(children) ??
        children.map((child) => (
          <div key={child.subject} className="overview-inline">
            <span className="mono">{child.id}</span>
            {child.title !== child.id && child.title}
            {child.status && (
              <span className={`badge badge-${child.lifecycle === 'done' ? 'green' : 'gray'}`}>
                {taskStatusLabel(child.status, config)}
              </span>
            )}
          </div>
        ))}
    </div>
  );
}

function TaskStatus({
  task,
  tasks,
  readOnly,
}: {
  task: GomindTaskInfo;
  tasks: ProjectTasksSnapshot;
  readOnly?: boolean;
}) {
  const tone = task.lifecycle === 'done' ? 'green' : 'blue';
  if (readOnly) {
    return (
      <span className={`badge badge-${tone}`}>
        <TaskFieldLabel label={tasks.config?.gomind.fields.status.label} />
        {task.status ? taskStatusLabel(task.status, tasks.config) : 'No status'}
      </span>
    );
  }
  return (
    <TaskStatusSelect
      key={task.subject}
      projectId={tasks.projectId}
      task={task}
      config={tasks.config}
      fetchedAt={tasks.fetchedAt}
      badge={tone}
      disabled={tasks.syncing || !!tasks.error}
    />
  );
}

function TaskDetails({
  task,
  isMine,
  readOnly,
  workspace,
  prByUrl,
  tasks,
}: Pick<Props, 'isMine' | 'readOnly' | 'workspace' | 'prByUrl'> & {
  task: GomindTaskInfo;
  tasks: ProjectTasksSnapshot;
}) {
  const url = task.prUrl && githubPullUrl(task.prUrl);
  const fields = tasks.config?.gomind.fields;
  return (
    <>
      <div className="overview-inline">
        <strong className="mono">{task.id}</strong>
        <TaskStatus task={task} tasks={tasks} readOnly={readOnly} />
        <TaskPriorityBadge priority={task.priority} label={fields?.priority?.label} />
        {url ? (
          <PullRequestChip
            url={url}
            label={fields?.prUrl?.label}
            status={prByUrl[url]}
            onOpen={(link) => void window.benri.openExternalUrl(link)}
          />
        ) : (
          workspace &&
          workspace.prNumber !== null && (
            <span>
              <GitPullRequest size={12} /> PR #{workspace.prNumber}
            </span>
          )
        )}
      </div>
      {task.title !== task.id && (
        <h4 className="overview-task-title">
          <TaskFieldLabel label={fields?.title.label} />
          {task.title}
        </h4>
      )}
      {(fields?.assignee || task.updatedAt) && (
        <div className="overview-inline">
          {fields?.assignee && (
            <span className="overview-inline">
              <User size={13} /> {fields.assignee.label ?? 'Assignee'}
              <strong>
                {task.assignee || 'Unassigned'}
                {isMine && ' (you)'}
              </strong>
            </span>
          )}
          {task.updatedAt && (
            <span>
              {fields?.updatedAt?.label ?? 'Updated'} {task.updatedAt}
            </span>
          )}
        </div>
      )}
      {task.description && (
        <TaskText
          text={task.description}
          label={fields?.description?.label}
          showFull={!workspace}
        />
      )}
      {task.labels.length > 0 && (
        <div className="overview-inline">
          <TaskLabels label={fields?.labels?.label} labels={task.labels} />
        </div>
      )}
    </>
  );
}

function taskMessage(connected: boolean, tasks: ProjectTasksSnapshot | null) {
  if (!connected) return 'Connect GoMind in project settings to see linked tasks.';
  if (!tasks || tasks.syncing || (tasks.configured && !tasks.fetchedAt))
    return 'Checking for a linked task…';
  if (!tasks.configured) return 'Set up a task workflow in project settings to link workspaces.';
  return `No task in ${tasks.collection} matches this workspace.`;
}

function useTaskRefresh(projectId: string, tasks: ProjectTasksSnapshot | null, enabled: boolean) {
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [openedAt] = useState(Date.now);
  const refresh = useCallback(async () => {
    setPending(true);
    try {
      await window.benri.syncProjectTasks(projectId);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }, [projectId]);

  // Reuse a recent project sync across workspace clicks.
  const stale = !tasks?.fetchedAt || openedAt - Date.parse(tasks.fetchedAt) > 60_000;
  const initial = enabled && stale && !tasks?.syncing && !tasks?.error;
  useEffect(() => {
    if (!initial) return;
    const timer = window.setTimeout(refresh, 100);
    return () => window.clearTimeout(timer);
  }, [initial, refresh]);

  return { refresh, failed, busy: pending || tasks?.syncing };
}

export function TaskPanel({
  task: selected,
  isMine,
  readOnly,
  relatedTasks,
  renderSubtasks,
  workspace,
  projectId,
  tasks,
  connected,
  prByUrl,
}: Props) {
  const task = connected && tasks?.fetchedAt ? selected : null;
  const sync = connected && !!tasks?.configured;
  const { refresh, failed, busy } = useTaskRefresh(projectId, tasks, sync);
  const error = connected && (failed || !!tasks?.error);
  const related = { tasks: relatedTasks ?? tasks?.tasks ?? [], config: tasks?.config ?? null };
  return (
    <section className="overview-panel">
      <div className="overview-heading">
        <h3>
          <Brain size={15} /> GoMind task
        </h3>
        {sync && (
          <button
            type="button"
            className="btn btn-sm btn-icon"
            disabled={busy}
            aria-label="Refresh GoMind task"
            title="Refresh GoMind task"
            onClick={refresh}
          >
            <RefreshCw size={13} className={busy ? 'spin' : ''} />
          </button>
        )}
      </div>
      {error && (
        <p role="status" className="overview-warning">
          {task
            ? 'Showing the last synced task. GoMind sync failed.'
            : 'Couldn’t sync tasks. Check GoMind and the task workflow in project settings.'}
        </p>
      )}
      {task && tasks ? (
        <>
          <TaskRelations task={task} {...related} />
          <TaskDetails
            task={task}
            isMine={isMine}
            readOnly={readOnly}
            workspace={workspace}
            prByUrl={prByUrl}
            tasks={tasks}
          />
          <Subtasks task={task} {...related} renderSubtasks={renderSubtasks} />
          <TaskDependencyList task={task} {...related} heading="h4" />
          {tasks.config?.gomind.fields.comments && (
            <RecentComments
              key={task.subject}
              label={tasks.config.gomind.fields.comments.label}
              projectId={projectId}
              taskId={task.id}
              fetchedAt={tasks.fetchedAt}
            />
          )}
        </>
      ) : (
        !error && <p role="status">{taskMessage(connected, tasks)}</p>
      )}
    </section>
  );
}
