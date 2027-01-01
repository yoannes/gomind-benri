import { AlertCircle, LoaderCircle, PanelRight, Plus } from 'lucide-react';
import { type KeyboardEvent, lazy, type ReactNode, Suspense, useId, useRef, useState } from 'react';
import { taskChatScope } from '../../shared/task-chat';
import type { ProjectSnapshot } from '../../shared/types';
import { workspaceFileTarget } from '../../shared/workspace-files';
import { formatTime } from '../format-time';
import type { Dashboard } from '../use-dashboard';
import type { SessionRow } from '../workspace-sessions';
import { type ChatDraft, emptyDraft, updateDraft } from './chat-draft';
import { ProjectChat } from './ProjectChat';
import { SessionChoices, SessionPicker, SessionTabs } from './SessionTabs';
import { SharedActivityButton } from './SharedActivity';
import { resolveAgentAutoRecheck } from './step-followup';
import { TaskChat } from './TaskChat';
import { TerminalSession } from './TerminalSession';
import { WorkspaceFilePreview } from './WorkspaceFilePreview';
import { WorkspaceFiles } from './WorkspaceFiles';
import { WorkspaceOverview } from './WorkspaceOverview';
import './session-canvas.css';

const AgentSession = lazy(() =>
  import('./AgentSession').then((module) => ({ default: module.AgentSession }))
);

const AutopilotRunView = lazy(() =>
  import('./AutopilotRunView').then((module) => ({ default: module.AutopilotRunView }))
);

interface Props {
  projectId: string;
  dashboard: Pick<
    Dashboard,
    | 'sessionTabs'
    | 'fileTabsFor'
    | 'snapshot'
    | 'canLaunchSessions'
    | 'workspaceRemoval'
    | 'workspaceScripts'
    | 'selectedWorkspaceId'
    | 'selectWorkspace'
    | 'selectedProject'
    | 'setSettings'
    | 'selectedGomindUser'
    | 'allEnrichedWorkspaces'
    | 'gomindStatuses'
    | 'tasksSnap'
    | 'taskPage'
    | 'autoRefresh'
    | 'nowMs'
    | 'prByUrl'
    | 'showWorkspaceCard'
    | 'setLaunchTarget'
    | 'setPendingCloseTerminal'
    | 'closeSessionTab'
    | 'settings'
    | 'historyOpen'
    | 'inspector'
  >;
  children: ReactNode;
}

function workspaceCanvasActions(dashboard: Props['dashboard'], projectId: string) {
  const {
    canLaunchSessions,
    workspaceRemoval,
    selectedWorkspaceId,
    allEnrichedWorkspaces,
    setLaunchTarget,
  } = dashboard;
  const current = allEnrichedWorkspaces.find(
    ({ workspace }) => workspace.id === selectedWorkspaceId
  );
  const removing = workspaceRemoval.isRemoving(selectedWorkspaceId);
  const launch =
    !removing && canLaunchSessions && current?.workspace.path
      ? (kind: 'terminal' | 'agent' | 'autopilot') =>
          setLaunchTarget({ projectId, kind, workspace: current.workspace, task: current.task })
      : undefined;
  const remove =
    current && workspaceRemoval.canRemove(current)
      ? () => workspaceRemoval.requestRemoval(current)
      : undefined;
  const project = dashboard.selectedProject;
  const owner = project?.sharedRelay
    ? dashboard.snapshot?.relay?.sharedOwner
    : dashboard.selectedGomindUser?.id;
  const files =
    project?.repositoryPath &&
    current?.workspace.path &&
    !removing &&
    dashboard.snapshot?.connected &&
    (!project.sharedRelay || owner)
      ? workspaceFileTarget(project, current.workspace, owner)
      : null;
  return {
    files,
    current,
    removing,
    launch,
    remove,
    name: current?.workspace.name ?? 'Unassigned sessions',
  };
}

