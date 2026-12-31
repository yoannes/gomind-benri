import {
  Bot,
  Check,
  CircleStop,
  Ellipsis,
  LayoutDashboard,
  Terminal,
  Workflow,
  X,
} from 'lucide-react';
import { type KeyboardEvent, useId, useLayoutEffect, useRef } from 'react';
import type { Dashboard } from '../use-dashboard';
import {
  type SessionRow,
  sessionAgent,
  sessionTitle,
  type TabCloseAction,
  tabCloseAction,
} from '../workspace-sessions';
import { ProviderIcon } from './ProviderIcon';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { WorkspaceFileIcon } from './WorkspaceFileIcon';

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

function fileTabLabels(items: WorkspaceFileTabs['items']) {
  const counts = new Map<string, number>();
  const tabs = items.map((file) => {
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return { ...file, name };
  });
  return tabs.map(({ path, name, draft, preview }) => {
    const hint = preview ? 'Preview. Double-click or press Enter to keep open.' : undefined;
    const parent = path === name ? '/' : path.slice(0, path.lastIndexOf('/'));
    return {
      path,
      name,
      draft,
      preview,
      hint,
      folder: counts.get(name) === 1 ? null : parent,
      label: draft ? `${path} · Unsaved changes` : path,
      title: hint ? `${path}\n${hint}` : path,
    };
  });
}

export function SessionTabs({
  tabs,
  panelId,
  files,
  onOverview,
  onClose,
}: {
  tabs: Tabs;
  panelId: string;
  files: WorkspaceFileTabs;
  onOverview?: () => void;
  /** Returns true when the tab closes now, false when a dialog opens instead. */
  onClose: (row: SessionRow) => boolean;
}) {
  const selectedTab = useRef<HTMLDivElement>(null);
  const selected = files.active
    ? `file:${files.active}`
    : (tabs.active?.key ?? (onOverview ? 'overview' : undefined));
  useLayoutEffect(() => {
    const tab = selectedTab.current;
    if (!selected || !tab?.parentElement) return;
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (selected.startsWith('file:') && document.activeElement === document.body) {
      tab.querySelector('button')?.focus();
    }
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
            id={selected === 'overview' ? `${panelId}-tab` : undefined}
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
              id={active ? `${panelId}-tab` : undefined}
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
      {fileTabLabels(files.items).map((file) => {
        const { path, draft, preview } = file;
        const active = files.active === path;
        return (
          <div className="terminal-tab" key={path} ref={active ? selectedTab : undefined}>
            <button
              type="button"
              role="tab"
              className="terminal-tab-name"
              aria-controls={panelId}
              id={active ? `${panelId}-tab` : undefined}
              aria-selected={active}
              aria-label={file.label}
              aria-description={file.hint}
              title={file.title}
              tabIndex={active ? 0 : -1}
              onClick={() => files.open(path)}
              onDoubleClick={() => files.open(path, true)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || !preview) return;
                event.preventDefault();
                files.open(path, true);
              }}
            >
              <WorkspaceFileIcon path={path} />
              <span className={preview ? 'file-tab-preview' : undefined}>{file.name}</span>
              {file.folder && <span className="file-tab-folder">{file.folder}</span>}
              {draft && <i className="file-dirty" aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="terminal-tab-close"
              aria-label={`Close ${path}`}
              title="Close file"
              tabIndex={active ? 0 : -1}
              onClick={() => {
                if (!files.close(path)) return;
                requestAnimationFrame(() => selectedTab.current?.querySelector('button')?.focus());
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

export function SessionPicker({ tabs }: { tabs: Tabs }) {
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

export function SessionChoices({ tabs, onSelect }: { tabs: Tabs; onSelect?: () => void }) {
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
