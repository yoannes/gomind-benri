import {
  AlertCircle,
  AlertTriangle,
  Box,
  LoaderCircle,
  Search,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { formatTime } from '../format-time';
import type { Dashboard, ProjectViewProps } from '../use-dashboard';
import { ContainerTable } from './ContainerTable';
import { SharedActivityButton } from './SharedActivity';
import { AgentStateBadge, TerminalStatusBadge } from './StatusBadge';

function offlineAction(accessIssue: boolean, checkSharedRelay: boolean) {
  if (accessIssue) return { section: 'project' as const, label: 'Check team access' };
  if (checkSharedRelay) return { section: 'relay' as const, label: 'Check relay' };
  return { section: 'server' as const, label: 'Edit connection' };
}

function ConnectingCachedBanner({
  serverAddress,
  cachedAt,
}: {
  serverAddress: string;
  cachedAt: string;
}) {
  return (
    <div className="banner banner-info" role="status">
      <div className="banner-body">
        <LoaderCircle size={16} className="spin" style={{ flexShrink: 0, marginTop: 1 }} />
        <div>
          <div className="banner-title">Connecting to {serverAddress}…</div>
          <div className="banner-detail">
            Showing cached state{cachedAt ? ` from ${cachedAt}` : ''} while reconnecting.
          </div>
        </div>
      </div>
    </div>
  );
}

function DisconnectedBanner({ dashboard, selectedProject }: ProjectViewProps) {
  const { snapshot, setSettings } = dashboard;
  if (!snapshot || snapshot.connected) return null;
  const cachedAt = snapshot.stale ? formatTime(snapshot.fetchedAt) : '';
  if (snapshot.overallHealth === 'loading') {
    return snapshot.stale ? (
      <ConnectingCachedBanner serverAddress={selectedProject.serverAddress} cachedAt={cachedAt} />
    ) : null;
  }
  const accessIssue = snapshot.relay?.sharedFailure === 'access';
  const checkSharedRelay = snapshot.relay?.sharedFailure === 'relay';
  const detail =
    (selectedProject.sharedRelay && snapshot.relay?.error) ||
    snapshot.connectionError ||
    'SSH connection failed';
  const staleNote = snapshot.stale
    ? `Showing last synced state${cachedAt ? ` from ${cachedAt}` : ''}. Actions are paused until reconnected.`
    : null;
  const action = offlineAction(accessIssue, checkSharedRelay);
  return (
    <div className="banner banner-error" role="alert">
      <div className="banner-body">
        <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 1 }} />
        <div>
          <div className="banner-title">
            {checkSharedRelay || accessIssue
              ? 'Shared relay unavailable'
              : 'Cannot connect to remote server'}
          </div>
          <div className="banner-detail">{detail}</div>
          {staleNote && <div className="banner-note">{staleNote}</div>}
        </div>
      </div>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => setSettings({ project: selectedProject, section: action.section })}
      >
        {action.label}
      </button>
    </div>
  );
}

