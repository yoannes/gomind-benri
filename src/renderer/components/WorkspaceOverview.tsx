import {
  AlertCircle,
  Bot,
  Clock,
  FolderGit2,
  Globe,
  Layers,
  Loader2,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import type { PullRequestStatus } from '../../shared/pull-request';
import { taskChatScope } from '../../shared/task-chat';
import type {
  GomindAuthStatus,
  ProjectConfig,
  ProjectTasksSnapshot,
  TerminalInfo,
} from '../../shared/types';
import { formatIdleDuration } from '../../shared/workflow';
import type { EnrichedWorkspace } from '../use-workspace-list';
import { TaskChat } from './TaskChat';
import { TaskPanel } from './TaskPanel';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { workspaceRemovalTitle } from './use-workspace-removal';
import { WorkspaceCode } from './WorkspaceCode';
import './workspace-overview.css';

interface Props {
  project: ProjectConfig;
  sharedOwner?: string | null;
  onManageAccounts: () => void;
  current: EnrichedWorkspace;
  tasks: ProjectTasksSnapshot | null;
  gomind?: GomindAuthStatus;
  prByUrl: Record<string, PullRequestStatus>;
  nowMs: number;
  autoRefresh: boolean;
  connected?: boolean;
  onLaunch?: (kind: 'agent' | 'terminal' | 'autopilot') => void;
  onOpenFile?: WorkspaceFileTabs['open'];
  onRemove?: () => void;
  onSetupStarted?: (terminal: TerminalInfo) => void;
  hasSetupScript?: boolean;
  relayConnected: boolean;
  removing: boolean;
  children: ReactNode;
}

function OverviewActions({
  onLaunch,
  onRemove,
  onRunSetup,
  setupRunning,
  relayConnected,
  removing,
  current,
}: Pick<Props, 'onLaunch' | 'onRemove' | 'relayConnected' | 'removing' | 'current'> & {
  onRunSetup?: () => void;
  setupRunning: boolean;
}) {
  if (!onLaunch && !onRemove && !onRunSetup && !removing) return null;
  return (
    <div className="overview-actions">
      {onLaunch && (
        <>
          <button type="button" className="btn btn-primary" onClick={() => onLaunch('terminal')}>
            <Terminal size={14} /> New terminal
          </button>
          <button type="button" className="btn" onClick={() => onLaunch('agent')}>
            <Bot size={14} /> New agent
          </button>
          {relayConnected && (
            <button type="button" className="btn" onClick={() => onLaunch('autopilot')}>
              <Workflow size={14} /> Autopilot
            </button>
          )}
        </>
      )}
      {onRunSetup && (
        <button
          type="button"
          className="btn"
          disabled={setupRunning}
          title="Run workspaceCreate.setup from benri.yaml in this worktree"
          onClick={onRunSetup}
        >
          {setupRunning ? <Loader2 size={14} className="spin" /> : <Wrench size={14} />}
          {setupRunning ? 'Running setup…' : 'Run setup'}
        </button>
      )}
      {removing ? (
        <button type="button" className="btn btn-danger" disabled>
          <Loader2 size={14} className="spin" /> Removing…
        </button>
      ) : (
        onRemove && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={onRemove}
            aria-label={`Remove workspace ${current.workspace.name}`}
            title={workspaceRemovalTitle(current.attention)}
          >
            <Trash2 size={14} /> Remove
          </button>
        )
      )}
    </div>
  );
}

function WorkspaceSessions({
  current,
  onLaunch,
  removing,
  children,
}: Pick<Props, 'current' | 'onLaunch' | 'removing' | 'children'>) {
  const { workspace, attention } = current;
  const idle = attention.idleMinutes;
  return (
    <section className="overview-panel">
      <div className="overview-heading">
        <h3>
          <Layers size={15} /> Sessions
        </h3>
        {idle !== null && (
          <span className="overview-inline">
            <Clock size={12} />{' '}
            {idle < 1 ? 'Active now' : `Last active ${formatIdleDuration(idle)} ago`}
          </span>
        )}
      </div>
      {attention.reason && attention.kind !== 'in_review' && (
        <p className="overview-warning">{attention.reason}</p>
      )}
      {children || <p>No terminals, chats, or Autopilot runs in this workspace.</p>}
      {!onLaunch && (
        <p role="status">
          {removing
            ? 'Workspace removal in progress.'
            : 'A workspace path and a connected runtime are required to start a session.'}
        </p>
      )}
      {workspace.ports.length > 0 && (
        <div className="overview-inline">
          <Globe size={13} /> Ports
          <span className="mono">{workspace.ports.map(({ port }) => port).join(', ')}</span>
        </div>
      )}
    </section>
  );
}

