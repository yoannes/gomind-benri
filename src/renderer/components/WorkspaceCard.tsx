import {
  AlertTriangle,
  Ban,
  Bot,
  Box,
  ChevronDown,
  Circle,
  CircleCheck,
  CircleDot,
  CircleHelp,
  CirclePause,
  CirclePlay,
  CircleStop,
  Clock,
  CornerDownRight,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Globe,
  Link2,
  ListTree,
  Loader,
  Loader2,
  type LucideIcon,
  MessageSquare,
  MessagesSquare,
  Monitor,
  Send,
  Terminal as TerminalIcon,
  Trash2,
  User,
  Workflow,
  X,
} from 'lucide-react';
import { type Ref, useState } from 'react';
import type { PullRequestStatus } from '../../shared/pull-request';
import type {
  AgentState,
  ContainerInfo,
  GomindTaskComment,
  GomindTaskInfo,
  OrcaAgentInfo,
  OrcaTerminalInfo,
  OrcaWorkspaceInfo,
  TerminalStatus,
  WorkflowConfig,
} from '../../shared/types';
import {
  allConfiguredStatuses,
  formatIdleDuration,
  type WorkspaceAttentionInfo,
} from '../../shared/workflow';
import { sessionTitle, standaloneAgents } from '../workspace-sessions';
import { PullRequestChip } from './PullRequestChip';
import { SharedActivityButton } from './SharedActivity';
import { ContainerHealthBadge, TaskPriorityBadge } from './StatusBadge';

interface Props {
  ref?: Ref<HTMLElement>;
  projectId: string;
  workspace: OrcaWorkspaceInfo;
  containersById: Map<string, ContainerInfo>;
  task?: GomindTaskInfo | null;
  parentTask?: GomindTaskInfo | null;
  subtasks?: GomindTaskInfo[];
  workflowConfig?: WorkflowConfig | null;
  attention?: WorkspaceAttentionInfo;
  isMine?: boolean;
  onInspectSession: (
    session: OrcaTerminalInfo | OrcaAgentInfo,
    workspaceName: string,
    workspaceId: string
  ) => void;
  onCloseTerminal?: (terminal: OrcaTerminalInfo) => void;
  onInspectContainer: (container: ContainerInfo) => void;
  onRunSkill?: () => void;
  onRunAutopilot?: () => void;
  onOpenAutopilot?: () => void;
  onCreateAgent?: () => void;
  onCreateTerminal?: () => void;
  onRemoveWorkspace?: () => void;
  skillPending?: boolean;
  prStatus?: PullRequestStatus | null;
}

interface SessionProps {
  session: OrcaAgentInfo | OrcaTerminalInfo;
  expanded: boolean;
  onInspect?: () => void;
  onRemove?: () => void;
  removing?: boolean;
}

const sessionStates: Record<
  AgentState | TerminalStatus,
  { icon: LucideIcon; label: string; color?: string }
> = {
  working: { icon: Loader, label: 'Working', color: 'var(--accent-hover)' },
  waiting: { icon: CirclePause, label: 'Needs input', color: 'var(--amber)' },
  blocked: { icon: Ban, label: 'Blocked', color: 'var(--red)' },
  running: { icon: CirclePlay, label: 'Running', color: 'var(--green)' },
  done: { icon: CircleCheck, label: 'Done' },
  idle: { icon: Circle, label: 'Idle' },
  exited: { icon: CircleStop, label: 'Exited' },
  unknown: { icon: CircleHelp, label: 'Unknown' },
};

function ParentBreadcrumb({
  task,
  parentTask,
}: {
  task?: GomindTaskInfo | null;
  parentTask?: GomindTaskInfo | null;
}) {
  if (!task?.parentId) return null;
  const id = parentTask?.id ?? task.parentId;
  const title = parentTask && parentTask.title !== parentTask.id ? parentTask.title : null;
  const label = title ? `${id} · ${title}` : id;
  return (
    <div className="workspace-parent" title={`Subtask of ${label}`}>
      <CornerDownRight size={12} />
      <span className="mono">{id}</span>
      {title && <span className="workspace-parent-title">{title}</span>}
    </div>
  );
}

function SubtasksBadge({ subtasks }: { subtasks?: GomindTaskInfo[] }) {
  if (!subtasks?.length) return null;
  const done = subtasks.filter((child) => child.lifecycle === 'done').length;
  const summary = subtasks
    .map((child) => `${child.id} (${child.status ?? 'no status'})`)
    .join(', ');
  return (
    <span className="badge badge-gray" title={`Subtasks: ${summary}`}>
      <ListTree size={11} />
      {done}/{subtasks.length} subtask{subtasks.length === 1 ? '' : 's'}
    </span>
  );
}

