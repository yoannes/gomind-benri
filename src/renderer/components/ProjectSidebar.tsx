import { Box, FolderGit2, Pause, Play, Plus, Terminal as TerminalIcon } from 'lucide-react';
import { useMemo } from 'react';
import type { ProjectConfig, ProjectSnapshot } from '../../shared/types';
import { findParentTask } from '../../shared/workflow';
import type { Dashboard } from '../use-dashboard';
import { isRootWorkspace, workspaceTask } from '../use-workspace-list';
import { SidebarBrand } from './BenriBrand';
import { ProjectMenu } from './ProjectMenu';
import { SidebarWorkspace } from './SidebarWorkspace';
import { ProjectHealthDot } from './StatusBadge';
import './project-sidebar.css';

function ProjectMetrics({ snap, direct }: { snap: ProjectSnapshot | undefined; direct: boolean }) {
  const { wsCount, containerOk, containerTotal, termCount } = projectMetrics(snap);

  return (
    <span className="project-metrics">
      <span className="project-metric-pill" title="Workspaces">
        <FolderGit2 size={11} />
        {snap ? wsCount : '—'}
      </span>
      {(!direct || termCount > 0) && (
        <span className="project-metric-pill" title="Terminals">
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
    </span>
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

type SidebarState = Pick<
  Dashboard,
  | 'projects'
  | 'snapshots'
  | 'nowMs'
  | 'selectedId'
  | 'selectProject'
  | 'selectWorkspace'
  | 'selectedWorkspaceId'
  | 'gomindStatuses'
  | 'tasksSnapshots'
  | 'pollingIds'
  | 'setHistoryOpen'
  | 'setSettings'
  | 'handleDeleteProject'
  | 'handleToggleAutoRefresh'
  | 'autoRefresh'
>;

function ProjectItem({ project, dashboard }: { project: ProjectConfig; dashboard: SidebarState }) {
  const { selectedWorkspaceId, selectProject, selectWorkspace } = dashboard;
  const snapshot = dashboard.snapshots[project.id];
  const gomind = dashboard.gomindStatuses[project.id];
  const tasks = gomind?.connected ? dashboard.tasksSnapshots[project.id] : null;
  const selected = dashboard.selectedId === project.id;
  const address = `${project.sshUser ? `${project.sshUser}@` : ''}${project.serverAddress}`;
  const workspaces = useMemo(() => {
    if (!snapshot?.connected) return [];
    const allTasks = tasks?.fetchedAt ? tasks.tasks : [];
    return snapshot.workspaces.map((workspace) => {
      const task = tasks?.fetchedAt ? workspaceTask(workspace, tasks) : null;
      const title = task?.title.trim();
      const displayName = title && title !== task?.id ? title : workspace.name;
      const parentTask = task ? findParentTask(task, allTasks) : null;
      const parentId = task?.parentId;
      const parentTitle =
        parentTask && parentTask.title !== parentTask.id ? parentTask.title : undefined;
      return { workspace, displayName, parentId, parentTitle };
    });
  }, [snapshot, tasks]);

  return (
    <li>
      <div className="project-card">
        <button
          type="button"
          className="project-item"
          aria-current={selected}
          title={`Show ${project.name} dashboard · ${address}`}
          onClick={() => selectProject(project.id)}
        >
          <span className="project-item-top">
            <span className="project-name-row">
              <ProjectHealthDot health={snapshot?.overallHealth ?? 'loading'} />
              <span className="project-name">{project.name}</span>
            </span>
            <span className="badge badge-gray" style={{ fontSize: 10 }}>
              {project.connectionType === 'tailscale' ? 'TS' : 'SSH'}
            </span>
          </span>
          <span className="project-addr">{address}</span>
          <ProjectMetrics snap={snapshot} direct={Boolean(project.repositoryPath)} />
        </button>
        <ProjectMenu
          project={project}
          snapshot={snapshot}
          gomind={gomind}
          polling={dashboard.pollingIds.has(project.id)}
          autoRefresh={dashboard.autoRefresh}
          onHistory={() => {
            if (!selected) selectProject(project.id);
            dashboard.setHistoryOpen(true);
          }}
          onSettings={(section) => dashboard.setSettings({ project, section })}
          onDelete={() => void dashboard.handleDeleteProject(project)}
        />
      </div>
      {workspaces.length > 0 && (
        <ul className="sidebar-workspaces" aria-label={`Workspaces in ${project.name}`}>
          {workspaces.map(({ workspace, displayName, parentId, parentTitle }) => (
            <li key={workspace.id}>
              <SidebarWorkspace
                workspace={workspace}
                displayName={displayName}
                parentId={parentId}
                parentTitle={parentTitle}
                projectName={project.name}
                root={isRootWorkspace(workspace, project)}
                nowMs={dashboard.nowMs}
                selected={selected && selectedWorkspaceId === workspace.id}
                onSelect={() => selectWorkspace(project.id, workspace.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function ProjectSidebar({ dashboard }: { dashboard: SidebarState }) {
  const { projects, setSettings, handleToggleAutoRefresh, autoRefresh } = dashboard;

  return (
    <aside className="sidebar">
      <SidebarBrand />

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

      <ul className="project-list" aria-label="Projects">
        {projects.length === 0 ? (
          <li style={{ padding: '16px 8px', color: 'var(--text-muted)', fontSize: 12 }}>
            No projects yet. Add a remote SSH or Tailscale server to monitor.
          </li>
        ) : (
          projects.map((project) => (
            <ProjectItem key={project.id} project={project} dashboard={dashboard} />
          ))
        )}
      </ul>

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
