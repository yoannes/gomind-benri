import {
  Brain,
  ChevronDown,
  CornerDownRight,
  ListTodo,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type {
  GomindTaskInfo,
  GomindUserInfo,
  ProjectTasksSnapshot,
  WorkflowConfig,
} from '../../shared/types';
import { findParentTask, matchesGomindUserAssignee } from '../../shared/workflow';
import { formatTime } from '../format-time';
import { taskStatusOptions } from '../task-status-options';
import { listUnlinkedTasks, type UnlinkedTaskRow } from '../unlinked-task-list';
import { readTaskStatusFilter, saveTaskStatusFilter } from '../workspace-preferences';
import { TaskCard } from './TaskCard';
import { TaskStatusFilter } from './TaskStatusFilter';
import type { WorkspaceCreation } from './use-workspace-creation';
import './tasks-without-workspace.css';

function TaskSync({ tasksSnap }: { tasksSnap: ProjectTasksSnapshot }) {
  return (
    <button
      type="button"
      className="btn btn-sm task-sync"
      disabled={tasksSnap.syncing}
      onClick={() => void window.benri.syncProjectTasks(tasksSnap.projectId)}
      aria-label={
        tasksSnap.syncing ? 'Syncing tasks…' : `Sync tasks from Gomind "${tasksSnap.collection}"`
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
  );
}

export function TaskActions({
  toggleRef,
  tasksSnap,
  count,
  canSearch,
  pending,
  overview,
  expanded,
  onToggle,
}: {
  toggleRef: Ref<HTMLButtonElement>;
  tasksSnap: ProjectTasksSnapshot;
  count: number;
  canSearch: boolean;
  pending: boolean;
  overview: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const label = overview ? (expanded ? 'Show less' : 'View all') : 'No workspace';
  return (
    <div className="task-actions">
      <TaskSync tasksSnap={tasksSnap} />
      {canSearch && (
        <button
          ref={toggleRef}
          type="button"
          className="btn btn-sm tasks-without-workspace"
          aria-expanded={expanded}
          aria-label={overview ? `${label} · No workspace ${count}` : undefined}
          onClick={onToggle}
        >
          {pending && <Loader2 size={12} className="spin" />}
          {label}
          {!overview && count > 0 && <span className="pill-count">{count}</span>}
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

interface Props {
  tasks: GomindTaskInfo[];
  openSubjects: ReadonlySet<string>;
  allTasks: GomindTaskInfo[];
  user: GomindUserInfo | null;
  projectId: string;
  fetchedAt: string | null;
  statusDisabled: boolean;
  statusFilterKey: string;
  config: WorkflowConfig;
  creation: WorkspaceCreation;
  onOpenTask: (task: GomindTaskInfo, button: HTMLButtonElement) => void;
  onChooseSkill: (task: GomindTaskInfo) => void;
  actions: ReactNode;
  expanded: boolean;
}

const NO_WORKSPACE_MINE_STORAGE_KEY = 'benri:noWorkspaceMine:v1';

function readSavedNoWorkspaceMine(projectId: string): boolean {
  try {
    const raw = window.localStorage.getItem(NO_WORKSPACE_MINE_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        (parsed as Record<string, unknown>)[projectId] === true
    );
  } catch {
    return false;
  }
}

function writeSavedNoWorkspaceMine(projectId: string, enabled: boolean): void {
  try {
    const raw = window.localStorage.getItem(NO_WORKSPACE_MINE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const next: Record<string, boolean> =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
    if (enabled) next[projectId] = true;
    else delete next[projectId];
    window.localStorage.setItem(NO_WORKSPACE_MINE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function priorityRank(task: GomindTaskInfo) {
  return task.priority && /^p\d+$/i.test(task.priority)
    ? Number(task.priority.slice(1))
    : Number.MAX_SAFE_INTEGER;
}

function matchesSearch(
  task: GomindTaskInfo,
  allTasks: GomindTaskInfo[],
  query: string,
  config: WorkflowConfig
) {
  if (!query) return true;
  return [
    task.id,
    task.title,
    task.description,
    task.parentId,
    findParentTask(task, allTasks)?.title,
    task.assignee || 'Unassigned',
    task.status,
    taskStatusLabel(task.status, config),
    task.status?.replace(/[-_]/g, ' '),
    task.priority,
    ...task.labels,
    ...task.dependsOn,
  ].some((field) => field?.toLowerCase().includes(query));
}

function TaskRows({
  items,
  collapsed,
  renderCard,
  depth = 0,
}: {
  items: UnlinkedTaskRow[];
  collapsed: ReadonlySet<string>;
  renderCard: (item: UnlinkedTaskRow, closed: boolean) => ReactNode;
  depth?: number;
}) {
  const indent = depth > 1 ? { marginInlineStart: `min(${(depth - 1) * 36}px, 25%)` } : undefined;
  return items.map((item) => {
    const closed = collapsed.has(item.id.toLowerCase());
    return (
      <li
        key={item.kind === 'task' ? `task:${item.task.subject}` : `reference:${item.id}`}
        className={depth ? 'task-list-child' : undefined}
      >
        <div className="task-list-row" style={indent}>
          {depth > 0 && (
            <CornerDownRight size={14} className="task-list-branch" aria-hidden="true" />
          )}
          {renderCard(item, closed)}
        </div>
        {item.children.length > 0 && (
          <ul className="task-subtasks" inert={closed}>
            <TaskRows
              items={item.children}
              collapsed={collapsed}
              renderCard={renderCard}
              depth={depth + 1}
            />
          </ul>
        )}
      </li>
    );
  });
}

function TaskSearch({
  search,
  fields,
  includesHidden,
  onSearch,
  count,
}: {
  search: string;
  fields: WorkflowConfig['gomind']['fields'];
  includesHidden: boolean;
  onSearch: (query: string) => void;
  count: number;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    searchInput.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="task-list-filters">
      <label className="search-box">
        <Search size={14} />
        <input
          ref={searchInput}
          type="search"
          aria-label="Search tasks without a workspace"
          placeholder={
            includesHidden
              ? 'Search all tasks, including completed and hidden tasks…'
              : `Search tasks, ${fields.labels?.label ?? 'labels'} or ${fields.assignee?.label ?? 'assignees'}…`
          }
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>
      <span role="status">
        {count} {count === 1 ? 'task' : 'tasks'}
      </span>
    </div>
  );
}

export function TasksWithoutWorkspace({
  tasks,
  openSubjects,
  allTasks,
  user,
  projectId,
  fetchedAt,
  statusDisabled,
  statusFilterKey,
  config,
  creation,
  onOpenTask,
  onChooseSkill,
  actions,
  expanded,
}: Props) {
  const heading = useId();
  const list = useRef<HTMLUListElement>(null);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  function toggleGroup(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      const key = id.toLowerCase();
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }
  function revealResults() {
    setCollapsed(new Set());
    list.current?.querySelector('.task-list-row')?.scrollIntoView({ block: 'nearest' });
  }
  const [search, setSearch] = useState('');
  const [statuses, setStatuses] = useState(() => readTaskStatusFilter(statusFilterKey));
  const [mineOnly, setMineOnly] = useState(() => readSavedNoWorkspaceMine(projectId));
  const open = tasks.filter((task) => openSubjects.has(task.subject));
  const options = taskStatusOptions(config, open, 'unlinked').map(({ status, count }) => ({
    value: status.toLowerCase(),
    label: taskStatusLabel(status, config),
    count,
  }));
  const selected = new Set(
    options.map(({ value }) => value).filter((value) => statuses.includes(value))
  );
  const query = expanded ? search.trim().toLowerCase() : '';
  const matching = selected.size
    ? open.filter((task) => task.status && selected.has(task.status.trim().toLowerCase()))
    : query
      ? tasks
      : open;
  const mine = new Set(matching.filter((task) => matchesGomindUserAssignee(task.assignee, user)));
  const visible = matching.filter(
    (task) => (!mineOnly || !user || mine.has(task)) && matchesSearch(task, allTasks, query, config)
  );
  // Preserve the collection's order for ties and non-numeric priorities.
  visible.sort(
    (a, b) => Number(mine.has(b)) - Number(mine.has(a)) || priorityRank(a) - priorityRank(b)
  );
  const listed = listUnlinkedTasks(visible, allTasks, expanded);
  const statusEdit = { projectId, fetchedAt, disabled: statusDisabled };

  return (
    <section className="section task-section" aria-labelledby={heading}>
      <div className="task-list-toolbar">
        <div className="section-header">
          <div className="triage-group">
            <h2 className="section-title" id={heading}>
              <ListTodo size={15} />
              Tasks without a workspace ({matching.length})
            </h2>
            {user && (
              <button
                type="button"
                className={`filter-pill${mineOnly ? ' active' : ''}`}
                aria-label={`Mine ${mine.size} · Tasks without a workspace`}
                aria-pressed={mineOnly}
                onClick={() => {
                  revealResults();
                  writeSavedNoWorkspaceMine(projectId, !mineOnly);
                  setMineOnly(!mineOnly);
                }}
              >
                Mine <span className="pill-count">{mine.size}</span>
              </button>
            )}
          </div>
          <div className="task-list-actions">
            <TaskStatusFilter
              fieldLabel={config.gomind.fields.status.label}
              options={options}
              selected={selected}
              onChange={(values) => {
                revealResults();
                saveTaskStatusFilter(statusFilterKey, values);
                setStatuses(values);
              }}
            />
            {actions}
          </div>
        </div>
        {expanded && (
          <TaskSearch
            fields={config.gomind.fields}
            includesHidden={!selected.size && tasks.length > open.length}
            search={search}
            onSearch={(value) => {
              revealResults();
              setSearch(value);
            }}
            count={visible.length}
          />
        )}
      </div>
      {listed.length === 0 ? (
        <div className="empty-state-box" role="status">
          {!open.length && !query && !selected.size
            ? 'Search for a completed or hidden task to create a workspace.'
            : 'No tasks match these filters.'}
        </div>
      ) : (
        <ul
          ref={list}
          className={expanded ? 'task-list' : 'task-list task-preview'}
          aria-label="Matching Gomind tasks"
        >
          <TaskRows
            items={listed}
            collapsed={collapsed}
            renderCard={(item, closed) => (
              <TaskCard
                task={item.task ?? item.id}
                reference={item.kind === 'reference'}
                allTasks={allTasks}
                preview={!expanded}
                isMine={matchesGomindUserAssignee(item.task?.assignee, user)}
                group={
                  item.children.length
                    ? { collapsed: closed, onToggle: () => toggleGroup(item.id) }
                    : undefined
                }
                config={config}
                statusEdit={
                  item.kind === 'task' && openSubjects.has(item.task.subject)
                    ? statusEdit
                    : undefined
                }
                creation={item.kind === 'task' ? creation : undefined}
                onOpenTask={onOpenTask}
                onChooseSkill={onChooseSkill}
              />
            )}
          />
        </ul>
      )}
    </section>
  );
}
