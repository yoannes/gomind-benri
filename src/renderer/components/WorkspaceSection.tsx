import { AlertTriangle, Brain, Clock, FolderGit2, Layers, RefreshCw, User } from 'lucide-react';
import { githubPullUrl } from '../../shared/pull-request';
import type { GomindTaskInfo } from '../../shared/types';
import { findChildTasks, findParentTask } from '../../shared/workflow';
import { formatTime } from '../format-time';
import type { Dashboard, ProjectViewProps } from '../use-dashboard';
import type { EnrichedWorkspace } from '../use-workspace-list';
import { TasksWithoutWorkspace } from './TasksWithoutWorkspace';
import { WorkspaceCard } from './WorkspaceCard';

function WorkspaceHeading({ dashboard, selectedProject }: ProjectViewProps) {
  const {
    direct,
    filteredWorkspaces,
    tasksSnap,
    tasksWithoutWorkspace,
    selectedGomindUser,
    snapshot,
    workspaceCreation,
    setSkillRun,
    groupBy,
    setGroupBy,
  } = dashboard;

  return (
    <div className="section-header">
      <h2 className="section-title">
        <FolderGit2 size={15} />
        <span>
          {!direct && <span className="workspace-title-prefix">Running </span>}
          {direct ? 'Git worktrees' : 'Workspaces & Agents'} ({filteredWorkspaces.length})
        </span>
      </h2>

      <div className="triage-header-actions">
        {tasksSnap?.configured && (
          <div className="task-actions">
            <button
              type="button"
              className="btn btn-sm task-sync"
              disabled={tasksSnap.syncing}
              onClick={() => void window.benri.syncProjectTasks(selectedProject.id)}
              aria-label={
                tasksSnap.syncing
                  ? 'Syncing tasks…'
                  : `Sync tasks from Gomind "${tasksSnap.collection}"`
              }
              title={
                tasksSnap.fetchedAt
                  ? `Gomind "${tasksSnap.collection}" synced at ${formatTime(tasksSnap.fetchedAt)} (${tasksSnap.tasks.length} tasks)`
                  : `Sync tasks from Gomind "${tasksSnap.collection}"`
              }
            >
              <RefreshCw size={11} className={tasksSnap.syncing ? 'spin' : ''} />
              <Brain size={11} />
              <span className="task-collection">
                {tasksSnap.syncing ? 'Syncing tasks…' : tasksSnap.collection}
              </span>
              {!tasksSnap.syncing && `(${tasksSnap.tasks.length})`}
            </button>
            {tasksWithoutWorkspace.length > 0 && tasksSnap.config && (
              <TasksWithoutWorkspace
                key={`${selectedProject.id}:${selectedProject.updatedAt}`}
                tasks={tasksWithoutWorkspace}
                allTasks={tasksSnap.tasks}
                user={selectedGomindUser}
                project={selectedProject}
                hasOrcaConfig={snapshot?.gitWorktrees?.hasOrcaConfig}
                config={tasksSnap.config}
                creation={workspaceCreation}
                onChooseSkill={(task, repoId) =>
                  setSkillRun({ projectId: selectedProject.id, task, repoId })
                }
              />
            )}
          </div>
        )}

        <fieldset className="tabs" aria-label="Group workspaces by">
          {(
            [
              ['attention', 'Attention'],
              ['assignee', 'Assignee'],
              ['status', 'Status'],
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

function AttentionFilters({ dashboard }: { dashboard: Dashboard }) {
  const {
    attentionFilter,
    setAttentionFilter,
    attentionScopedWorkspaces,
    attentionCounts,
    direct,
  } = dashboard;

  return (
    <div className="triage-group">
      <button
        type="button"
        className={`filter-pill ${attentionFilter === 'all' ? 'active' : ''}`}
        onClick={() => setAttentionFilter('all')}
      >
        All <span className="pill-count">{attentionScopedWorkspaces.length}</span>
      </button>
      <button
        type="button"
        className={`filter-pill ${attentionFilter === 'in_review' ? 'active' : ''} ${attentionCounts.in_review > 0 ? 'review' : ''}`}
        onClick={() => setAttentionFilter((p) => (p === 'in_review' ? 'all' : 'in_review'))}
      >
        In review <span className="pill-count">{attentionCounts.in_review}</span>
      </button>
      {!direct && (
        <>
          <button
            type="button"
            className={`filter-pill ${attentionFilter === 'needs_input' ? 'active' : ''} ${attentionCounts.needs_input > 0 ? 'warn' : ''}`}
            onClick={() => setAttentionFilter((p) => (p === 'needs_input' ? 'all' : 'needs_input'))}
          >
            Needs input <span className="pill-count">{attentionCounts.needs_input}</span>
          </button>
          <button
            type="button"
            className={`filter-pill ${attentionFilter === 'idle_forgotten' ? 'active' : ''} ${attentionCounts.idle_forgotten > 0 ? 'warn' : ''}`}
            onClick={() =>
              setAttentionFilter((p) => (p === 'idle_forgotten' ? 'all' : 'idle_forgotten'))
            }
          >
            <Clock size={11} />
            Idle / Forgotten <span className="pill-count">{attentionCounts.idle_forgotten}</span>
          </button>
        </>
      )}
      {(attentionCounts.stale_stack > 0 || attentionFilter === 'stale_stack') && (
        <button
          type="button"
          className={`filter-pill ${attentionFilter === 'stale_stack' ? 'active' : ''} purple`}
          onClick={() => setAttentionFilter((p) => (p === 'stale_stack' ? 'all' : 'stale_stack'))}
        >
          Stale stack <span className="pill-count">{attentionCounts.stale_stack}</span>
        </button>
      )}
      {!direct && (
        <button
          type="button"
          className={`filter-pill ${attentionFilter === 'working' ? 'active' : ''}`}
          onClick={() => setAttentionFilter((p) => (p === 'working' ? 'all' : 'working'))}
        >
          Working <span className="pill-count">{attentionCounts.working}</span>
        </button>
      )}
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

function TaskFilters({ dashboard }: { dashboard: Dashboard }) {
  const {
    rootWorkspacesCount,
    tasksSnap,
    selectedGomindUser,
    availableAssignees,
    availableStatuses,
    showRoot,
    toggleShowRoot,
    assigneeFilter,
    updateAssigneeFilter,
    myWorkspacesCount,
    otherAssignees,
    statusFilter,
    setStatusFilter,
  } = dashboard;

  return (
    <>
      {(rootWorkspacesCount > 0 ||
        (tasksSnap?.configured &&
          (selectedGomindUser ||
            availableAssignees.length > 0 ||
            availableStatuses.length > 0))) && (
        <div className="triage-group">
          <RootToggle
            rootWorkspacesCount={rootWorkspacesCount}
            showRoot={showRoot}
            toggleShowRoot={toggleShowRoot}
          />
          {tasksSnap?.configured && (selectedGomindUser || availableAssignees.length > 0) && (
            <>
              <span className="triage-sep" aria-hidden="true" />
              <User size={12} style={{ color: 'var(--text-muted)' }} />
              {selectedGomindUser && (
                <button
                  type="button"
                  className={`filter-pill ${assigneeFilter === '__mine__' ? 'active' : ''}`}
                  onClick={() =>
                    updateAssigneeFilter((p) => (p === '__mine__' ? 'all' : '__mine__'))
                  }
                  title={`Show workspaces assigned to ${selectedGomindUser.name || selectedGomindUser.email}`}
                >
                  Mine <span className="pill-count">{myWorkspacesCount}</span>
                </button>
              )}
              <select
                className={`triage-status-select triage-assignee-select${
                  assigneeFilter !== 'all' && assigneeFilter !== '__mine__' ? ' active' : ''
                }`}
                aria-label="Filter by another assignee"
                value={assigneeFilter === '__mine__' ? '__mine__' : assigneeFilter}
                onChange={(e) => updateAssigneeFilter(e.target.value)}
              >
                <option value="all">Everyone</option>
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
          )}

          {tasksSnap?.configured && availableStatuses.length > 0 && (
            <select
              className="triage-status-select"
              aria-label="Filter by Gomind task status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All statuses</option>
              {availableStatuses.map((st) => (
                <option key={st} value={st}>
                  {st.replace(/[-_]/g, ' ')}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
    </>
  );
}

function EmptyWorkspaces({ dashboard }: { dashboard: Dashboard }) {
  const {
    showRoot,
    rootWorkspacesCount,
    enrichedWorkspaces,
    query,
    search,
    attentionFilter,
    assigneeFilter,
    statusFilter,
  } = dashboard;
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
          {attentionFilter !== 'all' || assigneeFilter !== 'all' || statusFilter !== 'all'
            ? ' for the active filters'
            : ''}
          .
        </>
      )}
    </div>
  );
}

export function WorkspaceSection({ dashboard, selectedProject }: ProjectViewProps) {
  const { activeTab, allEnrichedWorkspaces, tasksSnap, setSettings, snapshot, filteredWorkspaces } =
    dashboard;

  return (
    <>
      {(activeTab === 'overview' || activeTab === 'workspaces') && (
        <section className="section">
          <WorkspaceHeading dashboard={dashboard} selectedProject={selectedProject} />

          {/* Triage & Team Filter Bar */}
          {allEnrichedWorkspaces.length > 0 && (
            <div className="triage-bar">
              <AttentionFilters dashboard={dashboard} />

              <TaskFilters dashboard={dashboard} />
            </div>
          )}

          {tasksSnap?.error && (
            <div className="banner banner-warn" style={{ marginBottom: 10 }}>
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
      )}
    </>
  );
}

function pullRequestFor(task: GomindTaskInfo | null, prByUrl: Dashboard['prByUrl']) {
  return task?.prUrl ? (prByUrl[githubPullUrl(task.prUrl) ?? ''] ?? null) : undefined;
}

function canRemoveWorkspace(
  ws: EnrichedWorkspace['workspace'],
  isRoot: boolean,
  snapshot: Dashboard['snapshot']
): boolean {
  if (isRoot || !ws.path) return false;
  return ws.kind === 'git-worktree'
    ? Boolean(snapshot?.connected)
    : Boolean(snapshot?.orcaRuntime.running);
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
    setInspector,
    setPendingCloseTerminal,
    workspaceRemoval,
    setSkillRun,
    snapshot,
    canLaunchSessions,
    setLaunchTarget,
    workspaceCreation,
    prByUrl,
  } = dashboard;
  const allTasks = tasksSnap?.tasks ?? [];
  function renderWorkspace({ workspace: ws, task, attention, isMine, isRoot }: EnrichedWorkspace) {
    const removing = workspaceRemoval.isRemoving(ws.id);
    const canLaunch = Boolean(!removing && canLaunchSessions && ws.path);
    const canRemove = !removing && canRemoveWorkspace(ws, isRoot, snapshot);
    const linkedContainers = ws.linkedContainerIds
      .map((id) => containersById.get(id))
      .filter((c): c is NonNullable<typeof c> => Boolean(c));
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
        onInspectSession={dashboard.sessionTabs.openSession}
        onCloseTerminal={(terminal) =>
          setPendingCloseTerminal({
            projectId: selectedProject.id,
            terminal,
            workspaceName: ws.name,
          })
        }
        onInspectContainer={(container) =>
          setInspector({
            kind: 'container',
            projectId: selectedProject.id,
            container,
          })
        }
        onRunSkill={
          !removing &&
          task &&
          tasksSnap?.config?.workspaceCreate.skill.enabled &&
          ws.kind !== 'folder'
            ? () => setSkillRun({ projectId: selectedProject.id, workspace: ws, task })
            : undefined
        }
        onRunAutopilot={removing ? undefined : autopilotHandlers.onRunAutopilot}
        onOpenAutopilot={autopilotHandlers.onOpenAutopilot}
        onCreateAgent={launch('agent')}
        onCreateTerminal={launch('terminal')}
        onRemoveWorkspace={
          canRemove
            ? () =>
                workspaceRemoval.setPending({
                  projectId: selectedProject.id,
                  workspace: ws,
                  task,
                  linkedContainers,
                  supportsArchiveHooks:
                    ws.kind !== 'git-worktree' || Boolean(snapshot?.gitWorktrees?.hasOrcaConfig),
                })
            : undefined
        }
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
            <div className="workspace-group-header">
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
