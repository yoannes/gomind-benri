import {
  AlertCircle,
  Bot,
  Check,
  CircleStop,
  Ellipsis,
  LayoutDashboard,
  LoaderCircle,
  Plus,
  Terminal,
  Workflow,
  X,
} from 'lucide-react';
import {
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { ProjectSnapshot } from '../../shared/types';
import { formatTime } from '../format-time';
import type { Dashboard } from '../use-dashboard';
import {
  type SessionRow,
  sessionAgent,
  sessionTitle,
  type TabCloseAction,
  tabCloseAction,
} from '../workspace-sessions';
import { type ChatDraft, emptyDraft, updateDraft } from './chat-draft';
import { ProviderIcon } from './ProviderIcon';
import { SharedActivityButton } from './SharedActivity';
import { TerminalSession } from './TerminalSession';
import { WorkspaceOverview } from './WorkspaceOverview';
import './session-canvas.css';

const AgentSession = lazy(() =>
  import('./AgentSession').then((module) => ({ default: module.AgentSession }))
);

const AutopilotRunView = lazy(() =>
  import('./AutopilotRunView').then((module) => ({ default: module.AutopilotRunView }))
);

type Tabs = Dashboard['sessionTabs'];

function panelName({ active, view }: Tabs) {
  if (active) return tabDetails(active).name;
  return view ? 'Overview' : 'Dashboard';
}

function tabDetails(row: SessionRow) {
  if (row.kind === 'autopilot') {
    return {
      name: row.run.flowName,
      status: row.run.status,
      icon: <Workflow size={15} />,
    };
  }
  const chat = row.kind === 'agent';
  const name = sessionTitle(chat ? row.agent : row.terminal);
  const status = chat ? row.agent.state : row.terminal.status;
  const provider = sessionAgent(row)?.provider;
  const Icon = chat ? Bot : status === 'exited' ? CircleStop : Terminal;
  const icon = provider ? <ProviderIcon provider={provider} /> : <Icon size={15} />;
  return { name, status, icon };
}

function navigate(event: KeyboardEvent<HTMLDivElement>) {
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  );
  if (!(event.target instanceof HTMLButtonElement)) return;
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case 'ArrowRight':
      next = (index + 1) % buttons.length;
      break;
    case 'ArrowLeft':
      next = (index + buttons.length - 1) % buttons.length;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = buttons.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  buttons[next].focus();
}

const CLOSE_TITLE: Record<TabCloseAction['kind'], string> = {
  hide: 'Close tab without stopping the session',
  terminal: 'Close tab and remove this terminal',
  agent: 'Close tab and stop this chat',
};