export function ProjectAlerts({ dashboard, selectedProject }: ProjectViewProps) {
  const { snapshot, setSettings, showContainers } = dashboard;

  return (
    <>
      <DisconnectedBanner dashboard={dashboard} selectedProject={selectedProject} />

      {snapshot?.connected && snapshot.relay?.state === 'error' && (
        <div className="banner banner-warn">
          <div className="banner-body">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Server relay error</div>
              <div className="banner-detail">
                {snapshot.relay.error ?? 'Failed to initialize server relay.'}
              </div>
            </div>
          </div>
        </div>
      )}

      {snapshot?.connected && snapshot.gitWorktrees?.error && (
        <div className="banner banner-warn">
          <div className="banner-body">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Cannot list Git worktrees</div>
              <div className="banner-detail">{snapshot.gitWorktrees.error}</div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setSettings({ project: selectedProject, section: 'workspaces' })}
          >
            Edit Workspaces
          </button>
        </div>
      )}

      {snapshot?.connected && showContainers && !snapshot.containerRuntime.available && (
        <div className="banner banner-warn">
          <div className="banner-body">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Container runtime unavailable</div>
              <div className="banner-detail">
                {snapshot.containerRuntime.error ?? 'Docker / Podman not detected.'}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function DashboardToolbar({ dashboard }: { dashboard: Dashboard }) {
  const {
    activeTab,
    setActiveTab,
    kpis,
    showTerminals,
    showContainers,
    search,
    setSearch,
    autopilot,
  } = dashboard;
  const autopilotFlowCount = autopilot.configSnap?.config?.flows.length ?? 0;

  return (
    <div className="toolbar">
      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Overview
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'workspaces' ? 'active' : ''}`}
          onClick={() => setActiveTab('workspaces')}
        >
          Workspaces
          <span className="tab-count">{kpis.totalWorkspaces}</span>
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'autopilot' ? 'active' : ''}`}
          onClick={() => setActiveTab('autopilot')}
        >
          Autopilot
          <span className="tab-count">{autopilotFlowCount}</span>
        </button>
        {showTerminals && (
          <button
            type="button"
            className={`tab-btn ${activeTab === 'terminals' ? 'active' : ''}`}
            onClick={() => setActiveTab('terminals')}
          >
            Terminal list
            <span className="tab-count">{kpis.totalTerminals}</span>
          </button>
        )}
        {showContainers && (
          <button
            type="button"
            className={`tab-btn ${activeTab === 'containers' ? 'active' : ''}`}
            onClick={() => setActiveTab('containers')}
          >
            Containers
            <span className="tab-count">{kpis.totalContainers}</span>
          </button>
        )}
      </div>

      <SharedActivityButton name="Project activity" />
      <div className="search-box">
        <Search size={13} style={{ color: 'var(--text-muted)' }} />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={
            !showTerminals ? 'Filter workspaces…' : 'Filter workspaces, terminals, containers...'
          }
        />
      </div>
    </div>
  );
}

export function ProjectTerminals({ dashboard, selectedProject }: ProjectViewProps) {
  const { activeTab, sessionTabs, setPendingCloseTerminal } = dashboard;
  const filteredTerminals = sessionTabs.filtered;

  return (
    <>
      {activeTab === 'terminals' && (
        <section className="section">
          <div className="section-header">
            <h2 className="section-title">
              <TerminalIcon size={15} />
              All Terminals ({filteredTerminals.length})
            </h2>
          </div>

          {filteredTerminals.length === 0 ? (
            <div className="empty-state-box">No terminals found.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Terminal</th>
                    <th>Workspace</th>
                    <th>Terminal State</th>
                    <th>Agent</th>
                    <th>Last Activity</th>
                    <th style={{ textAlign: 'right' }}>Screen</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTerminals.map(({ terminal, workspaceName, workspaceId }) => (
                    <tr key={terminal.handle}>
                      <td>
                        <div className="cell-primary">{terminal.title}</div>
                        <div className="cell-sub">{terminal.handle}</div>
                      </td>
                      <td>{workspaceName}</td>
                      <td>
                        <TerminalStatusBadge status={terminal.status} />
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {terminal.agentIdentity && (
                            <span className="badge badge-purple">{terminal.agentIdentity}</span>
                          )}
                          {terminal.agentState ? (
                            <AgentStateBadge state={terminal.agentState} />
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>—</span>
                          )}
                        </div>
                      </td>
                      <td
                        style={{
                          maxWidth: 320,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {terminal.lastReply ||
                          terminal.lastPrompt ||
                          terminal.preview ||
                          terminal.command ||
                          '—'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              sessionTabs.openSession(terminal, workspaceName, workspaceId)
                            }
                          >
                            Screen
                          </button>
                          {dashboard.snapshot?.connected && (
                            <button
                              type="button"
                              className="btn btn-icon btn-sm session-remove"
                              aria-label={`Remove ${terminal.title}`}
                              title="Remove from card (keeps log in History)"
                              onClick={() =>
                                setPendingCloseTerminal({
                                  projectId: selectedProject.id,
                                  terminal,
                                  workspaceName,
                                })
                              }
                            >
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </>
  );
}

export function ProjectContainers({ dashboard, selectedProject }: ProjectViewProps) {
  const {
    showContainers,
    activeTab,
    filteredContainers,
    isContainerScoped,
    containerScope,
    setContainerScope,
    projectContainers,
    snapshot,
    containerFilter,
    setContainerFilter,
    setInspector,
  } = dashboard;

  return (
    <>
      {showContainers && (activeTab === 'overview' || activeTab === 'containers') && (
        <section className="section">
          <div className="section-header">
            <h2 className="section-title">
              <Box size={15} />
              Containers Health ({filteredContainers.length})
            </h2>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {isContainerScoped && (
                <div className="tabs">
                  <button
                    type="button"
                    className={`tab-btn ${containerScope === 'project' ? 'active' : ''}`}
                    onClick={() => setContainerScope('project')}
                  >
                    {selectedProject.name} ({projectContainers.length})
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${containerScope === 'all' ? 'active' : ''}`}
                    onClick={() => setContainerScope('all')}
                  >
                    All host ({snapshot?.containers.length ?? 0})
                  </button>
                </div>
              )}

              <div className="tabs">
                {(['all', 'unhealthy', 'running', 'stopped'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`tab-btn ${containerFilter === f ? 'active' : ''}`}
                    onClick={() => setContainerFilter(f)}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <ContainerTable
            key={`${selectedProject.id}:${activeTab}:${containerScope}:${containerFilter}`}
            containers={filteredContainers}
            initialLimit={activeTab === 'overview' ? 3 : undefined}
            onInspectLogs={(container) =>
              setInspector({
                kind: 'container',
                projectId: selectedProject.id,
                container,
              })
            }
          />
        </section>
      )}
    </>
  );
}
