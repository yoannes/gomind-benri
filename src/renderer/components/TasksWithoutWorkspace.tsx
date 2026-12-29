import {
  Brain,
  ChevronDown,
  CornerDownRight,
  Link2,
  ListTodo,
  Loader2,
  RefreshCw,
  Search,
  User,
} from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';
import { taskStatusLabel } from '../../shared/task-status';
import type {
  GomindTaskInfo,
  GomindUserInfo,
  ProjectTasksSnapshot,
  WorkflowConfig,
} from '../../shared/types';
import {
  canCreateTaskWorkspace,
  findParentTask,
  matchesGomindUserAssignee,
} from '../../shared/workflow';
import { formatTime } from '../format-time';
import { taskStatusOptions } from '../task-status-options';
import { readTaskStatusFilter, saveTaskStatusFilter } from '../workspace-preferences';
import { CreateTaskWorkspace } from './CreateTaskWorkspace';
import { TaskPriorityBadge } from './StatusBadge';
import { TaskFieldLabel, TaskLabels } from './TaskFields';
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
  pending,
  overview,
  expanded,
  onToggle,
}: {
  toggleRef: Ref<HTMLButtonElement>;
  tasksSnap: ProjectTasksSnapshot;
  count: number;
  pending: boolean;
  overview: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const label = overview ? (expanded ? 'Show less' : 'View all') : 'No workspace';
  return (
    <div className="task-actions">
      <TaskSync tasksSnap={tasksSnap} />
      {count > 0 && (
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
          {!overview && <span className="pill-count">{count}</span>}
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

interface Props {
  tasks: GomindTaskInfo[];
  allTasks: GomindTaskInfo[];
  user: GomindUserInfo | null;
  projectId: string;
  statusFilterKey: string;
  config: WorkflowConfig;
  creation: WorkspaceCreation;
  onOpenTask: (task: GomindTaskInfo, button: HTMLButtonElement) => void;
  onChooseSkill: (task: GomindTaskInfo) => void;
  actions: ReactNode;
  expanded: boolean;
}

interface ListedTask {
  task: GomindTaskInfo;
  parent: GomindTaskInfo | null;
  nested: boolean;
}

const subtaskOrder = new Intl.Collator(undefined, { numeric: true });

function orderUnlinkedTasks(
  visible: GomindTaskInfo[],
  allTasks: readonly GomindTaskInfo[]
): ListedTask[] {
  const byId = new Map(visible.map((task) => [task.id.toLowerCase(), task]));
  const childrenByParent = new Map<string, GomindTaskInfo[]>();
  const roots: GomindTaskInfo[] = [];
  for (const task of visible) {
    const parentKey = task.parentId?.trim().toLowerCase();
    if (parentKey && byId.has(parentKey)) {
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(task);
      childrenByParent.set(parentKey, list);
    } else {
      roots.push(task);
    }
  }
  const out: ListedTask[] = [];
  const placed = new Set<string>();
  const append = (task: GomindTaskInfo, nested: boolean) => {
    const key = task.id.toLowerCase();
    if (placed.has(key)) return;
    placed.add(key);
    out.push({ task, parent: findParentTask(task, allTasks), nested });
    const children = (childrenByParent.get(key) ?? []).sort((a, b) =>
      subtaskOrder.compare(a.id, b.id)
    );
    for (const child of children) append(child, true);
  };
  for (const root of roots) append(root, false);
  for (const task of visible) append(task, false);
  return out;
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

function TaskParent({ task, parent, nested, label }: ListedTask & { label?: string }) {
  const id = parent?.id ?? task.parentId;
  if (nested || !id) return null;
  return (
    <div className="task-list-parent">
      <CornerDownRight size={12} />
      <TaskFieldLabel label={label} />
      <span className="mono">{id}</span>
      {parent && parent.title !== id && <span>{parent.title}</span>}
    </div>
  );
}

function TaskMetadata({
  task,
  fields,
  isMine,
  expanded,
}: {
  task: GomindTaskInfo;
  fields: WorkflowConfig['gomind']['fields'];
  isMine: boolean;
  expanded: boolean;
}) {
  return (
    <>
      <span className="task-meta-pill" title={task.assignee ?? undefined}>
        <User size={12} />
        <span>
          <TaskFieldLabel label={fields.assignee?.label} />
          {isMine && !expanded ? 'You' : task.assignee || 'Unassigned'}
        </span>
        {isMine && expanded && <span className="badge badge-blue">You</span>}
      </span>
      {task.dependsOn.length > 0 && (
        <span className="task-dependencies">
          <Link2 size={12} />
          {fields.dependsOn?.label ?? 'Depends on'} {task.dependsOn.join(', ')}
        </span>
      )}
      {expanded && <TaskLabels label={fields.labels?.label} labels={task.labels} />}
    </>
  );
}

function TaskCard({
  item,
  isMine,
  expanded,
  config,
  creation,
  onOpenTask,
  onChooseSkill,
}: Pick<Props, 'config' | 'creation' | 'onOpenTask' | 'onChooseSkill' | 'expanded'> & {
  item: ListedTask;
  isMine: boolean;
}) {
  const { task, nested } = item;
  const { fields } = config.gomind;
  const [details, setDetails] = useState(false);
  const hasDetails = Boolean(
    task.description || task.updatedAt || (!expanded && task.labels.length)
  );
  return (
    <li className={nested ? 'task-list-child' : undefined}>
      {nested && <CornerDownRight size={14} className="task-list-branch" aria-hidden="true" />}
      <article className="task-card" aria-label={`Task ${task.id}`}>
        <div className="task-card-heading">
          <button
            type="button"
            className="task-open workspace-key mono"
            aria-label={`Open task ${task.id}`}
            onClick={(event) => onOpenTask(task, event.currentTarget)}
          >
            {task.id}
          </button>
          {task.title !== task.id && (
            <h3 title={task.title}>
              <TaskFieldLabel label={fields.title.label} />
              {task.title}
            </h3>
          )}
          <TaskPriorityBadge priority={task.priority} label={fields.priority?.label} />
          <span className={`task-state ${task.lifecycle}`}>
            <span>
              <TaskFieldLabel label={fields.status.label} />
              {taskStatusLabel(task.status, config)}
            </span>
          </span>
        </div>
        <TaskParent {...item} label={fields.parent?.label} />
        <div className="task-card-footer">
          <TaskMetadata task={task} fields={fields} isMine={isMine} expanded={expanded} />
          {hasDetails && (
            <button
              type="button"
              className="workspace-details-toggle"
              aria-label={`Details for ${task.id}`}
              aria-expanded={details}
              onClick={() => setDetails(!details)}
            >
              Details <ChevronDown size={12} />
            </button>
          )}
          {canCreateTaskWorkspace(task, config) && (
            <CreateTaskWorkspace
              task={task}
              config={config}
              creation={creation}
              onChooseSkill={onChooseSkill}
            />
          )}
        </div>
        {details && hasDetails && (
          <div className="task-card-details">
            {task.description && (
              <p>
                <TaskFieldLabel label={fields.description?.label} />
                {task.description}
              </p>
            )}
            {!expanded && <TaskLabels label={fields.labels?.label} labels={task.labels} />}
            {task.updatedAt && (
              <span>
                {fields.updatedAt?.label ?? 'Updated'} {task.updatedAt}
              </span>
            )}
          </div>
        )}
      </article>
    </li>
  );
}

function TaskSearch({
  search,
  fields,
  onSearch,
  count,
}: {
  search: string;
  fields: WorkflowConfig['gomind']['fields'];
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
          placeholder={`Search tasks, ${fields.labels?.label ?? 'labels'} or ${fields.assignee?.label ?? 'assignees'}…`}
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
  allTasks,
  user,
  projectId,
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
  function revealResults() {
    list.current?.firstElementChild?.scrollIntoView({ block: 'nearest' });
  }
  const [search, setSearch] = useState('');
  const [statuses, setStatuses] = useState(() => readTaskStatusFilter(statusFilterKey));
  const [mineOnly, setMineOnly] = useState(() => readSavedNoWorkspaceMine(projectId));
  const options = taskStatusOptions(config, tasks, 'unlinked').map(({ status, count }) => ({
    value: status.toLowerCase(),
    label: taskStatusLabel(status, config),
    count,
  }));
  const selected = new Set(
    options.map(({ value }) => value).filter((value) => statuses.includes(value))
  );
  const matching = selected.size
    ? tasks.filter((task) => task.status && selected.has(task.status.trim().toLowerCase()))
    : tasks;
  const mine = new Set(matching.filter((task) => matchesGomindUserAssignee(task.assignee, user)));
  const query = expanded ? search.trim().toLowerCase() : '';
  const visible = matching.filter(
    (task) => (!mineOnly || !user || mine.has(task)) && matchesSearch(task, allTasks, query, config)
  );
  // Preserve the collection's order for ties and non-numeric priorities.
  visible.sort(
    (a, b) => Number(mine.has(b)) - Number(mine.has(a)) || priorityRank(a) - priorityRank(b)
  );
  const listed = expanded
    ? orderUnlinkedTasks(visible, allTasks)
    : visible
        .slice(0, 3)
        .map((task) => ({ task, parent: findParentTask(task, allTasks), nested: false }));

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
            search={search}
            onSearch={(value) => {
              revealResults();
              setSearch(value);
            }}
            count={listed.length}
          />
        )}
      </div>
      {listed.length === 0 ? (
        <div className="empty-state-box" role="status">
          No tasks match these filters.
        </div>
      ) : (
        <ul
          ref={list}
          className={expanded ? 'task-list' : 'task-list task-preview'}
          aria-label="Matching Gomind tasks"
        >
          {listed.map((item) => (
            <TaskCard
              key={item.task.subject}
              item={item}
              isMine={mine.has(item.task)}
              expanded={expanded}
              config={config}
              creation={creation}
              onOpenTask={onOpenTask}
              onChooseSkill={onChooseSkill}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
