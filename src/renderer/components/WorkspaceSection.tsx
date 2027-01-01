import { AlertTriangle, Clock, FolderGit2, Layers, User } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { githubPullUrl } from '../../shared/pull-request';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo } from '../../shared/types';
import { findChildTasks, findParentTask } from '../../shared/workflow';
import type { Dashboard, ProjectViewProps } from '../use-dashboard';
import type { EnrichedWorkspace } from '../use-workspace-list';
import { taskStatusFilterKey } from '../workspace-preferences';
import { TaskActions, TasksWithoutWorkspace } from './TasksWithoutWorkspace';
import { WorkspaceCard } from './WorkspaceCard';

function WorkspaceHeading({
  dashboard,
  taskActions,
}: {
  dashboard: Dashboard;
  taskActions: ReactNode;
}) {
  const { filteredWorkspaces, groupBy, setGroupBy } = dashboard;
  const fields = dashboard.tasksSnap?.config?.gomind.fields;

  return (
    <div className="section-header">
      <h2 className="section-title">
        <FolderGit2 size={15} />
        <span>Git worktrees ({filteredWorkspaces.length})</span>
      </h2>

      <div className="triage-header-actions">
        {taskActions}

        <fieldset className="tabs" aria-label="Group workspaces by">
          {(
            [
              ['attention', 'Attention'],
              ['assignee', fields?.assignee?.label ?? 'Assignee'],
              ['status', fields?.status.label ?? 'Status'],
              ['none', 'Flat'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`tab-btn ${groupBy === mode ? 'active' : ''}`}
              aria-pressed={groupBy === mode}
              onClick={() => setGroupBy(mode)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      </div>
    </div>
  );
}

const attentionOptions = [
  { kind: 'in_review', label: 'In review', tone: 'review' },
  { kind: 'needs_input', label: 'Needs input', tone: 'warn' },
  { kind: 'idle_forgotten', label: 'Idle / Forgotten', tone: 'warn' },
  { kind: 'stale_stack', label: 'Stale', tone: 'purple' },
  { kind: 'working', label: 'Working', tone: '' },
] as const;

function AttentionFilters({ dashboard }: { dashboard: Dashboard }) {
  const { attentionFilter, setAttentionFilter, attentionScopedWorkspaces, attentionCounts } =
    dashboard;

  return (
    <div className="triage-group">
      <button
        type="button"
        className={`filter-pill ${attentionFilter === 'all' ? 'active' : ''}`}
        onClick={() => setAttentionFilter('all')}
      >
        All <span className="pill-count">{attentionScopedWorkspaces.length}</span>
      </button>
      {attentionOptions.map(({ kind, label, tone }) => {
        const count = attentionCounts[kind];
        const active = attentionFilter === kind;
        if (kind !== 'in_review' && !count && !active) return null;
        return (
          <button
            key={kind}
            type="button"
            className={['filter-pill', active && 'active', count > 0 && tone]
              .filter(Boolean)
              .join(' ')}
            aria-pressed={active}
            onClick={() => setAttentionFilter(active ? 'all' : kind)}
          >
            {kind === 'idle_forgotten' && <Clock size={11} />}
            {label} <span className="pill-count">{count}</span>
          </button>
        );
      })}
    </div>
  );
}

function RootToggle({
  rootWorkspacesCount,
  showRoot,
  toggleShowRoot,
}: Pick<Dashboard, 'rootWorkspacesCount' | 'showRoot' | 'toggleShowRoot'>) {
  return (
    <>
      {rootWorkspacesCount > 0 && (
        <button
          type="button"
          className={`filter-pill ${showRoot ? 'active' : ''}`}
          aria-pressed={showRoot}
          onClick={toggleShowRoot}
          title={showRoot ? 'Hide root workspace' : 'Show root workspace'}
        >
          <FolderGit2 size={11} />
          Root <span className="pill-count">{rootWorkspacesCount}</span>
        </button>
      )}
    </>
  );
}

function AssigneeFilter({ dashboard }: { dashboard: Dashboard }) {
  const {
    tasksSnap,
    selectedGomindUser,
    assigneeFilter,
    updateAssigneeFilter,
    myWorkspacesCount,
    otherAssignees,
  } = dashboard;
  const assigneeLabel = tasksSnap?.config?.gomind.fields.assignee?.label;

  return (
    <>
      <span className="triage-sep" aria-hidden="true" />
      <User size={12} style={{ color: 'var(--text-muted)' }} />
      {selectedGomindUser && (
        <button
          type="button"
          className={`filter-pill ${assigneeFilter === '__mine__' ? 'active' : ''}`}
          onClick={() => updateAssigneeFilter((p) => (p === '__mine__' ? 'all' : '__mine__'))}
          title={`Show workspaces assigned to ${selectedGomindUser.name || selectedGomindUser.email}`}
        >
          Mine <span className="pill-count">{myWorkspacesCount}</span>
        </button>
      )}
      <select
        className={`triage-status-select triage-assignee-select${
          assigneeFilter !== 'all' && assigneeFilter !== '__mine__' ? ' active' : ''
        }`}
        aria-label={assigneeLabel ? `Filter by ${assigneeLabel}` : 'Filter by another assignee'}
        value={assigneeFilter}
        onChange={(e) => updateAssigneeFilter(e.target.value)}
      >
        <option value="all">{assigneeLabel && `${assigneeLabel} · `}Everyone</option>
        {assigneeFilter === '__mine__' && (
          <option value="__mine__" hidden>
            Others
          </option>
        )}
        {otherAssignees.map((person) => (
          <option key={person} value={person}>
            {person}
          </option>
        ))}
        <option value="__unassigned__">Unassigned</option>
      </select>
    </>
  );
}

function TaskFilters({ dashboard }: { dashboard: Dashboard }) {
  const {
    rootWorkspacesCount,
    tasksSnap,
    selectedGomindUser,
    availableAssignees,
    availableStatuses,
    showRoot,
    toggleShowRoot,
    activeStatusFilter,
    setStatusFilter,
  } = dashboard;
  const statusLabel = tasksSnap?.config?.gomind.fields.status.label;
  const showAssignees =
    tasksSnap?.configured && (selectedGomindUser || availableAssignees.length > 0);
  const showStatuses = tasksSnap?.configured && availableStatuses.length > 0;
  if (!rootWorkspacesCount && !showAssignees && !showStatuses) return null;

  return (
    <div className="triage-group">
      <RootToggle
        rootWorkspacesCount={rootWorkspacesCount}
        showRoot={showRoot}
        toggleShowRoot={toggleShowRoot}
      />
      {showAssignees && <AssigneeFilter dashboard={dashboard} />}
      {showStatuses && (
        <select
          className="triage-status-select"
          aria-label={`Filter by Gomind task ${statusLabel ?? 'status'}`}
          value={activeStatusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="">{statusLabel ? `${statusLabel} · All` : 'All statuses'}</option>
          {availableStatuses.map((status) => (
            <option key={status} value={status}>
              {taskStatusLabel(status, tasksSnap.config)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function EmptyWorkspaces({ dashboard }: { dashboard: Dashboard }) {
  const {
    snapshot,
    showRoot,
    rootWorkspacesCount,
    enrichedWorkspaces,
    query,
    search,
    attentionFilter,
    assigneeFilter,
    activeStatusFilter,
  } = dashboard;
  if (!snapshot?.connected && snapshot?.overallHealth !== 'loading') {
    return <div className="empty-state-box">Workspaces are unavailable while disconnected.</div>;
  }
  if (!snapshot?.gitWorktrees) {
    return (
      <div className="empty-state-box" role="status">
        {dashboard.selectedProject?.sharedRelay && snapshot?.relay?.state === 'connecting'
          ? 'Connecting to the shared relay…'
          : 'Loading Git worktrees…'}
      </div>
    );
  }
  if (snapshot.gitWorktrees.error) {
    return <div className="empty-state-box">Git worktrees are unavailable.</div>;
  }
  return (
    <div className="empty-state-box">
      {!showRoot && rootWorkspacesCount > 0 && enrichedWorkspaces.length === 0 ? (
        <>
          Only the root workspace exists. Click <strong>Root</strong> above to show it.
        </>
      ) : (
        <>
          No workspaces found
          {query ? ` matching "${search}"` : ''}
          {attentionFilter !== 'all' || assigneeFilter !== 'all' || activeStatusFilter
            ? ' for the active filters'
            : ''}
          .
        </>
      )}
    </div>
  );
}

export function WorkspaceSection({ dashboard, selectedProject }: ProjectViewProps) {
  const {
    activeTab,
    allEnrichedWorkspaces,
    tasksSnap,
    unlinkedTasks,
    selectedGomindUser,
    workspaceCreation,
    setSkillRun,
    setSettings,
    snapshot,
    filteredWorkspaces,
  } = dashboard;
  const [expandedTab, setExpandedTab] = useState<'overview' | 'workspaces' | null>(null);
  const taskToggle = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (expandedTab || !restoreFocus.current) return;
    restoreFocus.current = false;
    taskToggle.current?.focus({ preventScroll: true });
    taskToggle.current?.scrollIntoView({ block: 'nearest' });
  }, [expandedTab]);
  if (activeTab !== 'overview' && activeTab !== 'workspaces') return null;

  const overview = activeTab === 'overview';
  const expanded = expandedTab === activeTab;
  const showTasks =
    tasksSnap?.configured &&
    (expanded ? unlinkedTasks.tasks.length > 0 : overview && unlinkedTasks.openSubjects.size > 0);
  const taskList = showTasks &&
    tasksSnap.config && {
      ...unlinkedTasks,
      config: tasksSnap.config,
      fetchedAt: tasksSnap.fetchedAt,
      statusDisabled:
        !dashboard.gomindStatuses[selectedProject.id]?.connected ||
        tasksSnap.syncing ||
        !!tasksSnap.stale ||
        !!tasksSnap.error,
      statusFilterKey: taskStatusFilterKey(
        selectedProject,
        tasksSnap.config.gomind.collection,
        selectedGomindUser?.id
      ),
    };
  const taskActions = tasksSnap?.configured && (
    <TaskActions
      toggleRef={taskToggle}
      tasksSnap={tasksSnap}
      count={unlinkedTasks.openSubjects.size}
      canSearch={unlinkedTasks.tasks.length > 0}
      pending={workspaceCreation.requests.some((request) => !request.result)}
      overview={overview}
      expanded={expanded}
      onToggle={() => {
        restoreFocus.current = expanded;
        setExpandedTab(expanded ? null : activeTab);
      }}
    />
  );
  return (
    <>
      {tasksSnap?.error && (
        <div className="banner banner-warn" role="alert">
          <div className="banner-body">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Gomind tasks sync issue</div>
              <div className="banner-detail">{tasksSnap.error}</div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setSettings({ project: selectedProject, section: 'workflow' })}
          >
            Edit Workflow
          </button>
        </div>
      )}

      {taskList && (
        <TasksWithoutWorkspace
          key={`${taskList.statusFilterKey}:${selectedProject.updatedAt}`}
          {...taskList}
          user={selectedGomindUser}
          projectId={selectedProject.id}
          creation={workspaceCreation}
          onOpenTask={dashboard.taskPage.open}
          onChooseSkill={(task) => setSkillRun({ projectId: selectedProject.id, task })}
          actions={taskActions}
          expanded={expanded}
        />
      )}
      <section className="section">
        <WorkspaceHeading dashboard={dashboard} taskActions={!taskList && taskActions} />

        {/* Triage & Team Filter Bar */}
        {allEnrichedWorkspaces.length > 0 && (
          <div className="triage-bar">
            <AttentionFilters dashboard={dashboard} />

            <TaskFilters dashboard={dashboard} />
          </div>
        )}

        {!snapshot ? (
          <div className="empty-state-box">Connecting to {selectedProject.serverAddress}...</div>
        ) : filteredWorkspaces.length === 0 ? (
          <EmptyWorkspaces dashboard={dashboard} />
        ) : (
          <WorkspaceGrid
            key={selectedProject.id}
            dashboard={dashboard}
            selectedProject={selectedProject}
          />
        )}
      </section>
    </>
  );
}

function pullRequestFor(task: GomindTaskInfo | null, prByUrl: Dashboard['prByUrl']) {
  return task?.prUrl ? (prByUrl[githubPullUrl(task.prUrl) ?? ''] ?? null) : undefined;
}

function buildWorkspaceAutopilotHandlers(
  ws: EnrichedWorkspace['workspace'],
  task: EnrichedWorkspace['task'],
  projectId: string,
  dashboard: Dashboard
) {
  const { snapshot, setLaunchTarget, sessionTabs } = dashboard;
  const activeRun = ws.autopilot && !ws.autopilot.archived ? ws.autopilot : null;
  return {
    onRunAutopilot:
      ws.path && snapshot?.relay?.state === 'connected'
        ? () => setLaunchTarget({ projectId, kind: 'autopilot', workspace: ws, task })
        : undefined,
    onOpenAutopilot: activeRun
      ? () => sessionTabs.openAutopilot(activeRun, ws.name, ws.id)
      : undefined,
  };
}

function WorkspaceGrid({ dashboard, selectedProject }: ProjectViewProps) {
  const {
    groupedWorkspaces,
    containersById,
    tasksSnap,
    snapshot,
    setInspector,
    setPendingCloseTerminal,
    workspaceRemoval,
    setSkillRun,
    canLaunchSessions,
    setLaunchTarget,
    workspaceCreation,
    prByUrl,
  } = dashboard;
  const allTasks = tasksSnap?.tasks ?? [];
  function renderWorkspace(item: EnrichedWorkspace) {
    const { workspace: ws, task, attention, isMine } = item;
    const removing = workspaceRemoval.isRemoving(ws.id);
    const canLaunch = Boolean(!removing && canLaunchSessions && ws.path);
    const canRemove = workspaceRemoval.canRemove(item);
    const autopilotHandlers = buildWorkspaceAutopilotHandlers(
      ws,
      task,
      selectedProject.id,
      dashboard
    );
    const launch = (kind: 'agent' | 'terminal') =>
      canLaunch
        ? () => setLaunchTarget({ projectId: selectedProject.id, kind, workspace: ws, task })
        : undefined;
    const relations = task
      ? { parentTask: findParentTask(task, allTasks), subtasks: findChildTasks(task, allTasks) }
      : {};
    return (
      <WorkspaceCard
        key={ws.id}
        ref={dashboard.workspaceRefFor(ws.id)}
        projectId={selectedProject.id}
        workspace={ws}
        containersById={containersById}
        task={task}
        {...relations}
        workflowConfig={tasksSnap?.config ?? null}
        attention={attention}
        isMine={isMine}
        onOpenWorkspace={() => dashboard.sessionTabs.showOverview(ws)}
        onInspectSession={dashboard.sessionTabs.openSession}
        onCloseTerminal={
          snapshot?.connected
            ? (terminal) =>
                setPendingCloseTerminal({
                  projectId: selectedProject.id,
                  terminal,
                  workspaceName: ws.name,
                })
            : undefined
        }
        onInspectContainer={(container) =>
          setInspector({
            kind: 'container',
            projectId: selectedProject.id,
            container,
          })
        }
        onRunSkill={
          snapshot?.connected &&
          !removing &&
          task &&
          tasksSnap?.config?.workspaceCreate.skill.enabled
            ? () => setSkillRun({ projectId: selectedProject.id, workspace: ws, task })
            : undefined
        }
        onRunAutopilot={removing ? undefined : autopilotHandlers.onRunAutopilot}
        onOpenAutopilot={autopilotHandlers.onOpenAutopilot}
        onCreateAgent={launch('agent')}
        onCreateTerminal={launch('terminal')}
        onRemoveWorkspace={canRemove ? () => workspaceRemoval.requestRemoval(item) : undefined}
        skillPending={workspaceCreation.requests.some(
          (item) => !item.result && item.taskId === task?.id
        )}
        prStatus={pullRequestFor(task, prByUrl)}
      />
    );
  }

  return (
    <div className="workspace-groups">
      {groupedWorkspaces.map((group) => (
        <div key={group.key} className="workspace-group">
          {group.label && (
            <div className="workspace-group-header" data-group-by={dashboard.groupBy}>
              <Layers size={12} />
              <span>{group.label}</span>
              <span className={`badge badge-${group.tone}`}>{group.items.length}</span>
            </div>
          )}
          <div className="workspace-grid">{group.items.map(renderWorkspace)}</div>
        </div>
      ))}
    </div>
  );
}
