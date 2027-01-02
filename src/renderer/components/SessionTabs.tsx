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
import { inTabOrder } from '../use-tab-order';
import {
  type SessionRow,
  sessionAgent,
  sessionTitle,
  type TabCloseAction,
  tabCloseAction,
} from '../workspace-sessions';
import { ProviderIcon } from './ProviderIcon';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { useTabDrag } from './use-tab-drag';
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

function fileTabs(files: WorkspaceFileTabs) {
  const counts = new Map<string, number>();
  const tabs = files.items.map((file) => {
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return { ...file, name };
  });
  return tabs.map(({ path, name, draft, preview }) => {
    const hint = preview ? 'Preview. Double-click or press Enter to keep open.' : undefined;
    const parent = path === name ? '/' : path.slice(0, path.lastIndexOf('/'));
    return {
      kind: 'file' as const,
      key: files.keyFor(path),
      path,
      preview,
      hint,
      content: (
        <>
          <WorkspaceFileIcon path={path} />
          <span className={preview ? 'file-tab-preview' : undefined}>{name}</span>
          {counts.get(name) !== 1 && <span className="file-tab-folder">{parent}</span>}
          {draft && <i className="file-dirty" aria-hidden="true" />}
        </>
      ),
      closeLabel: `Close ${path}`,
      closeTitle: 'Close file',
      label: draft ? `${path} · Unsaved changes` : path,
      title: hint ? `${path}\n${hint}` : path,
    };
  });
}

function sessionTab(row: SessionRow, tabs: Tabs) {
  const { name, status, icon } = tabDetails(row);
  const label = `${name} · ${row.workspaceName} · ${status}`;
  const closeTitle = CLOSE_TITLE[tabCloseAction(row, tabs.isListed(row.key)).kind];
  return {
    kind: 'session' as const,
    key: row.key,
    row,
    label,
    hint: undefined,
    title: label,
    closeTitle,
    closeLabel: `${closeTitle}: ${name} in ${row.workspaceName}`,
    content: (
      <>
        {icon}
        <span>{name}</span>
      </>
    ),
  };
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
  const items = inTabOrder(
    [...tabs.visible.map((row) => sessionTab(row, tabs)), ...fileTabs(files)],
    tabs.order,
    (item) => item.key
  );
  const keys = items.map((item) => item.key);
  const drag = useTabDrag(keys, tabs.setOrder);
  useLayoutEffect(() => {
    if (keys.length !== tabs.order.length || keys.some((key, i) => key !== tabs.order[i])) {
      tabs.setOrder(keys);
    }
  }, [keys, tabs.order, tabs.setOrder]);

  const selectedTab = useRef<HTMLDivElement>(null);
  const selected = files.active
    ? files.keyFor(files.active)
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
      <div className="terminal-tab-scroll" {...drag.strip}>
        {items.map((item, index) => {
          const active = item.key === selected;
          const file = item.kind === 'file' ? item : null;
          return (
            <div
              className="terminal-tab"
              key={item.key}
              ref={active ? selectedTab : undefined}
              data-drag={drag.marker(index)}
            >
              <button
                {...drag.handle(index)}
                type="button"
                className="terminal-tab-name"
                role="tab"
                aria-controls={panelId}
                id={active ? `${panelId}-tab` : undefined}
                aria-selected={active}
                aria-label={item.label}
                aria-description={item.hint}
                tabIndex={active || (!selected && index === 0) ? 0 : -1}
                title={item.title}
                onClick={() => (item.kind === 'file' ? files.open(item.path) : tabs.open(item.row))}
                onDoubleClick={file ? () => files.open(file.path, true) : undefined}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || !file?.preview) return;
                  event.preventDefault();
                  files.open(file.path, true);
                }}
              >
                {item.content}
              </button>
              <button
                type="button"
                className="terminal-tab-close"
                aria-label={item.closeLabel}
                title={item.closeTitle}
                tabIndex={active ? 0 : -1}
                onClick={(event) => {
                  const bar = event.currentTarget.closest('.terminal-bar');
                  const closed =
                    item.kind === 'file' ? files.close(item.path, keys) : onClose(item.row);
                  // A confirmation dialog returns focus to the close button itself.
                  if (!closed) return;
                  requestAnimationFrame(() => {
                    const next = selectedTab.current?.querySelector('button');
                    (
                      next ?? bar?.querySelector<HTMLButtonElement>('.terminal-picker-toggle')
                    )?.focus();
                  });
                }}
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
      </div>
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
