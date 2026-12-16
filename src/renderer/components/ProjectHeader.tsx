import {
  Brain,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Clock,
  Cpu,
  FolderGit2,
  History,
  LoaderCircle,
  Network,
  Pause,
  RefreshCw,
  Server,
  Settings,
  Trash2,
  Users,
} from 'lucide-react';
import { useId } from 'react';
import {
  type GomindAuthStatus,
  type HostMetrics,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectSnapshot,
  providerLabel,
  type RelayStatus,
} from '../../shared/types';
import type { SettingsSection } from './ProjectSettings';
import { ProviderIcon } from './ProviderIcon';
import { ProjectHealthDot } from './StatusBadge';
import './project-header.css';

interface Props {
  project: ProjectConfig;
  snapshot: ProjectSnapshot | null;
  gomind: GomindAuthStatus | null;
  autoRefresh: boolean;
  polling: boolean;
  updatedAt: string;
  onHistory: () => void;
  onSettings: (section: SettingsSection) => void;
  onDelete: () => void;
}

function Accounts({
  project,
  gomind,
  onSettings,
}: Pick<Props, 'project' | 'gomind' | 'onSettings'>) {
  const id = useId();
  const providers = PROVIDER_KINDS.filter((provider) => project[`${provider}AccountId`]);
  const user = gomind?.connected ? gomind.user : null;

  return (
    <>
      <button type="button" className="btn btn-sm accounts-toggle" popoverTarget={id}>
        <span className="account-icons" aria-hidden="true">
          {gomind?.connected && <Brain className="gomind-mark" />}
          {providers.map((provider) => (
            <ProviderIcon key={provider} provider={provider} />
          ))}
          {!gomind?.connected && !providers.length && <Users />}
        </span>
        Accounts
        <ChevronDown size={13} />
      </button>
      <section className="project-accounts" id={id} popover="auto" aria-label="Project accounts">
        <section>
          <div className="account-heading">
            <Brain size={16} className="gomind-mark" />
            Gomind
            <button
              type="button"
              popoverTarget={id}
              popoverTargetAction="hide"
              onClick={() => onSettings('gomind')}
              aria-label="Manage Gomind connection"
            >
              Manage
            </button>
          </div>
          {user && (user.name || user.email) ? (
            <div className="gomind-identity" title={gomind?.mcpUrl}>
              <strong>{user.name || user.email}</strong>
              {user.orgName && <span> · {user.orgName}</span>}
              {user.name && user.email && <div>{user.email}</div>}
            </div>
          ) : gomind?.connected ? (
            <div title={gomind.mcpUrl}>MCP connected · {gomind.toolCount ?? 0} tools</div>
          ) : (
            <div>Not connected</div>
          )}
        </section>
        <section>
          <div className="account-heading">
            AI providers
            <button
              type="button"
              popoverTarget={id}
              popoverTargetAction="hide"
              onClick={() => onSettings('providers')}
              aria-label="Manage AI providers"
            >
              Manage
            </button>
          </div>
          {providers.length ? (
            <dl>
              {providers.map((provider) => {
                const accountId = project[`${provider}AccountId`];
                return (
                  <div key={provider} title={accountId}>
                    <dt>
                      <ProviderIcon provider={provider} />
                      {providerLabel(provider)}
                    </dt>
                    <dd>{project[`${provider}AccountLabel`] || accountId}</dd>
                  </div>
                );
              })}
            </dl>
          ) : (
            <div>No accounts selected</div>
          )}
        </section>
      </section>
    </>
  );
}

function Relay({ relay }: { relay: RelayStatus }) {
  const { state, version, sha256Short, installAction, error } = relay;
  const details = ['benri-relay', version && `v${version}`, sha256Short, state, installAction];
  return (
    <span title={error || details.filter(Boolean).join(' · ')}>
      {state === 'connected' ? (
        <CheckCircle2 color="var(--green)" />
      ) : state === 'error' || state === 'disconnected' ? (
        <CircleAlert color={state === 'error' ? 'var(--red)' : 'var(--amber)'} />
      ) : (
        <LoaderCircle className="spin" />
      )}
      <span>Relay {state === 'connected' && version ? `v${version}` : state}</span>
    </span>
  );
}

function Services({ snapshot, direct }: { snapshot: ProjectSnapshot; direct: boolean }) {
  const { orcaRuntime: orca, relay, gitWorktrees } = snapshot;
  const available = direct ? gitWorktrees?.error === null : orca.running;
  return (
    <div className="project-services">
      <span
        title={
          direct
            ? gitWorktrees?.error || undefined
            : [orca.binaryUsed, orca.error].filter(Boolean).join(' · ')
        }
      >
        {available ? <CheckCircle2 color="var(--green)" /> : <CircleAlert color="var(--amber)" />}
        {direct
          ? available
            ? 'Git connected'
            : gitWorktrees
              ? 'Git unavailable'
              : 'Checking Git…'
          : available
            ? 'Orca running'
            : 'Orca offline'}
      </span>
      {relay && <Relay relay={relay} />}
    </div>
  );
}