function autopilotPillLabel(run: NonNullable<OrcaWorkspaceInfo['autopilot']>): string {
  if (run.status === 'running') {
    return `Autopilot ${(run.currentStepIndex ?? 0) + 1}/${run.steps.length}`;
  }
  if (run.status === 'failed') return 'Autopilot failed';
  if (run.status === 'succeeded') return 'Autopilot passed';
  return 'Autopilot stopped';
}

function AutopilotWorkspacePill({
  autopilot,
  onOpen,
}: {
  autopilot: OrcaWorkspaceInfo['autopilot'];
  onOpen?: () => void;
}) {
  if (!autopilot || autopilot.archived || !onOpen) return null;
  return (
    <button
      type="button"
      className={`autopilot-ws-pill ${autopilot.status}`}
      onClick={onOpen}
      title={`Open Autopilot "${autopilot.flowName}" (${autopilot.status})`}
    >
      {autopilot.status === 'running' ? (
        <Loader2 size={11} className="spin" />
      ) : (
        <Workflow size={11} />
      )}
      <span>{autopilotPillLabel(autopilot)}</span>
    </button>
  );
}

function latestActivity(session: SessionProps['session']) {
  if (session.lastReply) return { label: 'Reply', text: session.lastReply };
  if (session.lastPrompt) return { label: 'Prompt', text: session.lastPrompt };
  if ('handle' in session) {
    if (session.preview) return { label: 'Output', text: session.preview };
    if (session.command) return { label: 'Command', text: session.command };
  }
  return null;
}

// Keep the original text in Details, including any code and Markdown.
function replyPreview(text: string) {
  return text
    .trimStart()
    .split('\n', 1)[0]
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function sessionSummary(session: SessionProps['session']) {
  const terminal = 'handle' in session;
  const type = terminal ? session.agentIdentity : session.agentType;
  const title = sessionTitle(session);
  const activity = latestActivity(session);
  const action = terminal ? 'Screen' : session.kind === 'chat' ? 'Chat' : 'Transcript';

  // A terminal can be running while its agent is waiting for input.
  const agentState = terminal ? session.agentState : session.state;
  const state = terminal && (!agentState || agentState === 'unknown') ? session.status : agentState;
  return { type, title, activity, action, state };
}

function SessionRow({ session, expanded, onInspect, onRemove, removing }: SessionProps) {
  const { type, title, activity, action, state } = sessionSummary(session);
  const terminal = 'handle' in session;
  const { icon: StateIcon, label, color } = sessionStates[state ?? 'unknown'];

  function renderActions() {
    return (
      <>
        {(onInspect || onRemove) && (
          <div className="session-actions">
            {onInspect && (
              <button
                type="button"
                className="btn btn-sm session-inspect"
                onClick={onInspect}
                aria-label={`${action} for ${title}`}
              >
                {terminal ? <Monitor size={13} /> : <MessagesSquare size={13} />}
                {action}
              </button>
            )}
            {onRemove && (
              <button
                type="button"
                className="btn btn-icon btn-sm session-remove"
                disabled={removing}
                onClick={onRemove}
                aria-label={`Remove ${title}`}
                title={
                  session.source === 'benri'
                    ? 'Remove from card (keeps log in History)'
                    : 'Close terminal in Orca'
                }
              >
                {removing ? <Loader2 size={12} className="spin" /> : <X size={13} />}
              </button>
            )}
          </div>
        )}
      </>
    );
  }

  function renderActivity() {
    return (
      <>
        {activity && activity.text !== title && (
          <div className="session-activity" title={expanded ? undefined : activity.label}>
            {expanded &&
              session.lastReply &&
              session.lastPrompt &&
              session.lastPrompt !== title && (
                <div>
                  <strong>Prompt</strong>
                  {session.lastPrompt}
                </div>
              )}
            {expanded && <strong>{activity.label}</strong>}
            {!expanded && session.lastReply ? replyPreview(activity.text) : activity.text}
          </div>
        )}
      </>
    );
  }

  function renderIdentity() {
    return (
      <div className="session-identity">
        {terminal ? <TerminalIcon size={15} /> : <Bot size={15} />}
        <span className="session-title" title={title}>
          {title}
        </span>
        {session.source === 'benri' && <span className="session-type">benri</span>}
        {type && type !== title && <span className="session-type">{type}</span>}
        {expanded && !terminal && <span>{session.kind}</span>}
        {expanded && terminal && session.handle !== title && (
          <span className="mono">{session.handle}</span>
        )}
        {expanded && terminal && state !== session.status && <span>Terminal {session.status}</span>}
      </div>
    );
  }

  return (
    <div className="session-row">
      {renderIdentity()}

      {renderActivity()}

      <div className="session-state" style={{ color }}>
        <StateIcon size={14} />
        {label}
        {!expanded && terminal && state !== session.status && session.status !== 'running' && (
          <span>Terminal {session.status}</span>
        )}
      </div>

      {renderActions()}
    </div>
  );
}

function Details({ expanded, workspace }: { expanded: boolean; workspace: OrcaWorkspaceInfo }) {
  return (
    <>
      {expanded && (
        <div className="workspace-details">
          {workspace.path && (
            <div className="mono">
              <FolderGit2 size={13} />
              {workspace.path}
            </div>
          )}
          {workspace.comment && (
            <div>
              <MessageSquare size={13} />
              {workspace.comment}
            </div>
          )}
          {workspace.ports.length > 1 && (
            <div className="mono">
              <Globe size={13} />
              {workspace.ports.map((p) => `:${p.port}`).join('  ')}
            </div>
          )}
        </div>
      )}
    </>
  );
}

function LaunchActions({
  onRunAutopilot,
  onCreateAgent,
  onCreateTerminal,
}: Pick<Props, 'onRunAutopilot' | 'onCreateAgent' | 'onCreateTerminal'>) {
  return (
    <>
      {onRunAutopilot && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={onRunAutopilot}
          title="Run an Autopilot flow in this workspace"
        >
          <Workflow size={12} />
          Autopilot
        </button>
      )}
      {onCreateAgent && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={onCreateAgent}
          title="Start a new agent in this workspace (Benri or Orca)"
        >
          <Bot size={12} />
          Agent
        </button>
      )}
      {onCreateTerminal && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={onCreateTerminal}
          title="Create a new terminal in this workspace (Benri or Orca)"
        >
          <TerminalIcon size={12} />
          Terminal
        </button>
      )}
    </>
  );
}

