import { useMemo } from 'react';
import { taskStatusLabel } from '../shared/task-status';
import type {
  ContainerInfo,
  GomindAuthStatus,
  GomindTaskInfo,
  ProjectConfig,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  WorkspaceAttentionKind,
  WorkspaceGroupBy,
  WorkspaceInfo,
} from '../shared/types';
import {
  classifyWorkspaceAttention,
  getOpenTasksWithoutWorkspace,
  matchesGomindUserAssignee,
  matchTaskToWorkspace,
  type WorkspaceAttentionInfo,
} from '../shared/workflow';
import { taskStatusOptions } from './task-status-options';
import { unlinkedTaskData } from './unlinked-task-list';

function normWorkspacePath(p: string | null | undefined): string {
  return (p ?? '').trim().replace(/\/+$/, '');
}

export function isRootWorkspace(workspace: WorkspaceInfo, project: ProjectConfig | null) {
  const root = normWorkspacePath(project?.repositoryPath);
  return (
    Boolean(workspace.isMainWorktree) ||
    (Boolean(root) && normWorkspacePath(workspace.path) === root)
  );
}

export function workspaceTask(workspace: WorkspaceInfo, tasks: ProjectTasksSnapshot | null) {
  const config = tasks?.config;
  if (!config) return null;
  return tasks.tasks.find((task) => matchTaskToWorkspace(task, workspace, config)) ?? null;
}

export interface EnrichedWorkspace {
  workspace: WorkspaceInfo;
  task: GomindTaskInfo | null;
  attention: WorkspaceAttentionInfo;
  isMine: boolean;
  isRoot: boolean;
}
function matchesAssignee(item: EnrichedWorkspace, filter: string, hasUser: boolean) {
  if (filter === 'all') return true;
  if (filter === '__mine__') return !hasUser || item.isMine;
  if (filter === '__unassigned__') return !item.task?.assignee;
  return (item.task?.assignee ?? '').toLowerCase() === filter.toLowerCase();
}