function Usage({
  label,
  percent,
  value,
  details,
}: {
  label: string;
  percent: number | null;
  value: string;
  details?: string;
}) {
  const reading = percent === null ? value : `${value} (${percent}%)`;
  return (
    <span
      className="host-stat host-usage"
      title={[`${label}: ${reading}`, details].filter(Boolean).join('\n')}
    >
      <span className="usage-label">{label}</span>
      {percent !== null && (
        <>
          <meter
            aria-label={label}
            aria-valuetext={reading}
            value={percent}
            max={100}
            high={90}
            optimum={0}
          />
          <strong>{percent}%</strong>
        </>
      )}
      <span className={percent !== null ? 'usage-detail' : undefined}>{value}</span>
    </span>
  );
}

function HostStrip({ host }: { host: HostMetrics }) {
  const memoryUsed = host.memUsedMb !== null ? `${(host.memUsedMb / 1024).toFixed(1)} / ` : '';
  const diskDetails = host.diskDevice
    ? [host.diskDevice, host.diskPath].filter(Boolean).join('\n')
    : host.diskPath
      ? `Cannot read disk usage for ${host.diskPath}`
      : 'Project folder unavailable';
  return (
    <div className="host-strip">
      <span className="host-stat" title={`${host.hostname} (${host.os})`}>
        <Server size={13} />
        <strong>{host.hostname}</strong> {host.os}
      </span>
      <span className="host-stat" title={`Load averages: ${host.loadAvg}`}>
        <Cpu size={13} /> Load <strong>{host.loadAvg}</strong>
      </span>
      {host.memTotalMb !== null && (
        <Usage
          label="RAM"
          percent={host.memPercent}
          value={`${memoryUsed}${(host.memTotalMb / 1024).toFixed(1)} GB`}
        />
      )}
      <Usage
        label={host.diskMount ? `Disk ${host.diskMount}` : 'Disk'}
        percent={host.diskUsedPercent}
        value={host.diskSummary}
        details={diskDetails}
      />
      <span className="host-stat" title={`Uptime: ${host.uptimeText}`}>
        <Clock size={13} /> Uptime <strong>{host.uptimeText}</strong>
      </span>
    </div>
  );
}

function ProjectIdentity({ project, snapshot }: Pick<Props, 'project' | 'snapshot'>) {
  const health = snapshot?.overallHealth ?? 'loading';
  const address = `${project.sshUser ? `${project.sshUser}@` : ''}${project.serverAddress}`;
  const tailscale = project.connectionType === 'tailscale';
  const repoName = project.repositoryPath?.split('/').filter(Boolean).pop() || project.orcaRepoName;
  return (
    <div className="project-identity">
      <div className="project-heading">
        <h1 title={project.name}>{project.name}</h1>
        <span className="project-health">
          <ProjectHealthDot health={health} />
          {health}
        </span>
      </div>
      {snapshot && <Services snapshot={snapshot} direct={Boolean(project.repositoryPath)} />}
      <div className="project-target">
        <span title={`${tailscale ? 'Tailscale' : 'SSH'} · ${address}`}>
          {tailscale ? <Network size={13} /> : <Server size={13} />}
          <span className="mono">{address}</span>
        </span>
        {repoName && (
          <span
            title={
              project.repositoryPath ||
              [project.orcaRepoName, project.orcaRepoPath].filter(Boolean).join(' · ')
            }
          >
            <FolderGit2 size={13} />
            <span>{repoName}</span>
          </span>
        )}
      </div>
    </div>
  );
}

export function ProjectHeader({
  project,
  snapshot,
  gomind,
  autoRefresh,
  polling,
  updatedAt,
  onHistory,
  onSettings,
  onDelete,
}: Props) {
  return (
    <>
      <header className="topbar project-header">
        <ProjectIdentity project={project} snapshot={snapshot} />
        <div className="topbar-right">
          <div
            className="project-sync"
            title={snapshot ? `Updated ${updatedAt} (${snapshot.durationMs} ms)` : undefined}
          >
            <span>
              {autoRefresh || polling ? (
                <RefreshCw size={12} color="var(--green)" className={polling ? 'spin' : ''} />
              ) : (
                <Pause size={12} />
              )}
              {polling
                ? 'Syncing…'
                : autoRefresh
                  ? `Auto ${project.pollIntervalSec || 5}s`
                  : 'Paused'}
            </span>
            {snapshot ? (
              <time dateTime={snapshot.fetchedAt}>Updated {updatedAt}</time>
            ) : (
              'Awaiting data'
            )}
          </div>
          <button
            type="button"
            className="btn btn-sm project-history"
            onClick={onHistory}
            aria-label="Session history"
            title="Session history"
          >
            <History size={15} />
          </button>
          <Accounts project={project} gomind={gomind} onSettings={onSettings} />
          <button
            type="button"
            className="btn btn-sm project-settings"
            onClick={() => onSettings('connection')}
            aria-label="Project settings"
            title="Project settings"
          >
            <Settings size={15} />
            <span>Settings</span>
          </button>
          <button
            type="button"
            className="btn btn-sm project-delete"
            onClick={onDelete}
            aria-label="Delete project"
            title="Delete project"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </header>
      {snapshot?.host && <HostStrip host={snapshot.host} />}
    </>
  );
}