function containerHealth(linkedContainers: ContainerInfo[]) {
  const healthyContainerCount = linkedContainers.filter(
    (c) => c.health === 'healthy' || c.health === 'running'
  ).length;
  const hasUnhealthyContainer = linkedContainers.some(
    (c) => c.health === 'unhealthy' || c.health === 'dead' || c.oomKilled
  );
  const hasStartingContainer = linkedContainers.some(
    (c) => c.health === 'starting' || c.health === 'restarting'
  );
  const containersBadgeClass = hasUnhealthyContainer
    ? 'badge-red'
    : hasStartingContainer
      ? 'badge-amber'
      : healthyContainerCount === linkedContainers.length
        ? 'badge-green'
        : 'badge-gray';
  return { containersBadgeClass, healthyContainerCount };
}

function workspaceClass(workspace: OrcaWorkspaceInfo, attention: Props['attention']) {
  const needsAttention =
    attention?.kind === 'needs_input' ||
    workspace.terminals.some((t) => t.agentState === 'blocked' || t.agentState === 'waiting') ||
    workspace.agents.some((a) => a.state === 'blocked' || a.state === 'waiting');
  if (needsAttention) return 'workspace-card attention';
  if (attention?.kind === 'in_review') return 'workspace-card review';
  if (attention?.kind === 'idle_forgotten') return 'workspace-card idle-warn';
  if (attention?.kind === 'stale_stack') return 'workspace-card stale-warn';
  return 'workspace-card';
}

