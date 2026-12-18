import {
  ChevronDown,
  GitBranch,
  Link2,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  User,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  GomindTaskInfo,
  GomindUserInfo,
  OrcaRepoInfo,
  ProjectConfig,
  WorkflowConfig,
} from '../../shared/types';
import {
  canCreateTaskWorkspace,
  expandPattern,
  matchesGomindUserAssignee,
  taskWorkspaceNames,
  workspaceProvider,
} from '../../shared/workflow';
import { TaskPriorityBadge } from './StatusBadge';
import type { WorkspaceCreation } from './use-workspace-creation';
import './tasks-without-workspace.css';

interface Props {
  tasks: GomindTaskInfo[];
  user: GomindUserInfo | null;
  project: ProjectConfig;
  config: WorkflowConfig;
  hasOrcaConfig?: boolean;
  creation: WorkspaceCreation;
  onChooseSkill: (task: GomindTaskInfo, repoId?: string) => void;
}

function statusLabel(status: string | null) {
  return status?.replace(/[-_]/g, ' ');
}

function RepoPicker({
  project,
  value,
  onChange,
}: {
  project: ProjectConfig;
  value: string;
  onChange: (repoId: string) => void;
}) {
  const [repos, setRepos] = useState<OrcaRepoInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      setError(null);
      void window.benri
        .listOrcaRepos(project)
        .then((res) => {
          if (cancelled) return;
          const gitRepos = res.repos.filter((repo) => repo.kind === 'git');
          setRepos(gitRepos);
          setError(res.error || (gitRepos.length ? null : 'No Git repositories found in Orca.'));
        })
        .catch(() => {
          if (!cancelled) setError('Could not load Orca repositories.');
        });
    };
    retry.current = load;
    load();
    return () => {
      cancelled = true;
    };
  }, [project]);
  return (
    <div className="task-repo-picker">
      <GitBranch size={13} />
      {error ? (
        <>
          <span role="alert">{error}</span>
          <button className="btn btn-sm" type="button" onClick={() => retry.current()}>
            Retry
          </button>
        </>
      ) : (
        <select
          aria-label="Repository for new workspaces"
          value={value}
          disabled={!repos.length}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">
            {repos.length ? 'Choose a repository…' : 'Loading repositories…'}
          </option>
          {repos.map((repo) => (
            <option key={repo.id} value={repo.id}>
              {repo.displayName} · {repo.path}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function creationDetails(task: GomindTaskInfo, config: WorkflowConfig, hasOrcaConfig?: boolean) {
  const { name, branch } = taskWorkspaceNames(task.id, config);
  const { runSetup, statusAfterCreate, worktreeRoot } = config.workspaceCreate;
  const provider =
    hasOrcaConfig === undefined
      ? config.workspaceCreate.provider
      : workspaceProvider(config, hasOrcaConfig);
  const details =
    provider === 'git'
      ? ['Git', `${worktreeRoot.replace(/\/+$/, '')}/${name}`, branch]
      : provider === 'orca'
        ? ['Orca', name, branch, runSetup ? 'Run setup' : 'Skip setup']
        : [name, branch, 'Orca if orca.yaml exists, otherwise Git'];
  if (statusAfterCreate) details.push(`Move to ${statusLabel(statusAfterCreate)}`);
  return details;
}

function creationAction(pending: boolean, retry: boolean, skillName?: string) {
  if (pending) return { action: 'Creating…', icon: Loader2 };
  const action = skillName
    ? `Create & run ${skillName}`
    : retry
      ? 'Retry creation'
      : 'Create workspace';
  return { action, icon: retry ? RefreshCw : skillName ? Play : Plus };
}

function CreateWorkspace({
  task,
  config,
  repoId,
  creation,
  hasOrcaConfig,
  onChooseSkill,
}: {
  task: GomindTaskInfo;
  config: WorkflowConfig;
  repoId?: string;
  hasOrcaConfig?: boolean;
  creation: WorkspaceCreation;
  onChooseSkill: Props['onChooseSkill'];
}) {
  const menuId = useId();
  const request = creation.requests.find((item) => item.taskId === task.id);
  const pending = request && !request.result;
  const failed = request?.result?.ok === false;
  const { skill } = config.workspaceCreate;
  const automatic =
    skill.enabled && skill.autoRun && skill.default
      ? {
          name: skill.default,
          arguments: expandPattern(skill.arguments, task.id),
          agent: skill.agent,
        }
      : undefined;
  const details = creationDetails(task, config, hasOrcaConfig);
  const needsSelection = repoId === '';
  const retry = failed && request.repoId === repoId;
  const selected = retry ? request.skill : automatic;
  if (selected) details.push(`${selected.agent} · ${selected.name} ${selected.arguments}`);
  const disabled = needsSelection || pending || request?.result?.ok;
  const { action, icon: Icon } = creationAction(Boolean(pending), retry, selected?.name);
  return (
    <>
      <div className="task-create-actions">
        <button
          className="btn btn-sm task-workspace-create"
          type="button"
          disabled={disabled}
          aria-label={`${action} for ${task.id}`}
          title={needsSelection ? 'Choose a repository first' : details.join(' · ')}
          onClick={() => void creation.create(task.id, repoId, selected)}
        >
          <Icon size={12} className={pending ? 'spin' : undefined} />
          <span>{action}</span>
        </button>
        {skill.enabled && (
          <>
            <button
              type="button"
              className="btn btn-sm task-workspace-create task-create-options"
              disabled={disabled}
              popoverTarget={menuId}
              title="Workspace options"
              aria-label={`Workspace options for ${task.id}`}
            >
              <ChevronDown size={13} />
            </button>
            <div id={menuId} popover="auto" className="task-create-menu">
              <button
                type="button"
                popoverTarget={menuId}
                popoverTargetAction="hide"
                onClick={() => void creation.create(task.id, repoId)}
              >
                <Plus size={13} /> Create workspace only
              </button>
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget.closest<HTMLElement>('.task-list-popover')?.hidePopover();
                  onChooseSkill(task, repoId);
                }}
              >
                <Play size={13} /> Create &amp; run skill…
              </button>
            </div>
          </>
        )}
      </div>
      {request?.result && !request.result.ok && (
        <div className="task-workspace-error" role="alert">
          {request.result.error}
        </div>
      )}
    </>
  );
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

function TaskList({ tasks, user, project, config, creation, hasOrcaConfig, onChooseSkill }: Props) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    searchInput.current?.focus();
  }, []);
  const [mineOnly, setMineOnly] = useState(() => readSavedNoWorkspaceMine(project.id));
  const [repoId, setRepoId] = useState(project.orcaRepoId ?? '');
  const toggleMine = () => {
    setMineOnly((prev) => {
      const next = !prev;
      writeSavedNoWorkspaceMine(project.id, next);
      return next;
    });
  };
  const query = search.trim().toLowerCase();
  const mine = tasks.filter((task) => matchesGomindUserAssignee(task.assignee, user));
  const visible = (mineOnly && user ? mine : tasks).filter((task) => {
    if (!query) return true;
    const fields = [
      task.id,
      task.title,
      task.assignee || 'Unassigned',
      task.status,
      statusLabel(task.status),
      task.priority,
    ];
    return fields.some((field) => field?.toLowerCase().includes(query));
  });

  return (
    <>
      <div className="task-list-filters">
        <label className="search-box">
          <Search size={14} />
          <input
            ref={searchInput}
            type="search"
            aria-label="Search tasks without a workspace"
            placeholder="Search tasks, status or assignee"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        {user && (
          <button
            type="button"
            className={`filter-pill${mineOnly ? ' active' : ''}`}
            aria-pressed={mineOnly}
            onClick={toggleMine}
          >
            Mine <span className="pill-count">{mine.length}</span>
          </button>
        )}
      </div>
      {!project.repositoryPath &&
        !project.orcaRepoId &&
        tasks.some((task) => canCreateTaskWorkspace(task, config)) && (
          <RepoPicker project={project} value={repoId} onChange={setRepoId} />
        )}
      {visible.length === 0 ? (
        <p role="status">No tasks match these filters.</p>
      ) : (
        <ul key={`${mineOnly}-${query}`} aria-label="Matching Gomind tasks">
          {visible.map((task) => (
            <li key={task.subject}>
              <span className="mono workspace-key">{task.id}</span>
              <div className="task-list-content">
                <strong>{task.title}</strong>
                <div className="task-list-meta">
                  <span className={`task-state ${task.lifecycle}`}>{statusLabel(task.status)}</span>
                  <span>
                    <User size={12} />
                    {task.assignee || 'Unassigned'}
                  </span>
                  <TaskPriorityBadge priority={task.priority} />
                  {task.dependsOn.length > 0 && (
                    <span
                      className="badge badge-gray"
                      title={`Depends on ${task.dependsOn.join(', ')}`}
                    >
                      <Link2 size={11} />
                      {task.dependsOn.join(', ')}
                    </span>
                  )}
                  {canCreateTaskWorkspace(task, config) && (
                    <CreateWorkspace
                      task={task}
                      config={config}
                      repoId={project.repositoryPath ? undefined : repoId}
                      creation={creation}
                      hasOrcaConfig={hasOrcaConfig}
                      onChooseSkill={onChooseSkill}
                    />
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function TasksWithoutWorkspace(props: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className="btn btn-sm tasks-without-workspace"
        popoverTarget={id}
        title="Open Gomind tasks without a workspace"
      >
        {props.creation.requests.some((request) => !request.result) && (
          <Loader2 size={12} className="spin" />
        )}
        No workspace <span className="pill-count">{props.tasks.length}</span>
        <ChevronDown size={12} />
      </button>
      <section
        id={id}
        className="task-list-popover"
        popover="auto"
        aria-labelledby={`${id}-heading`}
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        <header>
          <h3 id={`${id}-heading`}>Open tasks without a workspace</h3>
          <button
            type="button"
            aria-label="Close task list"
            popoverTarget={id}
            popoverTargetAction="hide"
          >
            <X size={15} />
          </button>
        </header>
        {open && <TaskList {...props} />}
      </section>
    </>
  );
}