function WorkspaceBarActions({
  projectId,
  dashboard,
  actions,
  setActionsHost,
  treeId,
  treeOpen,
  onToggle,
}: Pick<Props, 'projectId' | 'dashboard'> & {
  actions: ReturnType<typeof workspaceCanvasActions>;
  setActionsHost: (element: HTMLDivElement | null) => void;
  treeId: string;
  treeOpen: boolean;
  onToggle: () => void;
}) {
  const { current, removing, launch, name, files } = actions;
  const tabs = dashboard.sessionTabs;
  const treeLabel = treeOpen ? 'Hide file tree' : 'Show file tree';
  return (
    <>
      {current && !removing && (
        <button
          className="terminal-add"
          type="button"
          aria-label={`New session in ${name}`}
          title={launch ? `New session in ${name}` : 'Connect to a workspace to open a session'}
          disabled={!launch}
          onClick={() => launch?.('terminal')}
        >
          <Plus size={17} />
        </button>
      )}
      <div className="terminal-bar-actions" ref={setActionsHost} />
      {current && (
        <SharedActivityButton
          target={{ projectId, workspaceId: current.workspace.id }}
          path={current.workspace.path}
          name={name}
        />
      )}
      {tabs.available.length > 0 && <SessionPicker tabs={tabs} />}
      {files && (
        <button
          type="button"
          className="file-toggle"
          aria-label={treeLabel}
          title={treeLabel}
          aria-expanded={treeOpen}
          aria-controls={treeOpen ? treeId : undefined}
          onClick={onToggle}
        >
          <PanelRight size={17} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

function CanvasOfflineBanner({
  snapshot,
  serverAddress,
}: {
  snapshot: ProjectSnapshot;
  serverAddress: string;
}) {
  const reconnecting =
    snapshot.overallHealth === 'loading' || snapshot.relay?.state === 'reconnecting';
  const cachedAt = formatTime(snapshot.fetchedAt);
  const when = cachedAt ? ` from ${cachedAt}` : '';
  const detail = snapshot.relay?.error || snapshot.connectionError;
  return (
    <div
      className={`canvas-stale-bar${reconnecting ? '' : ' canvas-stale-bar-error'}`}
      role={reconnecting ? 'status' : 'alert'}
      title={detail || undefined}
    >
      {reconnecting ? <LoaderCircle size={13} className="spin" /> : <AlertCircle size={13} />}
      <span>
        {reconnecting
          ? `Reconnecting to ${serverAddress} — showing last synced state${when}.`
          : `Disconnected — showing last synced state${when}. Actions are paused until reconnected.`}
      </span>
    </div>
  );
}

function resolveWorkspaceChat(
  dashboard: Props['dashboard'],
  projectId: string,
  actions: ReturnType<typeof workspaceCanvasActions>,
  previewing: boolean
) {
  const { sessionTabs: tabs, selectedProject: project, tasksSnap: tasks, snapshot } = dashboard;
  const { current, removing } = actions;
  const overviewVisible = Boolean(current && !previewing && !tabs.active && project);
  const gomind = dashboard.gomindStatuses[projectId];
  const canTaskChat = Boolean(
    tabs.view &&
      project &&
      current?.task &&
      !removing &&
      current.workspace.path &&
      tasks?.fetchedAt &&
      tasks.collection &&
      gomind?.connected
  );
  const taskScope =
    canTaskChat && project && current?.task && tasks?.collection && gomind
      ? taskChatScope(
          project,
          current.workspace,
          current.task,
          tasks.collection,
          gomind,
          snapshot?.relay?.sharedOwner
        )
      : null;
  const showProjectChat = !dashboard.taskPage.active && !taskScope && (!tabs.view || !!current);
  return { overviewVisible, taskScope, showProjectChat };
}

function WorkspaceFloatingChat({
  dashboard,
  projectId,
  current,
  taskScope,
  showProjectChat,
}: {
  dashboard: Props['dashboard'];
  projectId: string;
  current: ReturnType<typeof workspaceCanvasActions>['current'];
  taskScope: string | null;
  showProjectChat: boolean;
}) {
  const project = dashboard.selectedProject;
  if (!project) return null;
  const onManageAccounts = () => dashboard.setSettings({ project, section: 'providers' });
  return (
    <>
      {taskScope && current?.task && (
        <TaskChat
          key={taskScope}
          scope={taskScope}
          project={project}
          workspaceId={current.workspace.id}
          task={current.task}
          connected={dashboard.snapshot?.relay?.state === 'connected'}
          onManageAccounts={onManageAccounts}
        />
      )}
      <ProjectChat
        project={project}
        snapshot={dashboard.snapshot}
        gomindStatus={dashboard.gomindStatuses[projectId]}
        tasksConfigured={!!dashboard.tasksSnap?.configured}
        hidden={!showProjectChat}
        onManageAccounts={onManageAccounts}
        onManageRelay={() => dashboard.setSettings({ project, section: 'relay' })}
      />
    </>
  );
}

function isSaveShortcut(event: KeyboardEvent<HTMLElement>) {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 's'
  );
}

export function SessionCanvas({ dashboard, projectId, children }: Props) {
  const { sessionTabs: tabs, snapshot } = dashboard;
  const panelId = useId();
  const bar = useRef<HTMLDivElement>(null);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const actions = workspaceCanvasActions(dashboard, projectId);
  const { current, removing, launch, remove, name, files } = actions;
  const treeId = useId();
  const [treeOpen, setTreeOpen] = useState(false);
  const fileTabs = dashboard.fileTabsFor(files, tabs.view);
  const previewing = !!fileTabs.active;
  const { overviewVisible, taskScope, showProjectChat } = resolveWorkspaceChat(
    dashboard,
    projectId,
    actions,
    previewing
  );

  // Capture before Monaco or a terminal handles a workspace shortcut.
  function workspaceShortcut(event: KeyboardEvent<HTMLElement>) {
    if (document.activeElement?.closest('dialog')) return;
    if (previewing && isSaveShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      const file = fileTabs.items.find((item) => item.path === fileTabs.active);
      if (!event.repeat) void file?.draft?.save();
      return;
    }
    if (!event.ctrlKey || event.key !== 'Tab' || !bar.current) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = bar.current.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (buttons.length < 2) return;
    const index = Array.from(buttons).findIndex((tab) => tab.ariaSelected === 'true');
    const next = (index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next].focus();
    buttons[next].click();
  }

  return (
    <>
      {tabs.view && (
        <div className="terminal-bar" ref={bar} onKeyDownCapture={workspaceShortcut}>
          <SessionTabs
            tabs={tabs}
            files={fileTabs}
            panelId={panelId}
            onOverview={current ? () => tabs.showOverview(current.workspace) : undefined}
            onClose={dashboard.closeSessionTab}
          />
          <WorkspaceBarActions
            projectId={projectId}
            dashboard={dashboard}
            actions={actions}
            setActionsHost={setActionsHost}
            treeId={treeId}
            treeOpen={treeOpen}
            onToggle={() => setTreeOpen((value) => !value)}
          />
        </div>
      )}
      {tabs.view &&
        snapshot &&
        !snapshot.connected &&
        snapshot.stale &&
        dashboard.selectedProject && (
          <CanvasOfflineBanner
            snapshot={snapshot}
            serverAddress={dashboard.selectedProject.serverAddress}
          />
        )}
      <div className="workspace-body" onKeyDownCapture={workspaceShortcut}>
        <section
          className="terminal-canvas"
          role={tabs.view ? 'tabpanel' : undefined}
          id={panelId}
          aria-labelledby={tabs.view ? `${panelId}-tab` : undefined}
          aria-label={tabs.view ? undefined : 'Dashboard'}
        >
          {children}
          {files &&
            fileTabs.items.map((file) => (
              <WorkspaceFilePreview
                key={JSON.stringify([files.scope, file.path])}
                target={files}
                file={file}
                active={fileTabs.active === file.path}
                createDraft={fileTabs.createDraft}
                discard={fileTabs.discard}
              />
            ))}
          {overviewVisible && current && dashboard.selectedProject && (
            <WorkspaceOverview
              key={JSON.stringify([
                tabs.scope,
                fileTabs.revision,
                current.workspace.id,
                current.workspace.path,
                current.workspace.branch,
                current.workspace.repoId,
                dashboard.selectedGomindUser?.id,
              ])}
              project={dashboard.selectedProject}
              current={current}
              tasks={dashboard.tasksSnap}
              gomind={dashboard.gomindStatuses[projectId]}
              prByUrl={dashboard.prByUrl}
              autoRefresh={
                dashboard.autoRefresh && !dashboard.settings && Boolean(snapshot?.connected)
              }
              connected={Boolean(snapshot?.connected)}
              nowMs={dashboard.nowMs}
              onLaunch={launch}
              onOpenFile={files ? fileTabs.open : undefined}
              onRemove={remove}
              hasSetupScript={dashboard.workspaceScripts.hasSetup}
              onSetupStarted={(terminal) =>
                tabs.openSession(terminal, current.workspace.name, current.workspace.id)
              }
              relayConnected={snapshot?.relay?.state === 'connected'}
              removing={removing}
            >
              {tabs.available.length > 0 && <SessionChoices tabs={tabs} />}
            </WorkspaceOverview>
          )}
          {(snapshot?.connected || snapshot?.stale) && (
            <SessionPages
              key={JSON.stringify([tabs.scope, dashboard.selectedGomindUser?.id])}
              projectId={projectId}
              dashboard={dashboard}
              actionsHost={actionsHost}
              previewing={previewing}
            />
          )}
          <WorkspaceFloatingChat
            dashboard={dashboard}
            projectId={projectId}
            current={current}
            taskScope={taskScope}
            showProjectChat={showProjectChat}
          />
        </section>
        {treeOpen && files && current && (
          <WorkspaceFiles
            key={files.scope}
            id={treeId}
            target={files}
            name={name}
            root={current.workspace.path}
            tabs={fileTabs}
          />
        )}
      </div>
    </>
  );
}

function projectAccountId(
  project: Dashboard['selectedProject'],
  agentType: string | null | undefined
): string | undefined {
  if (!project) return undefined;
  const provider = agentType?.toLowerCase();
  if (provider === 'claude') return project.claudeAccountId;
  if (provider === 'codex') return project.codexAccountId;
  if (provider === 'antigravity') return project.antigravityAccountId;
  return undefined;
}

function SessionPageContent({
  row,
  projectId,
  active,
  actionsHost,
  dashboard,
  draft,
  onDraft,
}: {
  row: SessionRow;
  projectId: string;
  active: boolean;
  actionsHost: HTMLElement | null;
  dashboard: Props['dashboard'];
  draft: ChatDraft;
  onDraft: (action: Parameters<typeof updateDraft>[1]) => void;
}) {
  const { sessionTabs: tabs, showWorkspaceCard, setPendingCloseTerminal } = dashboard;
  const { workspaceId } = row;
  if (row.kind === 'autopilot') {
    const projectWorkspaces = dashboard.snapshot?.workspaces ?? [];
    const workspaceAgents = projectWorkspaces.find((ws) => ws.id === workspaceId)?.agents ?? [];
    return (
      <AutopilotRunView
        row={row}
        projectId={projectId}
        active={active}
        workspaceAgents={workspaceAgents}
        projectWorkspaces={projectWorkspaces}
        accountForHarness={(harness) => projectAccountId(dashboard.selectedProject, harness)}
        onOpenAgent={tabs.openSession}
        onSelectWorkspace={(wsId) => dashboard.selectWorkspace(projectId, wsId)}
        onArchived={() => tabs.close(row.key)}
      />
    );
  }
  if (row.kind === 'agent') {
    const autoRecheck = resolveAgentAutoRecheck(row.agent, dashboard.snapshot?.autopilotRuns);
    return (
      <AgentSession
        row={row}
        projectId={projectId}
        accountId={
          projectAccountId(dashboard.selectedProject, row.agent.agentType) ||
          row.agent.accountId ||
          undefined
        }
        canAutoRecheck={autoRecheck.canAutoRecheck}
        autopilotRechecking={autoRecheck.rechecking}
        active={active}
        offline={!dashboard.snapshot?.connected}
        actionsHost={active ? actionsHost : null}
        draft={draft}
        onDraft={onDraft}
      />
    );
  }
  return (
    <TerminalSession
      row={row}
      projectId={projectId}
      active={active}
      offline={!dashboard.snapshot?.connected}
      onWorkspace={workspaceId ? () => showWorkspaceCard(workspaceId) : undefined}
      onRemove={(terminal) =>
        setPendingCloseTerminal({
          projectId,
          terminal,
          workspaceName: row.workspaceName,
        })
      }
      onDeleted={() => tabs.close(row.key)}
    />
  );
}

function SessionPages({
  projectId,
  dashboard,
  actionsHost,
  previewing,
}: Pick<Props, 'projectId' | 'dashboard'> & {
  actionsHost: HTMLElement | null;
  previewing: boolean;
}) {
  const { sessionTabs: tabs, settings, historyOpen, inspector } = dashboard;
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const foreground = !settings && !historyOpen && !inspector;
  const updateRowDraft = (key: string, action: Parameters<typeof updateDraft>[1]) =>
    setDrafts((prev) => {
      const draft = prev[key] ?? emptyDraft;
      const next = updateDraft(draft, action);
      return draft === next ? prev : { ...prev, [key]: next };
    });

  return (
    <>
      {tabs.pages.map((row) => {
        const active = row === tabs.active && foreground && !previewing;
        return (
          <div className="terminal-page" key={row.key} hidden={previewing || row !== tabs.active}>
            <Suspense fallback={<output className="empty-state">Loading session…</output>}>
              <SessionPageContent
                row={row}
                projectId={projectId}
                active={active}
                actionsHost={actionsHost}
                dashboard={dashboard}
                draft={drafts[row.key] ?? emptyDraft}
                onDraft={(action) => updateRowDraft(row.key, action)}
              />
            </Suspense>
          </div>
        );
      })}
    </>
  );
}
