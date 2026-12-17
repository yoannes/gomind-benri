import {
  Ban,
  Bot,
  CirclePause,
  Folder,
  GitBranch,
  Layers,
  LoaderCircle,
  type LucideIcon,
  MessagesSquare,
  Terminal,
} from 'lucide-react';
import { type AgentState, type OrcaWorkspaceInfo, providerLabel } from '../../shared/types';
import { type SessionRow, sessionAgent, workspaceSessions } from '../workspace-sessions';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  workspace: OrcaWorkspaceInfo;
  projectName: string;
  root: boolean;
  nowMs: number;
  selected: boolean;
  onSelect: () => void;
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

function workspaceAgents(sessions: SessionRow[]) {
  return sessions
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

export function SidebarWorkspace({
  workspace,
  projectName,
  root,
  nowMs,
  selected,
  onSelect,
}: Props) {
  const sessions = workspaceSessions(workspace);
  const { count, icon: SessionIcon, label } = sessionCount(sessions);
  const agents = workspaceAgents(sessions);
  const status = agents[0]?.status;
  const age = activityAge(workspace.lastActivityAt, nowMs);
  const Icon = workspace.kind === 'folder' ? Folder : GitBranch;
  const repo = workspace.repoName || projectName;
  const branch = workspace.branch || (workspace.kind === 'git-worktree' ? 'Detached HEAD' : null);
  const description = [
    root && 'Root',
    repo,
    branch,
    age && `Last activity ${age === 'now' ? age : `${age} ago`}`,
    label,
    ...agents.map((agent) => agent.label),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <button
      type="button"
      className="sidebar-workspace"
      aria-label={workspace.name}
      aria-description={description}
      aria-current={selected}
      onClick={onSelect}
      title={[workspace.name, description, workspace.path].filter(Boolean).join('\n')}
    >
      <span className="sidebar-workspace-heading">
        <Icon size={14} />
        <span className="sidebar-workspace-name">{workspace.name}</span>
        {root && <span className="sidebar-workspace-root">Root</span>}
        {status ? (
          <span
            className="sidebar-workspace-status"
            data-state={agents[0].state}
            title={status.label}
          >
            <status.icon size={14} />
          </span>
        ) : (
          age && <time dateTime={workspace.lastActivityAt ?? undefined}>{age}</time>
        )}
      </span>
      <span className="sidebar-workspace-meta">
        <span className="sidebar-workspace-badge">{branch ?? repo}</span>
        <AgentIcons agents={agents} />
        {count > 0 && (
          <span className="sidebar-workspace-terminals" title={label}>
            <SessionIcon size={13} />
            {count}
          </span>
        )}
      </span>
    </button>
  );
}
