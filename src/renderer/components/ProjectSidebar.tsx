import {
  ArrowUpCircle,
  Box,
  ChevronRight,
  FolderGit2,
  Pause,
  Play,
  Plus,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type {
  GomindTaskInfo,
  ProjectConfig,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  WorkspaceInfo,
} from '../../shared/types';
import { findParentTask, taskWorkspaceNames } from '../../shared/workflow';
import { hasWorkingAgent, latestAgentActivityMs, toEpochMs } from '../../shared/workspace-activity';
import { needsRelayUpdate, relayUpdateLabel } from '../relay-update';
import type { Dashboard } from '../use-dashboard';
import { isRootWorkspace, workspaceTask } from '../use-workspace-list';
import { readSidebarCollapsed, saveSidebarCollapsed } from '../workspace-preferences';
import { AppSettings } from './AppSettings';
import { SidebarBrand } from './BenriBrand';
import { ProjectMenu } from './ProjectMenu';
import { SidebarCreatingWorkspace, SidebarWorkspace } from './SidebarWorkspace';
import { ProjectHealthDot } from './StatusBadge';
import type { Creation } from './use-workspace-creation';
import './project-sidebar.css';

function ProjectMetrics({ snap }: { snap: ProjectSnapshot | undefined }) {
  const { wsCount, containerOk, containerTotal, termCount } = projectMetrics(snap);
  const relayUpdate = snap?.relay && needsRelayUpdate(snap.relay) ? snap.relay : null;

  return (
    <span className="project-metrics">
      <span className="project-metric-pill" title="Workspaces">
        <FolderGit2 size={11} />
        {snap ? wsCount : '—'}
      </span>
      {termCount > 0 && (
        <span className="project-metric-pill" title="Terminals">
          <TerminalIcon size={11} />
          {snap ? termCount : '—'}
        </span>
      )}
      {(snap?.containerRuntime.runtime || snap?.containerRuntime.available) && (
        <span className="project-metric-pill" title="Healthy / Total Containers">
          <Box size={11} />
          {snap ? `${containerOk}/${containerTotal}` : '—'}
        </span>
      )}
      {relayUpdate && (
        <span
          className="project-metric-pill project-relay-update"
          title={relayUpdateLabel(relayUpdate)}
        >
          <ArrowUpCircle size={11} />
          Relay update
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
> & {
  workspaceCreation: Pick<Dashboard['workspaceCreation'], 'creatingForProject'>;
  workspaceRemoval: Pick<Dashboard['workspaceRemoval'], 'isRemoving'>;
  appSettingsOpen?: boolean;
  setAppSettingsOpen?: (open: boolean) => void;
};

interface SidebarWorkspaceEntry {
  workspace: WorkspaceInfo;
  taskId: string | null;
  displayName: string;
  parentId?: string;
  parentTitle?: string;
  root: boolean;
}

interface PendingSidebarCreation {
  taskId: string;
  displayName: string;
  badge: string;
}

function matchesCreationTask(
  entry: SidebarWorkspaceEntry,
  request: Creation,
  tasks: ProjectTasksSnapshot | null
): boolean {
  const id = request.taskId.toLowerCase();
  if (entry.taskId?.toLowerCase() === id) return true;
  if (entry.workspace.name.toLowerCase() === id) return true;
  if (entry.workspace.branch?.toLowerCase() === id) return true;
  if (!tasks?.config) return false;
  const { name, branch } = taskWorkspaceNames(request.taskId, tasks.config);
  return (
    entry.workspace.name.toLowerCase() === name.toLowerCase() ||
    entry.workspace.branch?.toLowerCase() === branch.toLowerCase()
  );
}

function buildPendingCreations(
  creations: Creation[],
  entries: SidebarWorkspaceEntry[],
  tasks: ProjectTasksSnapshot | null
): { creatingWorkspaceIds: Set<string>; pendingCreations: PendingSidebarCreation[] } {
  const creatingWorkspaceIds = new Set<string>();
  const pendingCreations: PendingSidebarCreation[] = [];
  const allTasks: GomindTaskInfo[] = tasks?.fetchedAt ? tasks.tasks : [];

  for (const request of creations) {
    const matched = entries.find((entry) => matchesCreationTask(entry, request, tasks));
    if (matched) {
      creatingWorkspaceIds.add(matched.workspace.id);
      continue;
    }
    const task = allTasks.find((item) => item.id.toLowerCase() === request.taskId.toLowerCase());
    const title = task?.title.trim();
    const displayName = title && title !== task?.id ? title : request.taskId;
    const badge = tasks?.config
      ? taskWorkspaceNames(request.taskId, tasks.config).branch
      : request.taskId;
    pendingCreations.push({ taskId: request.taskId, displayName, badge });
  }
  return { creatingWorkspaceIds, pendingCreations };
}

function sidebarActivity(workspace: WorkspaceInfo) {
  const agentMs = latestAgentActivityMs(workspace);
  const observedMs = toEpochMs(workspace.lastActivityAt) ?? 0;
  // Only a working agent makes the poll time evidence of current agent activity.
  const workingMs = hasWorkingAgent(workspace) ? observedMs : 0;
  return {
    agentActivityMs: Math.max(workingMs, agentMs ?? 0),
    lastUpdateMs: agentMs ?? observedMs,
  };
}

function ProjectItem({ project, dashboard }: { project: ProjectConfig; dashboard: SidebarState }) {
  const workspacesId = useId();
  const [collapsed, setCollapsed] = useState(() => readSidebarCollapsed(project));
  const { selectedWorkspaceId, selectProject, selectWorkspace } = dashboard;
  const snapshot = dashboard.snapshots[project.id];
  const gomind = dashboard.gomindStatuses[project.id];
  const tasks = gomind?.connected ? dashboard.tasksSnapshots[project.id] : null;
  const selected = dashboard.selectedId === project.id;
  const address = `${project.sshUser ? `${project.sshUser}@` : ''}${project.serverAddress}`;
  const workspaces = useMemo<SidebarWorkspaceEntry[]>(() => {
    if (!snapshot || (!snapshot.connected && !snapshot.stale)) return [];
    const allTasks = tasks?.fetchedAt ? tasks.tasks : [];
    const entries = snapshot.workspaces.map((workspace) => {
      const task = tasks?.fetchedAt ? workspaceTask(workspace, tasks) : null;
      const title = task?.title.trim();
      const displayName = title && title !== task?.id ? title : workspace.name;
      const parentTask = task ? findParentTask(task, allTasks) : null;
      const parentId = task?.parentId;
      const parentTitle =
        parentTask && parentTask.title !== parentTask.id ? parentTask.title : undefined;
      return {
        workspace,
        taskId: task?.id ?? null,
        displayName,
        parentId,
        parentTitle,
        root: isRootWorkspace(workspace, project),
        ...sidebarActivity(workspace),
      };
    });
    // Working agents share the same poll time. Use their last updates to break ties.
    return entries.sort(
      (a, b) =>
        Number(b.root) - Number(a.root) ||
        b.agentActivityMs - a.agentActivityMs ||
        b.lastUpdateMs - a.lastUpdateMs
    );
  }, [snapshot, tasks, project]);
  const creations = snapshot?.connected
    ? dashboard.workspaceCreation.creatingForProject(project.id)
    : [];
  const { creatingWorkspaceIds, pendingCreations } = buildPendingCreations(
    creations,
    workspaces,
    tasks
  );
  const hasWorkspaces = workspaces.length > 0 || pendingCreations.length > 0;
  const toggleLabel = `${collapsed ? 'Expand' : 'Collapse'} workspaces for ${project.name}`;
  const firstNonRoot = workspaces.findIndex((item) => !item.root);
  const splitAt = firstNonRoot === -1 ? workspaces.length : firstNonRoot;
  const leadingWorkspaces = workspaces.slice(0, splitAt);
  const trailingWorkspaces = workspaces.slice(splitAt);
  const renderEntry = ({
    workspace,
    displayName,
    parentId,
    parentTitle,
    root,
  }: SidebarWorkspaceEntry) => (
    <li key={workspace.id}>
      <SidebarWorkspace
        workspace={workspace}
        displayName={displayName}
        parentId={parentId}
        parentTitle={parentTitle}
        projectName={project.name}
        root={root}
        nowMs={dashboard.nowMs}
        selected={selected && selectedWorkspaceId === workspace.id}
        creating={creatingWorkspaceIds.has(workspace.id)}
        removing={dashboard.workspaceRemoval.isRemoving(workspace.id, project.id)}
        onSelect={() => selectWorkspace(project.id, workspace.id)}
      />
    </li>
  );

  function toggleWorkspaces() {
    const next = !collapsed;
    setCollapsed(next);
    saveSidebarCollapsed(project, next);
  }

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
          <ProjectMetrics snap={snapshot} />
        </button>
        {hasWorkspaces && (
          <button
            type="button"
            className="project-workspaces-toggle"
            aria-label={toggleLabel}
            aria-expanded={!collapsed}
            aria-controls={workspacesId}
            title={toggleLabel}
            onClick={toggleWorkspaces}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        )}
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
      {hasWorkspaces && (
        <ul
          id={workspacesId}
          className="sidebar-workspaces"
          inert={collapsed}
          data-stale={snapshot?.stale && !snapshot.connected ? 'true' : undefined}
          aria-label={`Workspaces in ${project.name}`}
        >
          {leadingWorkspaces.map(renderEntry)}
          {pendingCreations.map((item) => (
            <li key={`creating:${item.taskId}`}>
              <SidebarCreatingWorkspace {...item} />
            </li>
          ))}
          {trailingWorkspaces.map(renderEntry)}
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
          onClick={() => setSettings({ project: null, section: 'server' })}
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
          onClick={() => void handleToggleAutoRefresh()}
          title={autoRefresh ? 'Pause automatic polling' : 'Resume automatic polling'}
        >
          {autoRefresh ? <Pause size={12} /> : <Play size={12} />}
          {autoRefresh ? 'Auto-sync: On' : 'Auto-sync: Paused'}
        </button>
        <AppSettings open={dashboard.appSettingsOpen} onOpenChange={dashboard.setAppSettingsOpen} />
      </div>
    </aside>
  );
}
