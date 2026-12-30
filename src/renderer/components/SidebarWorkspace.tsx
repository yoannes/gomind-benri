import {
  Ban,
  Bot,
  CirclePause,
  CornerDownRight,
  GitBranch,
  Layers,
  LoaderCircle,
  type LucideIcon,
  MessagesSquare,
  Terminal,
  Workflow,
} from 'lucide-react';
import { type AgentState, providerLabel, type WorkspaceInfo } from '../../shared/types';
import {
  type SessionRow,
  sessionAgent,
  sessionRow,
  workspaceSessions,
} from '../workspace-sessions';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  workspace: WorkspaceInfo;
  displayName: string;
  parentId?: string;
  parentTitle?: string;
  projectName: string;
  root: boolean;
  nowMs: number;
  selected: boolean;
  creating?: boolean;
  removing: boolean;
  onSelect: () => void;
}

interface CreatingRowProps {
  displayName: string;
  badge: string;
  fullName: string;
  path?: string;
}

function CreatingWorkspaceRow({ displayName, badge, fullName, path }: CreatingRowProps) {
  const description = 'Creating workspace';
  return (
    <button
      type="button"
      className="sidebar-workspace"
      data-creating="true"
      disabled
      aria-label={fullName}
      aria-description={description}
      title={[fullName, description, path].filter(Boolean).join('\n')}
    >
      <span className="sidebar-workspace-heading">
        <GitBranch size={14} />
        <span className="sidebar-workspace-name">{displayName}</span>
        <span className="sidebar-workspace-status" data-state="creating" title={description}>
          <LoaderCircle size={14} />
        </span>
      </span>
      <span className="sidebar-workspace-meta">
        <span className="sidebar-workspace-badge">{badge}</span>
        <span className="sidebar-workspace-creating">Creating workspace</span>
      </span>
    </button>
  );
}

export function SidebarCreatingWorkspace({
  taskId,
  displayName,
  badge,
}: {
  taskId: string;
  displayName: string;
  badge: string;
}) {
  const fullName = displayName === taskId ? displayName : `${displayName} · ${taskId}`;
  return <CreatingWorkspaceRow displayName={displayName} badge={badge} fullName={fullName} />;
}

const activity: Partial<Record<AgentState, { priority: number; icon: LucideIcon; label: string }>> =
  {
    blocked: { priority: 3, icon: Ban, label: 'Blocked' },
    waiting: { priority: 2, icon: CirclePause, label: 'Needs input' },
    working: { priority: 1, icon: LoaderCircle, label: 'Working' },
  };

