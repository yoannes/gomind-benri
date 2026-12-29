import type {
  AgentState,
  ContainerHealth,
  ProjectOverallHealth,
  TerminalStatus,
} from '../../shared/types';

export function ProjectHealthDot({ health }: { health: ProjectOverallHealth }) {
  const cls =
    health === 'healthy'
      ? 'dot-green'
      : health === 'degraded'
        ? 'dot-amber'
        : health === 'unhealthy' || health === 'offline'
          ? 'dot-red'
          : 'dot-blue';
  return <span className={`dot ${cls}`} title={health} />;
}

export function TaskPriorityBadge({
  priority,
  label,
}: {
  priority: string | null;
  label?: string;
}) {
  if (!priority) return null;
  const tone = priority === 'p0' ? 'red' : priority === 'p1' ? 'amber' : 'gray';
  return (
    <span className={`badge badge-${tone}`}>
      {label && `${label} `}
      {/^p\d+$/.test(priority) ? priority.toUpperCase() : priority}
    </span>
  );
}

export function ContainerHealthBadge({ health }: { health: ContainerHealth }) {
  const map: Record<ContainerHealth, { cls: string; label: string }> = {
    healthy: { cls: 'badge-green', label: 'healthy' },
    running: { cls: 'badge-green', label: 'running' },
    starting: { cls: 'badge-amber', label: 'starting' },
    restarting: { cls: 'badge-amber', label: 'restarting' },
    paused: { cls: 'badge-gray', label: 'paused' },
    unhealthy: { cls: 'badge-red', label: 'unhealthy' },
    dead: { cls: 'badge-red', label: 'dead' },
    exited: { cls: 'badge-gray', label: 'exited' },
    unknown: { cls: 'badge-gray', label: 'unknown' },
  };
  const item = map[health] ?? map.unknown;
  return <span className={`badge ${item.cls}`}>{item.label}</span>;
}

export function TerminalStatusBadge({ status }: { status: TerminalStatus }) {
  if (status === 'running') {
    return <span className="badge badge-green">running</span>;
  }
  if (status === 'exited') {
    return <span className="badge badge-gray">exited</span>;
  }
  return <span className="badge badge-gray">unknown</span>;
}

export function AgentStateBadge({ state }: { state: AgentState }) {
  const map: Record<AgentState, { cls: string; label: string }> = {
    working: { cls: 'badge-blue', label: 'working' },
    waiting: { cls: 'badge-amber', label: 'waiting input' },
    blocked: { cls: 'badge-red', label: 'blocked' },
    idle: { cls: 'badge-green', label: 'idle' },
    done: { cls: 'badge-purple', label: 'done' },
    exited: { cls: 'badge-gray', label: 'exited' },
    unknown: { cls: 'badge-gray', label: 'unknown' },
  };
  const item = map[state] ?? map.unknown;
  return <span className={`badge ${item.cls}`}>{item.label}</span>;
}
