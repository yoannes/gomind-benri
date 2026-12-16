import {
  Activity,
  Box,
  FolderGit2,
  Pause,
  Play,
  Plus,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { ProjectOverallHealth, ProjectSnapshot } from '../../shared/types';
import type { Dashboard } from '../use-dashboard';
import { ProjectHealthDot } from './StatusBadge';

function ProjectMetrics({ snap, direct }: { snap: ProjectSnapshot | undefined; direct: boolean }) {
  const { wsCount, containerOk, containerTotal, termCount } = projectMetrics(snap);

  return (
    <div className="project-metrics">
      <span className="project-metric-pill" title="Workspaces">
        <FolderGit2 size={11} />
        {snap ? wsCount : '—'}
      </span>
      {!direct && (
        <span className="project-metric-pill" title="Orca Terminals">
          <TerminalIcon size={11} />
          {snap ? termCount : '—'}
        </span>
      )}
      {(!direct || snap?.containerRuntime.runtime || snap?.containerRuntime.available) && (
        <span className="project-metric-pill" title="Healthy / Total Containers">
          <Box size={11} />
          {snap ? `${containerOk}/${containerTotal}` : '—'}
        </span>
      )}
    </div>
  );
}

function projectMetrics(snap: ProjectSnapshot | undefined) {
  const wsCount = snap?.workspaces.length ?? 0;
  const containerIds = snap?.projectContainerIds;
  const projContainerList = snap
    ? Array.isArray(containerIds)
      ? snap.containers.filter((c) => containerIds.includes(c.id))
      : snap.containers
    : [];
  const containerOk = projContainerList.filter(
    (c) => c.health === 'healthy' || c.health === 'running'
  ).length;
  const containerTotal = projContainerList.length;
  const termCount =
    (snap?.workspaces.reduce((acc, w) => acc + w.terminals.length, 0) ?? 0) +
    (snap?.orphanTerminals.length ?? 0);
  return { wsCount, containerOk, containerTotal, termCount };
}

export function ProjectSidebar({ dashboard }: { dashboard: Dashboard }) {
  const {
    projects,
    setSettings,
    snapshots,
    selectedId,
    setSelectedId,
    handleToggleAutoRefresh,
    autoRefresh,
  } = dashboard;

  return (
    <aside className="sidebar">
      <div className="sidebar-drag">
        <div className="brand">
          <Activity size={16} style={{ color: 'var(--accent)' }} />
          <span>Benri</span>
          <span className="brand-tag">Factory</span>
        </div>
      </div>

      <div className="sidebar-header">
        <span className="sidebar-title">Projects ({projects.length})</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => setSettings({ project: null, section: 'connection' })}
        >
          <Plus size={13} />
          Add
        </button>
      </div>

      <div className="project-list">
        {projects.length === 0 ? (
          <div style={{ padding: '16px 8px', color: 'var(--text-muted)', fontSize: 12 }}>
            No projects yet. Add a remote SSH or Tailscale server to monitor.
          </div>
        ) : (
          projects.map((proj) => {
            const snap = snapshots[proj.id];
            const health: ProjectOverallHealth = snap?.overallHealth ?? 'loading';

            return (
              <button
                key={proj.id}
                type="button"
                className={`project-item ${proj.id === selectedId ? 'selected' : ''}`}
                onClick={() => setSelectedId(proj.id)}
              >
                <div className="project-item-top">
                  <div className="project-name-row">
                    <ProjectHealthDot health={health} />
                    <span className="project-name">{proj.name}</span>
                  </div>
                  <span className="badge badge-gray" style={{ fontSize: 10 }}>
                    {proj.connectionType === 'tailscale' ? 'TS' : 'SSH'}
                  </span>
                </div>

                <div className="project-addr">
                  {proj.sshUser ? `${proj.sshUser}@` : ''}
                  {proj.serverAddress}
                </div>

                <ProjectMetrics snap={snap} direct={Boolean(proj.repositoryPath)} />
              </button>
            );
          })
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="btn btn-sm"
          style={{ width: '100%' }}
          onClick={() => void handleToggleAutoRefresh()}
          title={autoRefresh ? 'Pause automatic polling' : 'Resume automatic polling'}
        >
          {autoRefresh ? <Pause size={12} /> : <Play size={12} />}
          {autoRefresh ? 'Auto-sync: On' : 'Auto-sync: Paused'}
        </button>
      </div>
    </aside>
  );
}