const byImportance = (a: EnrichedWorkspace, b: EnrichedWorkspace) => {
  const rank: Record<WorkspaceAttentionKind, number> = {
    needs_input: 0,
    in_review: 1,
    idle_forgotten: 2,
    stale_stack: 3,
    working: 4,
    quiet: 5,
  };
  return rank[a.attention.kind] - rank[b.attention.kind];
};
function groupByAssignee(filteredWorkspaces: EnrichedWorkspace[]) {
  const buckets = new Map<string, EnrichedWorkspace[]>();
  for (const item of filteredWorkspaces) {
    const key = item.task?.assignee?.trim() || 'Unassigned / Unlinked';
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  return Array.from(buckets.entries())
    .sort(([a], [b]) => {
      if (a === 'Unassigned / Unlinked') return 1;
      if (b === 'Unassigned / Unlinked') return -1;
      return a.localeCompare(b);
    })
    .map(([label, items]) => ({
      key: label,
      label,
      tone: 'blue' as const,
      items: [...items].sort(byImportance),
    }));
}

function groupByStatus(
  filteredWorkspaces: EnrichedWorkspace[],
  availableStatuses: string[],
  tasksSnap: ProjectTasksSnapshot | null
) {
  const reviewStatuses = new Set(
    (tasksSnap?.config?.gomind.statuses.review ?? []).map((s) => s.toLowerCase())
  );
  const buckets = new Map<string, EnrichedWorkspace[]>();
  for (const item of filteredWorkspaces) {
    const key = item.task?.status?.trim() ?? '';
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  const statusOrder = availableStatuses.map((s) => s.toLowerCase());
  return Array.from(buckets.entries())
    .sort(([a], [b]) => {
      if (!a) return 1;
      if (!b) return -1;
      const aReview = Number(!reviewStatuses.has(a.toLowerCase()));
      const bReview = Number(!reviewStatuses.has(b.toLowerCase()));
      if (aReview !== bReview) return aReview - bReview;
      const ia = statusOrder.indexOf(a.toLowerCase());
      const ib = statusOrder.indexOf(b.toLowerCase());
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    })
    .map(([status, items]) => ({
      key: status,
      label: taskStatusLabel(status, tasksSnap?.config) || 'Unlinked',
      tone: 'gray' as const,
      items,
    }));
}

function groupWorkspaces(
  filteredWorkspaces: EnrichedWorkspace[],
  groupBy: WorkspaceGroupBy,
  availableStatuses: string[],
  tasksSnap: ProjectTasksSnapshot | null
) {
  if (groupBy === 'none') {
    return [
      {
        key: 'all',
        label: null as string | null,
        tone: 'gray' as const,
        items: [...filteredWorkspaces].sort(byImportance),
      },
    ];
  }

  if (groupBy === 'attention') {
    const order: Array<{
      kind: WorkspaceAttentionKind;
      label: string;
      tone: 'amber' | 'purple' | 'blue' | 'green' | 'gray';
    }> = [
      { kind: 'needs_input', label: 'Needs input', tone: 'amber' },
      { kind: 'in_review', label: 'In review', tone: 'green' },
      { kind: 'idle_forgotten', label: 'Idle / Forgotten', tone: 'amber' },
      { kind: 'stale_stack', label: 'Stale workspaces', tone: 'purple' },
      { kind: 'working', label: 'Working', tone: 'blue' },
      { kind: 'quiet', label: 'Other workspaces', tone: 'gray' },
    ];
    return order
      .map((g) => ({
        key: g.kind,
        label: g.label,
        tone: g.tone,
        items: filteredWorkspaces.filter((i) => i.attention.kind === g.kind),
      }))
      .filter((g) => g.items.length > 0);
  }

  if (groupBy === 'assignee') return groupByAssignee(filteredWorkspaces);
  return groupByStatus(filteredWorkspaces, availableStatuses, tasksSnap);
}

interface WorkspaceFilters {
  snapshot: ProjectSnapshot | null;
  tasksSnap: ProjectTasksSnapshot | null;
  selectedProject: ProjectConfig | null;
  containersById: Map<string, ContainerInfo>;
  nowMs: number;
  selectedGomindUser: GomindAuthStatus['user'] | null;
  showRoot: boolean;
  statusFilter: string;
  query: string;
  assigneeFilter: string;
  attentionFilter: WorkspaceAttentionKind | 'all';
  groupBy: WorkspaceGroupBy;
}
export function useWorkspaceList({
  snapshot,
  tasksSnap,
  selectedProject,
  containersById,
  nowMs,
  selectedGomindUser,
  showRoot,
  statusFilter,
  query,
  assigneeFilter,
  attentionFilter,
  groupBy,
}: WorkspaceFilters) {
  const allEnrichedWorkspaces = useMemo<EnrichedWorkspace[]>(() => {
    if (!snapshot) return [];
    const cfg = tasksSnap?.config ?? null;
    return snapshot.workspaces.map((ws) => {
      const task = workspaceTask(ws, tasksSnap);
      const linkedContainers = ws.linkedContainerIds
        .map((id) => containersById.get(id))
        .filter((c): c is ContainerInfo => Boolean(c));
      const attention = classifyWorkspaceAttention(ws, task, linkedContainers, cfg, nowMs);
      const isMine = matchesGomindUserAssignee(task?.assignee, selectedGomindUser);
      const isRoot = isRootWorkspace(ws, selectedProject);
      return { workspace: ws, task, attention, isMine, isRoot };
    });
  }, [snapshot, tasksSnap, containersById, nowMs, selectedGomindUser, selectedProject]);

  const rootWorkspacesCount = useMemo(
    () => allEnrichedWorkspaces.filter((w) => w.isRoot).length,
    [allEnrichedWorkspaces]
  );

  const enrichedWorkspaces = useMemo(
    () => (showRoot ? allEnrichedWorkspaces : allEnrichedWorkspaces.filter((w) => !w.isRoot)),
    [allEnrichedWorkspaces, showRoot]
  );

  const unlinkedTasks = useMemo(() => {
    if (snapshot?.gitWorktrees?.error !== null || !tasksSnap?.config || !tasksSnap.fetchedAt) {
      return { tasks: [], allTasks: [] };
    }
    const tasks = getOpenTasksWithoutWorkspace(
      tasksSnap.tasks,
      snapshot.workspaces,
      tasksSnap.config
    );
    return unlinkedTaskData(tasks, tasksSnap);
  }, [snapshot, tasksSnap]);

  const availableStatuses = useMemo(() => {
    if (!tasksSnap?.config) return [];
    return taskStatusOptions(tasksSnap.config, tasksSnap.tasks, 'project').map(
      ({ status }) => status
    );
  }, [tasksSnap]);
  const activeStatusFilter =
    availableStatuses.find((status) => status.toLowerCase() === statusFilter.toLowerCase()) ?? '';

  const matchesStatusAndQuery = useMemo(() => {
    return ({ workspace: ws, task }: EnrichedWorkspace) => {
      if (activeStatusFilter) {
        if (task?.status?.toLowerCase() !== activeStatusFilter.toLowerCase()) return false;
      }
      if (!query) return true;
      const hay = [
        ws.name,
        ws.branch,
        ws.repoName,
        ws.path,
        ws.comment,
        task?.id,
        task?.title,
        task?.assignee,
        task?.status,
        taskStatusLabel(task?.status, tasksSnap?.config),
        task?.priority,
        ...ws.terminals.map(
          (t) => `${t.title} ${t.handle} ${t.agentIdentity ?? ''} ${t.agentState ?? ''}`
        ),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(query);
    };
  }, [activeStatusFilter, query, tasksSnap?.config]);

  const attentionScopedWorkspaces = useMemo(() => {
    return enrichedWorkspaces.filter(
      (item) =>
        matchesAssignee(item, assigneeFilter, Boolean(selectedGomindUser)) &&
        matchesStatusAndQuery(item)
    );
  }, [enrichedWorkspaces, assigneeFilter, selectedGomindUser, matchesStatusAndQuery]);

  const myWorkspacesCount = useMemo(
    () =>
      enrichedWorkspaces.filter(
        (item) =>
          item.isMine &&
          (attentionFilter === 'all' || item.attention.kind === attentionFilter) &&
          matchesStatusAndQuery(item)
      ).length,
    [enrichedWorkspaces, attentionFilter, matchesStatusAndQuery]
  );

  const attentionCounts = useMemo(() => {
    const counts: Record<WorkspaceAttentionKind, number> = {
      needs_input: 0,
      in_review: 0,
      idle_forgotten: 0,
      stale_stack: 0,
      working: 0,
      quiet: 0,
    };
    for (const item of attentionScopedWorkspaces) {
      counts[item.attention.kind] += 1;
    }
    return counts;
  }, [attentionScopedWorkspaces]);

  const availableAssignees = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const a of tasksSnap?.config?.gomind.assignees ?? []) {
      if (!seen.has(a.toLowerCase())) {
        seen.add(a.toLowerCase());
        out.push(a);
      }
    }
    for (const item of enrichedWorkspaces) {
      const a = item.task?.assignee?.trim();
      if (a && !seen.has(a.toLowerCase())) {
        seen.add(a.toLowerCase());
        out.push(a);
      }
    }
    return out;
  }, [tasksSnap, enrichedWorkspaces]);

  const otherAssignees = useMemo(() => {
    if (!selectedGomindUser) return availableAssignees;
    return availableAssignees.filter(
      (person) => !matchesGomindUserAssignee(person, selectedGomindUser)
    );
  }, [availableAssignees, selectedGomindUser]);

  const filteredWorkspaces = useMemo(() => {
    if (attentionFilter === 'all') return attentionScopedWorkspaces;
    return attentionScopedWorkspaces.filter((item) => item.attention.kind === attentionFilter);
  }, [attentionScopedWorkspaces, attentionFilter]);

  const groupedWorkspaces = useMemo(
    () => groupWorkspaces(filteredWorkspaces, groupBy, availableStatuses, tasksSnap),
    [filteredWorkspaces, groupBy, availableStatuses, tasksSnap]
  );
  return {
    filteredWorkspaces,
    unlinkedTasks,
    allEnrichedWorkspaces,
    attentionScopedWorkspaces,
    attentionCounts,
    rootWorkspacesCount,
    availableAssignees,
    availableStatuses,
    activeStatusFilter,
    myWorkspacesCount,
    otherAssignees,
    enrichedWorkspaces,
    groupedWorkspaces,
  };
}
