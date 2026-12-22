import { AlertCircle, AlertTriangle, Box, Search, Terminal as TerminalIcon, X } from 'lucide-react';
import type { Dashboard, ProjectViewProps } from '../use-dashboard';
import { ContainerTable } from './ContainerTable';
import { SharedActivityButton } from './SharedActivity';
import { AgentStateBadge, TerminalStatusBadge } from './StatusBadge';
export function ProjectAlerts({ dashboard, selectedProject }: ProjectViewProps) {
  const { snapshot, setSettings, direct, showContainers } = dashboard;

  return (
    <>
      {snapshot && !snapshot.connected && (
        <div className="banner banner-error">
          <div className="banner-body">
            <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Cannot connect to remote server</div>
              <div className="banner-detail">
                {(selectedProject.sharedRelay && snapshot.relay?.error) ||
                  snapshot.connectionError ||
                  'SSH connection failed'}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setSettings({ project: selectedProject, section: 'connection' })}
          >
            {selectedProject.sharedRelay ? 'Check shared server' : 'Edit Connection'}
          </button>
        </div>
      )}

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

      {snapshot?.connected && direct && snapshot.gitWorktrees?.error && (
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

      {snapshot?.connected && !direct && !snapshot.orcaRuntime.running && (
        <div className="banner banner-warn">
          <div className="banner-body">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Orca CLI status unavailable</div>
              <div className="banner-detail">
                {snapshot.orcaRuntime.error ??
                  'Check the Orca runtime on the host or enter a Git repository path in Workspaces.'}
              </div>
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
    direct,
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
            direct && !showTerminals
              ? 'Filter workspaces…'
              : 'Filter workspaces, terminals, containers...'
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
                          <button
                            type="button"
                            className="btn btn-icon btn-sm session-remove"
                            aria-label={`Remove ${terminal.title}`}
                            title={
                              terminal.source === 'benri'
                                ? 'Remove from card (keeps log in History)'
                                : 'Close terminal in Orca'
                            }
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
                    {selectedProject.orcaRepoName || 'Project'} ({projectContainers.length})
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