export function WorkspaceOverview(props: Props) {
  const { project, current, tasks, gomind, sharedOwner } = props;
  const { workspace, task } = current;
  const scope =
    task && tasks?.fetchedAt && tasks.collection && gomind?.connected
      ? taskChatScope(project, workspace, task, tasks.collection, gomind, sharedOwner)
      : null;
  return (
    <div className="overview-page">
      <OverviewContent {...props} />
      {scope && task && !props.removing && workspace.path && (
        <TaskChat
          key={scope}
          scope={scope}
          project={project}
          workspaceId={workspace.id}
          task={task}
          connected={props.relayConnected}
          onManageAccounts={props.onManageAccounts}
        />
      )}
    </div>
  );
}

function OverviewContent(props: Props) {
  const {
    project: { id: projectId },
    current,
    tasks,
    gomind,
    prByUrl,
    nowMs,
    autoRefresh,
    removing,
    hasSetupScript,
    onSetupStarted,
  } = props;
  const { workspace, isRoot } = current;
  const [setupRunning, setSetupRunning] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const canRunSetup = Boolean(
    hasSetupScript && !isRoot && workspace.path && !removing && props.onLaunch
  );
  const handleRunSetup = canRunSetup
    ? () => {
        if (setupRunning) return;
        setSetupRunning(true);
        setSetupError(null);
        void window.benri
          .runWorkspaceSetup(projectId, workspace.id)
          .then((res) => {
            if (!res.ok) setSetupError(res.error);
            else if (res.terminal) onSetupStarted?.(res.terminal);
          })
          .catch((err) => {
            setSetupError(err instanceof Error ? err.message : 'Could not run setup script.');
          })
          .finally(() => setSetupRunning(false));
      }
    : undefined;
  return (
    <div className="workspace-overview">
      <div className="overview-content">
        <header className="overview-header">
          <div>
            <h2>
              <FolderGit2 size={21} />
              {workspace.repoName && workspace.repoName !== workspace.name && (
                <span>{workspace.repoName} / </span>
              )}
              {workspace.name}
              {isRoot && <span className="badge badge-gray">Root</span>}
            </h2>
            {workspace.path && <p className="mono">{workspace.path}</p>}
          </div>
          <OverviewActions
            onLaunch={props.onLaunch}
            onRemove={props.onRemove}
            onRunSetup={handleRunSetup}
            setupRunning={setupRunning}
            relayConnected={props.relayConnected}
            removing={removing}
            current={current}
          />
        </header>
        {setupError && (
          <div className="banner banner-error" role="alert">
            <div className="banner-body">
              <AlertCircle size={15} />
              <div className="banner-detail">{setupError}</div>
            </div>
          </div>
        )}
        {workspace.comment && <p className="overview-note">{workspace.comment}</p>}
        <div className="overview-columns">
          <div className="overview-column">
            <TaskPanel
              key={JSON.stringify([gomind?.mcpUrl, gomind?.clientId, tasks?.collection])}
              projectId={projectId}
              task={current.task}
              isMine={current.isMine}
              workspace={workspace}
              tasks={tasks}
              connected={!!gomind?.connected}
              prByUrl={prByUrl}
            />
            <WorkspaceSessions current={current} removing={removing} onLaunch={props.onLaunch}>
              {props.children}
            </WorkspaceSessions>
          </div>
          <div className="overview-column">
            {!workspace.path || removing ? (
              <section className="overview-panel">
                <h3>
                  <FolderGit2 size={15} /> Working tree
                </h3>
                <p>
                  {removing
                    ? 'Git updates paused during removal.'
                    : 'No Git checkout for this workspace.'}
                </p>
              </section>
            ) : (
              <WorkspaceCode
                projectId={projectId}
                workspace={workspace}
                onOpenFile={props.onOpenFile}
                nowMs={nowMs}
                autoRefresh={autoRefresh}
                connected={props.connected ?? true}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