function activityAge(timestamp: string | null | undefined, nowMs: number) {
  if (!timestamp) return null;
  const minutes = Math.floor((nowMs - Date.parse(timestamp)) / 60_000);
  if (!Number.isFinite(minutes)) return null;
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function activeAutopilotAgents(workspace: WorkspaceInfo): SessionRow[] {
  const run = workspace.autopilot;
  if (run && !run.archived && run.status === 'running') return [];
  return workspace.agents
    .filter(
      (agent) =>
        Boolean(agent.autopilot) &&
        !agent.archived &&
        !agent.projectChat &&
        Boolean(agent.sessionId) &&
        Boolean(activity[agent.state])
    )
    .map((agent) => sessionRow(agent, workspace.name, workspace.id));
}

function workspaceAgents(workspace: WorkspaceInfo, sessions: SessionRow[]) {
  return [...sessions, ...activeAutopilotAgents(workspace)]
    .map(sessionAgent)
    .filter((agent) => agent !== null)
    .map((agent) => {
      const name = agent.provider ? providerLabel(agent.provider) : agent.identity || 'Agent';
      const status = activity[agent.state];
      return { ...agent, status, label: `${name} · ${status?.label ?? agent.state}` };
    })
    .sort((a, b) => (b.status?.priority ?? 0) - (a.status?.priority ?? 0));
}

const MAX_AGENT_ICONS = 3;

function AgentIcons({ agents }: { agents: ReturnType<typeof workspaceAgents> }) {
  if (!agents.length) return null;
  const extra = agents.length - MAX_AGENT_ICONS;
  return (
    <span className="sidebar-workspace-agents">
      {agents.slice(0, MAX_AGENT_ICONS).map(({ key, provider, state, status, label }) => (
        <span key={key} data-state={status && state} title={label}>
          {provider ? <ProviderIcon provider={provider} /> : <Bot size={14} />}
        </span>
      ))}
      {extra > 0 && <span>+{extra}</span>}
    </span>
  );
}

function sessionCount(sessions: SessionRow[]) {
  const count = sessions.length;
  const terminals = sessions.filter((row) => row.kind === 'terminal').length;
  const icon = terminals === 0 ? MessagesSquare : terminals === count ? Terminal : Layers;
  return { count, icon, label: `${count} session${count === 1 ? '' : 's'}` };
}

function resolveAutopilotSidebarStatus(workspace: WorkspaceInfo) {
  const run = workspace.autopilot;
  if (!run || run.archived) return null;
  if (run.status === 'failed') {
    return { icon: Ban, label: 'Autopilot failed', state: 'blocked' as const };
  }
  if (run.status === 'running') {
    return {
      icon: LoaderCircle,
      label: `Autopilot running (${(run.currentStepIndex ?? 0) + 1}/${run.steps.length})`,
      state: 'working' as const,
    };
  }
  return null;
}

function resolveSidebarStatus(
  workspace: WorkspaceInfo,
  agents: ReturnType<typeof workspaceAgents>,
  removing: boolean
) {
  if (removing) {
    return { icon: LoaderCircle, label: 'Removing workspace', state: 'removing' as const };
  }
  if (agents[0]?.status) {
    return { icon: agents[0].status.icon, label: agents[0].status.label, state: agents[0].state };
  }
  return resolveAutopilotSidebarStatus(workspace);
}

function AutopilotSidebarBadge({ workspace }: { workspace: WorkspaceInfo }) {
  const state =
    workspace.autopilot && !workspace.autopilot.archived ? workspace.autopilot.status : null;
  if (!state) return null;
  const color =
    state === 'failed'
      ? 'var(--red)'
      : state === 'running'
        ? 'var(--accent-hover)'
        : 'var(--text-muted)';
  return (
    <span
      title={`Autopilot: ${state}`}
      style={{ display: 'inline-flex', alignItems: 'center', color }}
    >
      <Workflow size={12} />
    </span>
  );
}

function parentContext(parentId?: string, parentTitle?: string) {
  if (!parentId) return null;
  return parentTitle ? `${parentId} · ${parentTitle}` : parentId;
}

function sidebarDescription(parts: {
  removing: boolean;
  root: boolean;
  parentLabel: string | null;
  repo: string;
  branch: string | null;
  workspaceName: string;
  age: string | null;
  label: string;
  agents: ReturnType<typeof workspaceAgents>;
}) {
  const { removing, root, parentLabel, repo, branch, workspaceName, age, label, agents } = parts;
  return [
    removing && 'Removing workspace',
    root && 'Root',
    parentLabel && `Subtask of ${parentLabel}`,
    repo,
    branch !== workspaceName && branch,
    age && `Last activity ${age === 'now' ? age : `${age} ago`}`,
    label,
    ...agents.map((agent) => agent.label),
  ]
    .filter(Boolean)
    .join(' · ');
}

function SidebarParentBadge({
  parentId,
  parentLabel,
}: {
  parentId?: string;
  parentLabel: string | null;
}) {
  if (!parentId) return null;
  return (
    <span
      className="sidebar-workspace-parent mono"
      title={parentLabel ? `Subtask of ${parentLabel}` : undefined}
    >
      <CornerDownRight size={10} />
      {parentId}
    </span>
  );
}

function SidebarWorkspaceMeta({
  badge,
  removing,
  parentId,
  parentLabel,
  workspace,
  agents,
  count,
  label,
  sessionIcon: SessionIcon,
}: {
  badge: string;
  removing: boolean;
  parentId?: string;
  parentLabel: string | null;
  workspace: WorkspaceInfo;
  agents: ReturnType<typeof workspaceAgents>;
  count: number;
  label: string;
  sessionIcon: LucideIcon;
}) {
  return (
    <span className="sidebar-workspace-meta">
      <span className="sidebar-workspace-badge">{badge}</span>
      {removing ? (
        <span className="sidebar-workspace-removing">Removing…</span>
      ) : (
        <>
          <SidebarParentBadge parentId={parentId} parentLabel={parentLabel} />
          <AutopilotSidebarBadge workspace={workspace} />
          <AgentIcons agents={agents} />
          {count > 0 && (
            <span className="sidebar-workspace-terminals" title={label}>
              <SessionIcon size={13} />
              {count}
            </span>
          )}
        </>
      )}
    </span>
  );
}

export function SidebarWorkspace({
  workspace,
  displayName,
  parentId,
  parentTitle,
  projectName,
  root,
  nowMs,
  selected,
  creating = false,
  removing,
  onSelect,
}: Props) {
  const fullName =
    displayName === workspace.name ? displayName : `${displayName} · ${workspace.name}`;
  const repo = workspace.repoName || projectName;
  const branch = workspace.branch || 'Detached HEAD';
  if (creating && !removing) {
    return (
      <CreatingWorkspaceRow
        displayName={displayName}
        badge={branch}
        fullName={fullName}
        path={workspace.path}
      />
    );
  }
  const sessions = workspaceSessions(workspace);
  const { count, icon: SessionIcon, label } = sessionCount(sessions);
  const agents = workspaceAgents(workspace, sessions);
  const status = resolveSidebarStatus(workspace, agents, removing);
  const age = activityAge(workspace.lastActivityAt, nowMs);
  const parentLabel = parentContext(parentId, parentTitle);
  const description = sidebarDescription({
    removing,
    root,
    parentLabel,
    repo,
    branch,
    workspaceName: workspace.name,
    age,
    label,
    agents,
  });

  return (
    <button
      type="button"
      className="sidebar-workspace"
      data-removing={removing || undefined}
      aria-label={fullName}
      aria-description={description}
      aria-current={selected}
      onClick={onSelect}
      title={[fullName, description, workspace.path].filter(Boolean).join('\n')}
    >
      <span className="sidebar-workspace-heading">
        <GitBranch size={14} />
        <span className="sidebar-workspace-name">{displayName}</span>
        {root && <span className="sidebar-workspace-root">Root</span>}
        {status ? (
          <span className="sidebar-workspace-status" data-state={status.state} title={status.label}>
            <status.icon size={14} />
          </span>
        ) : (
          age && <time dateTime={workspace.lastActivityAt ?? undefined}>{age}</time>
        )}
      </span>
      <SidebarWorkspaceMeta
        badge={branch}
        removing={removing}
        parentId={parentId}
        parentLabel={parentLabel}
        workspace={workspace}
        agents={agents}
        count={count}
        label={label}
        sessionIcon={SessionIcon}
      />
    </button>
  );
}
