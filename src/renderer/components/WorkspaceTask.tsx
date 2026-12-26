import {
  Brain,
  CircleDot,
  CornerDownRight,
  GitPullRequest,
  Link2,
  ListTree,
  MessageSquare,
  RefreshCw,
  User,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { githubPullUrl, type PullRequestStatus } from '../../shared/pull-request';
import type { GomindTaskComment, GomindTaskInfo, ProjectTasksSnapshot } from '../../shared/types';
import { findChildTasks, findParentTask } from '../../shared/workflow';
import type { EnrichedWorkspace } from '../use-workspace-list';
import { PullRequestChip } from './PullRequestChip';
import { TaskPriorityBadge } from './StatusBadge';

interface Props {
  projectId: string;
  current: EnrichedWorkspace;
  connected: boolean;
  tasks: ProjectTasksSnapshot | null;
  prByUrl: Record<string, PullRequestStatus>;
}

function TaskText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 450 || text.split('\n').length > 6;
  const preview = text.slice(0, 450).split('\n', 6).join('\n');
  return (
    <div>
      <p className="overview-note">{long && !expanded ? `${preview}…` : text}</p>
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
  projectId,
  taskId,
  fetchedAt,
}: {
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
        <MessageSquare size={13} /> Recent comments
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

function ParentTask({ task, tasks }: { task: GomindTaskInfo; tasks: ProjectTasksSnapshot }) {
  if (!task.parentId) return null;
  const parent = findParentTask(task, tasks.tasks);
  const id = parent?.id ?? task.parentId;
  return (
    <div className="overview-parent">
      <CornerDownRight size={13} />
      <span className="mono">{id}</span>
      {parent && parent.title !== parent.id && <span>{parent.title}</span>}
      {parent?.status && (
        <span className={`badge badge-${parent.lifecycle === 'done' ? 'green' : 'gray'}`}>
          {parent.status}
        </span>
      )}
    </div>
  );
}

function Subtasks({ task, tasks }: { task: GomindTaskInfo; tasks: ProjectTasksSnapshot }) {
  const children = findChildTasks(task, tasks.tasks);
  if (!children.length) return null;
  const doneCount = children.filter((child) => child.lifecycle === 'done').length;
  return (
    <div className="overview-subtasks">
      <h4>
        <ListTree size={13} /> Subtasks ({doneCount}/{children.length} done)
      </h4>
      {children.map((child) => (
        <div key={child.subject} className="overview-inline">
          <span className="mono">{child.id}</span>
          {child.title !== child.id && child.title}
          {child.status && (
            <span className={`badge badge-${child.lifecycle === 'done' ? 'green' : 'gray'}`}>
              {child.status}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function Dependencies({ task, tasks }: { task: GomindTaskInfo; tasks: ProjectTasksSnapshot }) {
  if (!task.dependsOn.length) return null;
  return (
    <div className="overview-dependencies">
      <h4>
        <Link2 size={13} /> Depends on
      </h4>
      {task.dependsOn.map((id) => {
        const dependency = tasks.tasks.find((other) => other.id === id);
        return (
          <div key={id} className="overview-inline">
            <span className="mono">{id}</span>
            {dependency && dependency.title !== id && dependency.title}
            {dependency?.status && <span className="badge badge-gray">{dependency.status}</span>}
          </div>
        );
      })}
    </div>
  );
}

function TaskDetails({
  task,
  current,
  prByUrl,
  showAssignee,
}: Pick<Props, 'current' | 'prByUrl'> & { task: GomindTaskInfo; showAssignee: boolean }) {
  const url = task.prUrl && githubPullUrl(task.prUrl);
  return (
    <>
      <div className="overview-inline">
        <strong className="mono">{task.id}</strong>
        {task.status && (
          <span className={`badge badge-${task.lifecycle === 'done' ? 'green' : 'blue'}`}>
            <CircleDot size={11} />
            {task.status}
          </span>
        )}
        <TaskPriorityBadge priority={task.priority} />
        {url ? (
          <PullRequestChip
            url={url}
            status={prByUrl[url]}
            onOpen={(link) => void window.benri.openExternalUrl(link)}
          />
        ) : (
          current.workspace.prNumber !== null && (
            <span>
              <GitPullRequest size={12} /> PR #{current.workspace.prNumber}
            </span>
          )
        )}
      </div>
      {task.title !== task.id && <h4 className="overview-task-title">{task.title}</h4>}
      {(showAssignee || task.updatedAt) && (
        <div className="overview-inline">
          {showAssignee && (
            <span className="overview-inline">
              <User size={13} /> Assignee
              <strong>
                {task.assignee || 'Unassigned'}
                {current.isMine && ' (you)'}
              </strong>
            </span>
          )}
          {task.updatedAt && <span>Updated {task.updatedAt}</span>}
        </div>
      )}
      {task.description && <TaskText text={task.description} />}
      {task.labels.length > 0 && (
        <div className="overview-inline">
          {task.labels.map((label) => (
            <span key={label} className="badge badge-gray">
              {label}
            </span>
          ))}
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

export function WorkspaceTask({ current, projectId, tasks, connected, prByUrl }: Props) {
  const task = connected && tasks?.fetchedAt ? current.task : null;
  const sync = connected && !!tasks?.configured;
  const { refresh, failed, busy } = useTaskRefresh(projectId, tasks, sync);
  const error = connected && (failed || !!tasks?.error);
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
          <ParentTask task={task} tasks={tasks} />
          <TaskDetails
            task={task}
            current={current}
            prByUrl={prByUrl}
            showAssignee={!!tasks.config?.gomind.fields.assignee}
          />
          <Subtasks task={task} tasks={tasks} />
          <Dependencies task={task} tasks={tasks} />
          {tasks.config?.gomind.fields.comments && (
            <RecentComments
              key={task.subject}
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
