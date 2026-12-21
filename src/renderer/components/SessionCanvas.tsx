import { Bot, Check, CircleStop, Ellipsis, Plus, Terminal, Workflow, X } from 'lucide-react';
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
import './session-canvas.css';

const AgentSession = lazy(() =>
  import('./AgentSession').then((module) => ({ default: module.AgentSession }))
);

const AutopilotRunView = lazy(() =>
  import('./AutopilotRunView').then((module) => ({ default: module.AutopilotRunView }))
);

type Tabs = Dashboard['sessionTabs'];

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
  onClose,
}: {
  tabs: Tabs;
  panelId: string;
  /** Returns true when the tab closes now, false when a dialog opens instead. */
  onClose: (row: SessionRow) => boolean;
}) {
  const selectedTab = useRef<HTMLDivElement>(null);
  const selected = tabs.active?.key;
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
                const next = buttons?.[index + 1] ?? buttons?.[index - 1];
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
        {tabs.available.map((row) => {
          const { name, status, icon } = tabDetails(row);
          return (
            <button
              key={row.key}
              type="button"
              onClick={() => {
                popup.current?.hidePopover();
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
      </section>
    </>
  );
}

function EmptyWorkspace({
  name,
  tabs,
  onLaunch,
  relayConnected,
}: {
  name: string;
  tabs: Tabs;
  onLaunch?: (kind: 'agent' | 'terminal' | 'autopilot') => void;
  relayConnected?: boolean;
}) {
  const first = tabs.visible[0] ?? tabs.available[0];
  return (
    <div className="empty-state workspace-empty">
      <Terminal size={26} />
      <h2>{name}</h2>
      {first ? (
        <button type="button" className="btn" onClick={() => tabs.open(first)}>
          {tabs.visible.length ? 'Open' : 'Reopen'} {tabDetails(first).name}
        </button>
      ) : (
        <>
          <p>No terminals, chats, or Autopilot runs in this workspace.</p>
          {onLaunch ? (
            <div className="workspace-empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onLaunch('terminal')}
              >
                <Terminal size={14} /> New terminal
              </button>
              <button type="button" className="btn" onClick={() => onLaunch('agent')}>
                <Bot size={14} /> New agent
              </button>
              {relayConnected && (
                <button type="button" className="btn" onClick={() => onLaunch('autopilot')}>
                  <Workflow size={14} /> Autopilot
                </button>
              )}
            </div>
          ) : (
            <p>A workspace path and a connected runtime are required to start a session.</p>
          )}
        </>
      )}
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
    | 'selectedGomindUser'
    | 'allEnrichedWorkspaces'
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

export function SessionCanvas({ dashboard, projectId, children }: Props) {
  const {
    sessionTabs: tabs,
    snapshot,
    canLaunchSessions,
    workspaceRemoval,
    selectedWorkspaceId,
    allEnrichedWorkspaces,
    setLaunchTarget,
  } = dashboard;
  const panelId = useId();
  const bar = useRef<HTMLDivElement>(null);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);

  // Capture before xterm or direct typing can forward the shortcut to the host.
  function cycleTab(event: KeyboardEvent<HTMLElement>) {
    if (!event.ctrlKey || event.key !== 'Tab' || !bar.current) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = bar.current.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (!buttons.length || (buttons.length === 1 && tabs.active)) return;
    const index = tabs.active ? tabs.visible.indexOf(tabs.active) : event.shiftKey ? 0 : -1;
    const next = (index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next].focus();
    buttons[next].click();
  }

  const current = allEnrichedWorkspaces.find(
    ({ workspace }) => workspace.id === selectedWorkspaceId
  );
  const removing = workspaceRemoval.isRemoving(selectedWorkspaceId);
  const launch =
    !removing && canLaunchSessions && current?.workspace.path
      ? (kind: 'terminal' | 'agent' | 'autopilot') =>
          setLaunchTarget({ projectId, kind, workspace: current.workspace, task: current.task })
      : undefined;
  const name = current?.workspace.name ?? 'Unassigned sessions';

  return (
    <>
      {tabs.view && (
        <div className="terminal-bar" ref={bar} onKeyDownCapture={cycleTab}>
          {tabs.visible.length > 0 && (
            <SessionTabs tabs={tabs} panelId={panelId} onClose={dashboard.closeSessionTab} />
          )}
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
          {current && (
            <SharedActivityButton
              target={{ projectId, workspaceId: current.workspace.id }}
              path={current.workspace.path}
              name={name}
            />
          )}
          <div className="terminal-bar-actions" ref={setActionsHost} />
          {tabs.available.length > 0 && <SessionPicker tabs={tabs} />}
        </div>
      )}
      <section
        className="terminal-canvas"
        onKeyDownCapture={cycleTab}
        role={tabs.visible.length ? 'tabpanel' : undefined}
        id={panelId}
        aria-label={tabs.active ? tabDetails(tabs.active).name : tabs.view ? name : 'Dashboard'}
      >
        <div className="main-scroll" hidden={!!tabs.view}>
          {children}
        </div>
        {tabs.view && !tabs.active && (
          <EmptyWorkspace
            name={name}
            tabs={tabs}
            onLaunch={launch}
            relayConnected={snapshot?.relay?.state === 'connected'}
          />
        )}
        {snapshot?.connected && (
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
        workspaceAgents={workspaceAgents}
        projectWorkspaces={projectWorkspaces}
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
        active={active}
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
