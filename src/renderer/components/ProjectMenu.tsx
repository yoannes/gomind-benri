import {
  ArrowUpCircle,
  Brain,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Ellipsis,
  FolderGit2,
  History,
  LoaderCircle,
  Pause,
  RefreshCw,
  Settings,
  Trash2,
  Users,
} from 'lucide-react';
import { useId } from 'react';
import {
  DEFAULT_POLL_INTERVAL_SEC,
  type GomindAuthStatus,
  PROVIDER_KINDS,
  type ProjectConfig,
  type ProjectSnapshot,
  providerLabel,
  type RelayStatus,
} from '../../shared/types';
import { formatTime } from '../format-time';
import { needsRelayUpdate, relayUpdateLabel, relayUpdateTarget } from '../relay-update';
import type { SettingsSection } from './ProjectSettings';
import { ProviderIcon } from './ProviderIcon';
import { ProjectHealthDot } from './StatusBadge';
import './project-menu.css';

interface Props {
  project: ProjectConfig;
  snapshot?: ProjectSnapshot;
  gomind?: GomindAuthStatus;
  autoRefresh: boolean;
  polling: boolean;
  onHistory: () => void;
  onSettings: (section: SettingsSection) => void;
  onDelete: () => void;
}

function Accounts({
  project,
  gomind,
  menuId,
  onSettings,
}: Pick<Props, 'project' | 'gomind' | 'onSettings'> & { menuId: string }) {
  const id = useId();
  const providers = PROVIDER_KINDS.filter((provider) => project[`${provider}AccountId`]);
  const user = gomind?.connected ? gomind.user : null;

  return (
    <>
      <button type="button" className="accounts-toggle" popoverTarget={id}>
        <Users size={15} />
        Accounts
        <span className="account-icons" aria-hidden="true">
          {gomind?.connected && <Brain className="gomind-mark" />}
          {providers.map((provider) => (
            <ProviderIcon key={provider} provider={provider} />
          ))}
        </span>
        <ChevronRight size={14} />
      </button>
      <section className="project-accounts" id={id} popover="auto" aria-label="Project accounts">
        <section>
          <div className="account-heading">
            <Brain size={16} className="gomind-mark" />
            Gomind
            <button
              type="button"
              popoverTarget={menuId}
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
              popoverTarget={menuId}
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

function RelayIcon({
  state,
  updateNeeded,
}: {
  state: RelayStatus['state'];
  updateNeeded: boolean;
}) {
  if (updateNeeded) return <ArrowUpCircle color="var(--amber)" />;
  if (state === 'connected') return <CheckCircle2 color="var(--green)" />;
  if (state === 'error' || state === 'disconnected') {
    return <CircleAlert color={state === 'error' ? 'var(--red)' : 'var(--amber)'} />;
  }
  return <LoaderCircle className="spin" />;
}

function Relay({ relay }: { relay: RelayStatus }) {
  const { state, version, sha256Short, installAction, error } = relay;
  const updateNeeded = needsRelayUpdate(relay);
  const details = ['benri-relay', version && `v${version}`, sha256Short, state, installAction];
  const tooltip = updateNeeded
    ? relayUpdateLabel(relay)
    : error || details.filter(Boolean).join(' · ');
  const versionText = state === 'connected' && version ? `v${version}` : state;
  return (
    <span className={updateNeeded ? 'project-relay-outdated' : undefined} title={tooltip}>
      <RelayIcon state={state} updateNeeded={updateNeeded} />
      <span>
        Relay {versionText}
        {updateNeeded ? ' · update' : ''}
      </span>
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

function ProjectStatus({
  project,
  snapshot,
  autoRefresh,
  polling,
}: Pick<Props, 'project' | 'snapshot' | 'autoRefresh' | 'polling'>) {
  const health = snapshot?.overallHealth ?? 'loading';
  const repoName = project.repositoryPath?.split('/').filter(Boolean).pop() || project.orcaRepoName;
  const updatedAt = formatTime(snapshot?.fetchedAt);
  return (
    <div className="project-menu-status">
      <div>
        <span title={project.repositoryPath || project.orcaRepoPath}>
          <FolderGit2 size={14} />
          <strong>{repoName || project.name}</strong>
        </span>
        <span className="project-health">
          <ProjectHealthDot health={health} />
          {health}
        </span>
      </div>
      {snapshot && <Services snapshot={snapshot} direct={Boolean(project.repositoryPath)} />}
      <div title={snapshot ? `Updated ${updatedAt} (${snapshot.durationMs} ms)` : undefined}>
        <span>
          {autoRefresh || polling ? (
            <RefreshCw size={12} color="var(--green)" className={polling ? 'spin' : ''} />
          ) : (
            <Pause size={12} />
          )}
          {polling
            ? 'Syncing…'
            : autoRefresh
              ? `Auto ${project.pollIntervalSec || DEFAULT_POLL_INTERVAL_SEC}s`
              : 'Paused'}
        </span>
        {snapshot ? (
          <time dateTime={snapshot.fetchedAt}>Updated {updatedAt}</time>
        ) : (
          'Awaiting data'
        )}
      </div>
    </div>
  );
}

export function ProjectMenu(props: Props) {
  const { project, snapshot, gomind, onHistory, onSettings, onDelete } = props;
  const id = useId();
  const relay = snapshot?.relay;
  const relayUpdate = relay && needsRelayUpdate(relay) ? relay : null;
  const updateTarget = relayUpdate ? relayUpdateTarget(relayUpdate) : null;
  return (
    <>
      <button
        type="button"
        className="project-menu-toggle"
        data-update={relayUpdate ? 'true' : undefined}
        popoverTarget={id}
        aria-label={`Project actions for ${project.name}`}
        title={
          relayUpdate ? `Project actions · ${relayUpdateLabel(relayUpdate)}` : 'Project actions'
        }
      >
        <Ellipsis size={17} />
      </button>
      <section className="project-menu" popover="auto" id={id} aria-label={project.name}>
        <ProjectStatus {...props} />
        {relayUpdate && (
          <button
            type="button"
            className="project-relay-action"
            popoverTarget={id}
            popoverTargetAction="hide"
            onClick={() => onSettings('relay')}
          >
            <ArrowUpCircle size={15} />
            <span>Update relay</span>
            {updateTarget && <span className="project-relay-target mono">{updateTarget}</span>}
          </button>
        )}
        <button type="button" popoverTarget={id} popoverTargetAction="hide" onClick={onHistory}>
          <History size={15} />
          Session history
        </button>
        <Accounts project={project} gomind={gomind} menuId={id} onSettings={onSettings} />
        <button
          type="button"
          popoverTarget={id}
          popoverTargetAction="hide"
          onClick={() => onSettings('connection')}
        >
          <Settings size={15} />
          Project settings
        </button>
        <hr />
        <button
          type="button"
          className="project-delete"
          popoverTarget={id}
          popoverTargetAction="hide"
          onClick={onDelete}
        >
          <Trash2 size={15} />
          Delete project
        </button>
      </section>
    </>
  );
}