export function WorkspaceCard({
  ref,
  projectId,
  workspace,
  containersById,
  task,
  parentTask,
  subtasks,
  workflowConfig,
  attention,
  isMine,
  onInspectSession,
  onCloseTerminal,
  onInspectContainer,
  onRunSkill,
  onRunAutopilot,
  onOpenAutopilot,
  onCreateAgent,
  onCreateTerminal,
  onRemoveWorkspace,
  skillPending,
  prStatus,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [containersExpanded, setContainersExpanded] = useState(false);
  const [taskPanelOpen, setTaskPanelOpen] = useState(false);
  const [comments, setComments] = useState<GomindTaskComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsLoadedFor, setCommentsLoadedFor] = useState<string | null>(null);
  const [statusSaving, setStatusSaving] = useState(false);
  const [commentDraft, setCommentDraft] = useState('');
  const [commentSaving, setCommentSaving] = useState(false);
  const [taskError, setTaskError] = useState<string | null>(null);

  const issueKey = task?.id;
  const title = task?.title || workspace.name;
  const commentConfig = workflowConfig?.gomind.fields.comments;

  const handleToggleTaskPanel = async () => {
    const next = !taskPanelOpen;
    setTaskPanelOpen(next);
    if (next && task && commentsLoadedFor !== task.id) {
      setCommentsLoading(true);
      setTaskError(null);
      try {
        const res = await window.benri.getTaskComments(projectId, task.id);
        if (res.ok) {
          setComments(res.comments);
          setCommentsLoadedFor(task.id);
        } else {
          setTaskError(res.error ?? 'Could not load task comments.');
        }
      } catch (err) {
        setTaskError(err instanceof Error ? err.message : String(err));
      } finally {
        setCommentsLoading(false);
      }
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (!task || !newStatus || newStatus === task.status) return;
    setStatusSaving(true);
    setTaskError(null);
    try {
      const res = await window.benri.updateTaskStatus({
        projectId,
        taskId: task.id,
        newStatus,
      });
      if (!res.ok) {
        setTaskError(res.error ?? 'Failed to update task status.');
      }
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err));
    } finally {
      setStatusSaving(false);
    }
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!task || !commentDraft.trim() || commentSaving) return;
    setCommentSaving(true);
    setTaskError(null);
    try {
      const res = await window.benri.addTaskComment({
        projectId,
        taskId: task.id,
        text: commentDraft.trim(),
      });
      const { comment } = res;
      if (res.ok && comment) {
        setComments((prev) => [...prev, comment]);
        setCommentsLoadedFor(task.id);
        setCommentDraft('');
      } else {
        setTaskError(res.error ?? 'Failed to post comment.');
      }
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommentSaving(false);
    }
  };

  const isIdleForgotten = attention?.kind === 'idle_forgotten';
  const isStaleStack = attention?.kind === 'stale_stack';

  const linkedContainers = workspace.linkedContainerIds
    .map((id) => containersById.get(id))
    .filter((c): c is ContainerInfo => Boolean(c));

  const { containersBadgeClass, healthyContainerCount } = containerHealth(linkedContainers);

  const agents = standaloneAgents(workspace);
  const hasAutopilot = Boolean(workspace.autopilot && !workspace.autopilot.archived);
  const hasSessions = workspace.terminals.length > 0 || agents.length > 0 || hasAutopilot;
  const hasDetails =
    hasSessions || !!workspace.path || !!workspace.comment || workspace.ports.length > 1;

  function renderCommentList(task: GomindTaskInfo) {
    return (
      <>
        {commentsLoading ? (
          <div className="task-comments-empty">
            <Loader2 size={13} className="spin" />
            Loading comments from Gomind…
          </div>
        ) : comments.length === 0 ? (
          <div className="task-comments-empty">No comments on {task.id} yet.</div>
        ) : (
          <div className="task-comments-list">
            {comments.slice(-5).map((c) => (
              <div key={c.subject} className="task-comment-item">
                <div className="task-comment-meta">
                  <strong>{c.author || 'Unknown'}</strong>
                  {c.createdAt && <span className="mono">{c.createdAt}</span>}
                </div>
                <div className="task-comment-body">{c.body}</div>
              </div>
            ))}
          </div>
        )}
      </>
    );
  }

  function renderComments() {
    return (
      <>
        {taskError && (!taskPanelOpen || !commentConfig) && (
          <div className="task-inline-error">{taskError}</div>
        )}

        {task && commentConfig && taskPanelOpen && (
          <div className="workspace-task-panel">
            {renderCommentList(task)}

            {taskError && <div className="task-inline-error">{taskError}</div>}

            {commentConfig.subjectPattern && (
              <form className="task-comment-form" onSubmit={(e) => void handlePostComment(e)}>
                <input
                  type="text"
                  value={commentDraft}
                  onChange={(e) => setCommentDraft(e.target.value)}
                  placeholder={`Add a comment to ${task.id} in Gomind…`}
                  disabled={commentSaving}
                />
                <button
                  type="submit"
                  className="btn btn-sm btn-primary"
                  disabled={commentSaving || !commentDraft.trim()}
                >
                  {commentSaving ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                  Comment
                </button>
              </form>
            )}
          </div>
        )}
      </>
    );
  }

  function renderContainers() {
    return (
      <>
        {containersExpanded && linkedContainers.length > 0 && (
          <div className="workspace-containers-panel">
            {linkedContainers.map((c) => {
              const label = c.labels['com.docker.compose.service'] || c.name;
              return (
                <button
                  key={c.id}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onInspectContainer(c)}
                  title={`${c.name} • ${c.statusText} • CPU ${c.cpuText} • Mem ${c.memUsageText}`}
                >
                  <Box size={11} />
                  <span>{label}</span>
                  <ContainerHealthBadge health={c.health} />
                </button>
              );
            })}
          </div>
        )}
      </>
    );
  }

  function renderSessions() {
    return (
      <>
        {!hasSessions && workspace.kind !== 'git-worktree' && (
          <div className="workspace-empty-terms">No open terminals or agents</div>
        )}
        {hasSessions && (
          <div className="session-list">
            {agents.map((agent, idx) => (
              <SessionRow
                key={agent.sessionId ?? agent.paneKey ?? `agent-${idx}`}
                session={agent}
                expanded={expanded}
                onInspect={
                  agent.sessionId
                    ? () => onInspectSession(agent, workspace.name, workspace.id)
                    : undefined
                }
              />
            ))}
            {workspace.terminals.map((term) => (
              <SessionRow
                key={term.handle}
                session={term}
                expanded={expanded}
                onInspect={() => onInspectSession(term, workspace.name, workspace.id)}
                onRemove={onCloseTerminal ? () => onCloseTerminal(term) : undefined}
              />
            ))}
          </div>
        )}
      </>
    );
  }

  function renderTaskActions() {
    return (
      <>
        {task ? (
          <>
            {renderTaskStatus(task)}
            {onRunSkill && (
              <button
                type="button"
                className="btn btn-sm skill-run-btn"
                disabled={skillPending}
                onClick={onRunSkill}
              >
                <CirclePlay size={13} />
                Run skill
              </button>
            )}
            <LaunchActions
              onRunAutopilot={onRunAutopilot}
              onCreateAgent={onCreateAgent}
              onCreateTerminal={onCreateTerminal}
            />
            {task.assignee && (
              <span className="task-meta-pill" title="Assignee in Gomind">
                <User size={12} />
                {task.assignee}
                {isMine && <span className="badge badge-blue">You</span>}
              </span>
            )}
            <TaskPriorityBadge priority={task.priority} />
            {task.prUrl && (
              <PullRequestChip
                url={task.prUrl}
                status={prStatus}
                onOpen={(url) => void window.benri.openExternalUrl(url)}
              />
            )}
          </>
        ) : (
          <>
            {workspace.workspaceStatus && (
              <span className="workspace-status">
                <CircleDot size={12} />
                <span>{workspace.workspaceStatus.replace(/[-_]/g, ' ')}</span>
              </span>
            )}
            <LaunchActions
              onRunAutopilot={onRunAutopilot}
              onCreateAgent={onCreateAgent}
              onCreateTerminal={onCreateTerminal}
            />
          </>
        )}
      </>
    );
  }

  function renderTaskStatus(task: GomindTaskInfo) {
    const statusOptions = workflowConfig ? allConfiguredStatuses(workflowConfig) : [];
    if (task.status && !statusOptions.includes(task.status)) {
      statusOptions.unshift(task.status);
    }
    return (
      <span className="task-status-wrap" title="Gomind task status (click to change)">
        {statusSaving ? <Loader2 size={12} className="spin" /> : <CircleDot size={12} />}
        <select
          className="task-status-select"
          aria-label={`Status for ${task.id}`}
          value={task.status ?? ''}
          disabled={statusSaving}
          onChange={(e) => void handleStatusChange(e.target.value)}
        >
          {!task.status && <option value="">No status</option>}
          {statusOptions.map((st) => (
            <option key={st} value={st}>
              {st.replace(/[-_]/g, ' ')}
            </option>
          ))}
        </select>
      </span>
    );
  }

  function renderTitle() {
    return (
      <h3 className="workspace-title" title={workspace.name}>
        {issueKey ? (
          <span className="workspace-key mono">{issueKey}</span>
        ) : (
          <FolderGit2 size={16} />
        )}
        <span className="workspace-name">{title}</span>
        {workspace.unread && (
          <span className="dot dot-amber" role="img" aria-label="Unread" title="Unread" />
        )}
        {isIdleForgotten && (
          <span className="badge badge-amber" title={attention?.reason ?? 'Idle agent'}>
            <Clock size={11} />
            {attention?.idleMinutes !== null && attention?.idleMinutes !== undefined
              ? `Idle ${formatIdleDuration(attention.idleMinutes)}`
              : 'No agent'}
          </span>
        )}
        {isStaleStack && (
          <span className="badge badge-purple" title={attention?.reason ?? 'Stale containers'}>
            <AlertTriangle size={11} />
            Stale stack
          </span>
        )}
        <AutopilotWorkspacePill autopilot={workspace.autopilot} onOpen={onOpenAutopilot} />
      </h3>
    );
  }

  function renderToggles() {
    return (
      <>
        {task && commentConfig && (
          <button
            type="button"
            className="workspace-details-toggle"
            aria-expanded={taskPanelOpen}
            onClick={() => void handleToggleTaskPanel()}
          >
            <MessageSquare size={12} />
            Comments{task.commentSubjects.length > 0 ? ` (${task.commentSubjects.length})` : ''}
            <ChevronDown size={13} />
          </button>
        )}
        {hasDetails && (
          <button
            type="button"
            className="workspace-details-toggle"
            aria-label={`Details for ${workspace.name}`}
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            Details <ChevronDown size={13} />
          </button>
        )}
      </>
    );
  }

  function renderWorkspaceLinks() {
    return (
      <>
        {(workspace.repoName || workspace.branch) && (
          <span className="workspace-repo">
            <GitBranch size={13} />
            <span>
              {workspace.repoName}
              {workspace.repoName && workspace.branch && ' / '}
              {workspace.branch && <span className="mono">{workspace.branch}</span>}
            </span>
          </span>
        )}
        {!task?.prUrl && workspace.prNumber !== null && (
          <span>
            <GitPullRequest size={13} />
            PR #{workspace.prNumber}
          </span>
        )}
        {workspace.issueRef && workspace.issueRef !== issueKey && <span>{workspace.issueRef}</span>}
        {task && task.dependsOn.length > 0 && (
          <span className="badge badge-gray" title={`Depends on ${task.dependsOn.join(', ')}`}>
            <Link2 size={11} />
            Depends on {task.dependsOn.join(', ')}
          </span>
        )}
        <SubtasksBadge subtasks={subtasks} />
        {workspace.ports.length > 0 && (
          <span>
            <Globe size={12} />
            {workspace.ports.length === 1
              ? `:${workspace.ports[0].port}`
              : `${workspace.ports.length} ports`}
          </span>
        )}
      </>
    );
  }

  return (
    <article
      ref={ref}
      tabIndex={ref ? -1 : undefined}
      aria-current={ref ? 'location' : undefined}
      className={workspaceClass(workspace, attention)}
      data-compact={hasDetails && !expanded}
      aria-label={workspace.name}
    >
      <div className="workspace-card-header">
        <div>
          <ParentBreadcrumb task={task} parentTask={parentTask} />
          {renderTitle()}

          <div className="workspace-meta">
            {renderTaskActions()}
            {renderWorkspaceLinks()}
            {renderToggles()}
            <SharedActivityButton
              target={{ projectId, workspaceId: workspace.id }}
              path={workspace.path}
              name={workspace.name}
            />
          </div>
        </div>

        {(linkedContainers.length > 0 || onRemoveWorkspace) && (
          <div className="workspace-header-actions">
            {linkedContainers.length > 0 && (
              <button
                type="button"
                className={`workspace-health ${containersBadgeClass}`}
                onClick={() => setContainersExpanded((prev) => !prev)}
                aria-expanded={containersExpanded}
                title={`${healthyContainerCount} of ${linkedContainers.length} containers healthy or running`}
              >
                <Box size={14} />
                <span className="mono">
                  {healthyContainerCount}/{linkedContainers.length}
                </span>
                {linkedContainers.length === 1 ? 'container' : 'containers'}
                <ChevronDown size={13} />
              </button>
            )}
            {onRemoveWorkspace && (
              <button
                type="button"
                className={`workspace-remove-btn${isStaleStack ? ' stale' : ''}`}
                onClick={onRemoveWorkspace}
                aria-label={`Remove workspace ${workspace.name}`}
                title={
                  isStaleStack ? 'Remove stale workspace and run archive hooks' : 'Remove workspace'
                }
              >
                <Trash2 size={13} />
                {isStaleStack && <span>Remove</span>}
              </button>
            )}
          </div>
        )}
      </div>

      {renderComments()}

      <Details expanded={expanded} workspace={workspace} />

      {renderContainers()}

      {renderSessions()}
    </article>
  );
}