function SessionTabs({
  tabs,
  panelId,
  onOverview,
  onClose,
}: {
  tabs: Tabs;
  panelId: string;
  onOverview?: () => void;
  /** Returns true when the tab closes now, false when a dialog opens instead. */
  onClose: (row: SessionRow) => boolean;
}) {
  const selectedTab = useRef<HTMLDivElement>(null);
  const selected = tabs.active?.key ?? (onOverview ? 'overview' : undefined);
  useLayoutEffect(() => {
    const tab = selectedTab.current;
    if (!selected || !tab?.parentElement) return;
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    // The active chat can load its controls after the tab strip has been laid out.
    const observer = new ResizeObserver(reveal);
    observer.observe(tab.parentElement);
    return () => observer.disconnect();
  }, [selected]);

  return (
    <div
      className="terminal-tab-strip"
      role="tablist"
      aria-label="Workspace sessions"
      onKeyDown={navigate}
    >
      {onOverview && (
        <div className="terminal-tab" ref={selected === 'overview' ? selectedTab : undefined}>
          <button
            type="button"
            className="terminal-tab-name"
            role="tab"
            aria-controls={panelId}
            aria-selected={selected === 'overview'}
            tabIndex={selected === 'overview' ? 0 : -1}
            onClick={onOverview}
          >
            <LayoutDashboard size={15} />
            <span>Overview</span>
          </button>
        </div>
      )}
      {tabs.visible.map((row, index) => {
        const { name, status, icon } = tabDetails(row);
        const active = selected === row.key;
        const label = `${name} · ${row.workspaceName} · ${status}`;
        const closeTitle = CLOSE_TITLE[tabCloseAction(row, tabs.isListed(row.key)).kind];
        return (
          <div className="terminal-tab" key={row.key} ref={active ? selectedTab : undefined}>
            <button
              type="button"
              className="terminal-tab-name"
              role="tab"
              aria-controls={panelId}
              aria-selected={active}
              aria-label={label}
              tabIndex={active || (!selected && index === 0) ? 0 : -1}
              title={label}
              onClick={() => tabs.open(row)}
            >
              {icon}
              <span>{name}</span>
            </button>
            <button
              type="button"
              className="terminal-tab-close"
              aria-label={`${closeTitle}: ${name} in ${row.workspaceName}`}
              title={closeTitle}
              tabIndex={active ? 0 : -1}
              onClick={(event) => {
                const bar = event.currentTarget.closest('.terminal-bar');
                const buttons = bar?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                const position = index + (onOverview ? 1 : 0);
                const next = active
                  ? (buttons?.[position + 1] ?? buttons?.[position - 1])
                  : bar?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
                // A confirmation dialog opened instead; it returns focus here on close.
                if (!onClose(row)) return;
                (next ?? bar?.querySelector<HTMLButtonElement>('.terminal-picker-toggle'))?.focus();
              }}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function SessionPicker({ tabs }: { tabs: Tabs }) {
  const id = useId();
  const popup = useRef<HTMLElement>(null);
  return (
    <>
      <button
        type="button"
        className="terminal-picker-toggle"
        popoverTarget={id}
        title="All sessions"
        aria-label="All sessions"
      >
        <Ellipsis size={17} />
      </button>
      <section
        className="terminal-menu terminal-picker"
        popover="auto"
        id={id}
        ref={popup}
        aria-label="All sessions"
      >
        <h2>All sessions</h2>
        <SessionChoices tabs={tabs} onSelect={() => popup.current?.hidePopover()} />
      </section>
    </>
  );
}

function SessionChoices({ tabs, onSelect }: { tabs: Tabs; onSelect?: () => void }) {
  return (
    <div className="session-choices">
      {tabs.available.map((row) => {
        const { name, status, icon } = tabDetails(row);
        return (
          <button
            key={row.key}
            type="button"
            onClick={() => {
              onSelect?.();
              tabs.open(row);
            }}
          >
            {icon}
            <span>
              {name}
              <small>
                {row.workspaceName} · {status}
              </small>
            </span>
            {row === tabs.active && <Check size={14} />}
          </button>
        );
      })}
    </div>
  );
}

interface Props {
  projectId: string;
  dashboard: Pick<
    Dashboard,
    | 'sessionTabs'
    | 'snapshot'
    | 'canLaunchSessions'
    | 'workspaceRemoval'
    | 'selectedWorkspaceId'
    | 'selectWorkspace'
    | 'selectedProject'
    | 'setSettings'
    | 'selectedGomindUser'
    | 'allEnrichedWorkspaces'
    | 'gomindStatuses'
    | 'tasksSnap'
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
  return {
    current,
    removing,
    launch,
    remove,
    name: current?.workspace.name ?? 'Unassigned sessions',
  };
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

export function SessionCanvas({ dashboard, projectId, children }: Props) {
  const { sessionTabs: tabs, snapshot } = dashboard;
  const panelId = useId();
  const bar = useRef<HTMLDivElement>(null);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);

  // Capture before xterm or direct typing can forward the shortcut to the host.
  function cycleTab(event: KeyboardEvent<HTMLElement>) {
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

  const { current, removing, launch, remove, name } = workspaceCanvasActions(dashboard, projectId);

  return (
    <>
      {tabs.view && (
        <div className="terminal-bar" ref={bar} onKeyDownCapture={cycleTab}>
          <SessionTabs
            tabs={tabs}
            panelId={panelId}
            onOverview={current ? () => tabs.showOverview(current.workspace) : undefined}
            onClose={dashboard.closeSessionTab}
          />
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
      <section
        className="terminal-canvas"
        onKeyDownCapture={cycleTab}
        role={tabs.view ? 'tabpanel' : undefined}
        id={panelId}
        aria-label={panelName(tabs)}
      >
        {children}
        {current && !tabs.active && dashboard.selectedProject && (
          <WorkspaceOverview
            key={JSON.stringify([
              tabs.scope,
              current.workspace.id,
              current.workspace.path,
              current.workspace.branch,
              current.workspace.repoId,
              dashboard.selectedGomindUser?.id,
              snapshot?.relay?.sharedOwner,
            ])}
            project={dashboard.selectedProject}
            sharedOwner={snapshot?.relay?.sharedOwner}
            onManageAccounts={() =>
              dashboard.setSettings({ project: dashboard.selectedProject, section: 'providers' })
            }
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
          />
        )}
      </section>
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
    return (
      <AgentSession
        row={row}
        projectId={projectId}
        accountId={
          projectAccountId(dashboard.selectedProject, row.agent.agentType) ||
          row.agent.accountId ||
          undefined
        }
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
}: Pick<Props, 'projectId' | 'dashboard'> & { actionsHost: HTMLElement | null }) {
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
        const active = row === tabs.active && foreground;
        return (
          <div className="terminal-page" key={row.key} hidden={row !== tabs.active}>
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
