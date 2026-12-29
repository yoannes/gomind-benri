import {
  type TaskChatSelection,
  type TaskChatView,
  taskChatScope,
} from '../../src/shared/task-chat';
import type { ProjectConfig, ProjectSnapshot, ProjectTasksSnapshot } from '../../src/shared/types';
import { getOpenTasksWithoutWorkspace, matchTaskToWorkspace } from '../../src/shared/workflow';
import type { GomindAuthService } from './gomind-auth';
import type { GomindTasksService } from './gomind-tasks';
import type { FactoryMonitor } from './monitor';
import type { RelayManager } from './relay-manager';

interface Sources {
  getProject: (id: string) => ProjectConfig | undefined;
  monitor: Pick<FactoryMonitor, 'getAllSnapshots'>;
  auth: Pick<GomindAuthService, 'getStatus'>;
  tasks: Pick<GomindTasksService, 'getSnapshot'>;
  relay: Pick<RelayManager, 'sharedOwner'>;
}

export function validText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length <= max && !!value.trim() && !value.includes('\0')
  );
}

function validSelection(value: object): value is TaskChatSelection {
  if ('workspaceId' in value) {
    return !('taskSubject' in value) && validText(value.workspaceId, 8192);
  }
  return 'taskSubject' in value && validText(value.taskSubject, 8192);
}

export function validView(value: unknown): value is TaskChatView {
  return (
    !!value &&
    typeof value === 'object' &&
    validSelection(value) &&
    'projectId' in value &&
    validText(value.projectId, 256) &&
    'scope' in value &&
    validText(value.scope, 32768) &&
    'viewId' in value &&
    validText(value.viewId, 64)
  );
}

function resolveSelection(
  selection: TaskChatSelection,
  snapshot: ProjectSnapshot,
  { config, tasks }: ProjectTasksSnapshot
) {
  if (!config) return null;
  const { workspaces } = snapshot;
  if (selection.workspaceId !== undefined) {
    const workspace = workspaces.find((item) => item.id === selection.workspaceId);
    if (!workspace?.path) return null;
    const task = tasks.find((row) => matchTaskToWorkspace(row, workspace, config));
    return (
      task && { task, workspace, checkout: workspace, selection: { workspaceId: workspace.id } }
    );
  }
  if (snapshot.gitWorktrees?.error !== null) return null;
  const task = tasks.find((row) => row.subject === selection.taskSubject);
  if (!task || !getOpenTasksWithoutWorkspace([task], workspaces, config).length) return null;
  // The root supplies a working directory only. It isn't the task's workspace.
  const checkout = workspaces.find((item) => item.isMainWorktree);
  if (!checkout?.path) return null;
  return { task, workspace: null, checkout, selection: { taskSubject: task.subject } };
}

export function resolveTaskChatTarget(
  { getProject, auth, tasks, monitor, relay }: Sources,
  projectId: string,
  selection: TaskChatSelection
) {
  const project = getProject(projectId);
  const snapshot = monitor.getAllSnapshots()[projectId];
  if (!project || !snapshot) return null;
  const status = auth.getStatus(projectId, project.gomind?.mcpUrl);
  const sharedOwner = project.sharedRelay ? relay.sharedOwner(projectId) : null;
  const owner = project.sharedRelay ? sharedOwner : status.user?.id;
  if (!owner || !status.connected || !status.user?.id) return null;
  const synced = tasks.getSnapshot(project);
  const { config, collection, fetchedAt } = synced;
  if (!config || !collection || !fetchedAt) return null;
  const selected = resolveSelection(selection, snapshot, synced);
  if (!selected) return null;
  const scope = [
    project,
    selected.workspace,
    selected.task,
    collection,
    status,
    sharedOwner,
  ] as const;
  return {
    ...selected,
    projectId,
    project,
    tasks: synced.tasks,
    config,
    collection,
    owner,
    user: status.user,
    scope: taskChatScope(...scope),
    identity: taskChatScope(...scope, 'history'),
    connected: snapshot.connected,
  };
}

export type TaskChatTarget = NonNullable<ReturnType<typeof resolveTaskChatTarget>>;
