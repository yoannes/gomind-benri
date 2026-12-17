import { useEffect, useMemo, useState } from 'react';
import { githubPullUrl, type PullRequestStatus } from '../shared/pull-request';
import type {
  ContainerInfo,
  GomindAuthStatus,
  OrcaTerminalInfo,
  ProjectConfig,
  ProjectInput,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  WorkspaceAttentionKind,
  WorkspaceGroupBy,
} from '../shared/types';
import type { PendingRemoveWorkspace } from './components/ConfirmRemoveWorkspaceModal';
import type { InspectorTarget } from './components/InspectorDrawer';
import type { SettingsSection } from './components/ProjectSettings';
import type { SkillTarget } from './components/SkillRun';
import { useWorkspaceCreation } from './components/use-workspace-creation';
import { useWorkspaceRemoval } from './components/use-workspace-removal';
import type { WorkspaceLaunchTarget } from './components/WorkspaceLauncher';
import { useWorkspaceList } from './use-workspace-list';

type DashboardTab = 'overview' | 'workspaces' | 'terminals' | 'containers';

const ASSIGNEE_FILTER_STORAGE_KEY = 'benri:assigneeFilter:v1';
const SHOW_ROOT_STORAGE_KEY = 'benri:showRootWorkspace:v1';

function readSavedShowRootMap(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(SHOW_ROOT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => typeof value === 'boolean')
    );
  } catch {
    return {};
  }
}

function readSavedShowRoot(projectId: string): boolean {
  return readSavedShowRootMap()[projectId] === true;
}

function writeSavedShowRoot(projectId: string, show: boolean): void {
  try {
    const next = readSavedShowRootMap();
    if (show) next[projectId] = true;
    else delete next[projectId];
    window.localStorage.setItem(SHOW_ROOT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function readSavedAssigneeFilters(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(ASSIGNEE_FILTER_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value.length > 0)
    );
  } catch {
    return {};
  }
}

function readSavedAssigneeFilter(projectId: string): string {
  return readSavedAssigneeFilters()[projectId] ?? 'all';
}

function writeSavedAssigneeFilter(projectId: string, value: string): void {
  try {
    const next = readSavedAssigneeFilters();
    if (!value || value === 'all') {
      delete next[projectId];
    } else {
      next[projectId] = value;
    }
    window.localStorage.setItem(ASSIGNEE_FILTER_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function inspectorMatchesWorkspace(
  inspector: InspectorTarget | null,
  target: PendingRemoveWorkspace
): boolean {
  if (!inspector || inspector.projectId !== target.projectId) return false;
  const { workspace } = target;
  if (inspector.kind === 'terminal') {
    return workspace.terminals.some((t) => t.handle === inspector.terminal.handle);
  }
  if (inspector.kind === 'agent') {
    return Boolean(
      inspector.agent.sessionId &&
        workspace.agents.some((a) => a.sessionId === inspector.agent.sessionId)
    );
  }
  return workspace.linkedContainerIds.includes(inspector.container.id);
}

export function useDashboard() {
  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, ProjectSnapshot>>({});
  const [gomindStatuses, setGomindStatuses] = useState<Record<string, GomindAuthStatus>>({});
  const [tasksSnapshots, setTasksSnapshots] = useState<Record<string, ProjectTasksSnapshot>>({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [pollingIds, setPollingIds] = useState<Set<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [search, setSearch] = useState('');
  const [attentionFilter, setAttentionFilter] = useState<'all' | WorkspaceAttentionKind>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [showRoot, setShowRoot] = useState<boolean>(false);
  const [groupBy, setGroupBy] = useState<WorkspaceGroupBy>('attention');
  const [containerScope, setContainerScope] = useState<'project' | 'all'>('project');
  const [containerFilter, setContainerFilter] = useState<
    'all' | 'unhealthy' | 'running' | 'stopped'
  >('all');

  const [settings, setSettings] = useState<{
    project: ProjectConfig | null;
    section: SettingsSection;
  } | null>(null);
  const [inspector, setInspector] = useState<InspectorTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [skillRun, setSkillRun] = useState<SkillTarget | null>(null);
  const [launchTarget, setLaunchTarget] = useState<WorkspaceLaunchTarget | null>(null);
  const [pendingCloseTerminal, setPendingCloseTerminal] = useState<{
    terminal: OrcaTerminalInfo;
    workspaceName: string;
  } | null>(null);
  const [prByUrl, setPrByUrl] = useState<Record<string, PullRequestStatus>>({});

  const refreshGomindStatuses = async () => {
    try {
      const map = await window.benri.getAllGomindStatuses();
      setGomindStatuses(map ?? {});
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    let mounted = true;
    const boot = async () => {
      const [projList, snapMap, gmMap, autoRefreshEnabled] = await Promise.all([
        window.benri.listProjects(),
        window.benri.getAllSnapshots(),
        window.benri.getAllGomindStatuses().catch(() => ({})),
        window.benri.getAutoRefresh(),
      ]);
      if (!mounted) return;
      setAutoRefresh(autoRefreshEnabled);
      setProjects(projList);
      setSnapshots(snapMap);
      setGomindStatuses(gmMap ?? {});
      if (projList.length > 0) {
        setSelectedId((prev) => prev ?? projList[0].id);
      }
    };
    void boot();

    const unsub = window.benri.onSnapshotUpdate((snap) => {
      setSnapshots((prev) => ({ ...prev, [snap.projectId]: snap }));
    });

    const unsubPoll = window.benri.onPollState(({ projectId, polling }) => {
      setPollingIds((prev) => {
        const next = new Set(prev);
        if (polling) next.add(projectId);
        else next.delete(projectId);
        return next;
      });
    });

    const unsubTasks = window.benri.onTasksUpdate((taskSnap) => {
      setTasksSnapshots((prev) => ({ ...prev, [taskSnap.projectId]: taskSnap }));
    });

    const unsubGomind = window.benri.onGomindStatusUpdate(({ projectId, status }) => {
      setGomindStatuses((prev) => ({ ...prev, [projectId]: status }));
    });

    const tick = setInterval(() => setNowMs(Date.now()), 30_000);

    return () => {
      mounted = false;
      unsub();
      unsubPoll();
      unsubTasks();
      unsubGomind();
      clearInterval(tick);
    };
  }, []);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedId) ?? null,
    [projects, selectedId]
  );

  const { snapshot, tasksSnap, selectedGomindStatus, direct, showContainers } = projectView(
    selectedProject,
    snapshots,
    tasksSnapshots,
    gomindStatuses
  );
  useEffect(() => {
    if ((direct && activeTab === 'terminals') || (!showContainers && activeTab === 'containers'))
      setActiveTab('overview');
  }, [direct, activeTab, showContainers]);
  const selectedGomindUser = selectedGomindStatus?.user ?? null;
  const workspaceCreation = useWorkspaceCreation(selectedProject?.id);
  const clearRemovedWorkspaceUi = (target: PendingRemoveWorkspace) => {
    const { workspace } = target;
    const handles = new Set(workspace.terminals.map((t) => t.handle));
    setInspector((prev) => (inspectorMatchesWorkspace(prev, target) ? null : prev));
    setPendingCloseTerminal((prev) => (prev && handles.has(prev.terminal.handle) ? null : prev));
    setLaunchTarget((prev) => (prev?.workspace.id === workspace.id ? null : prev));
    setSkillRun((prev) => (prev?.workspace?.id === workspace.id ? null : prev));
  };
  const workspaceRemoval = useWorkspaceRemoval(selectedProject?.id, clearRemovedWorkspaceUi);

  const prUrls = useMemo(() => {
    const urls: string[] = [];
    for (const task of tasksSnap?.tasks ?? []) {
      const url = task.prUrl ? githubPullUrl(task.prUrl) : null;
      if (url && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }, [tasksSnap]);
  const prKey = prUrls.join('\n');

  useEffect(() => {
    if (!prKey) return;
    const urls = prKey.split('\n');
    let cancelled = false;
    const load = () => {
      void window.benri
        .getPullRequestStatuses(urls)
        .then((rows) => {
          if (!cancelled) setPrByUrl(rows);
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 45_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [prKey]);

  useEffect(() => {
    if (!selectedProject) return;
    let cancelled = false;
    setAttentionFilter('all');
    setAssigneeFilter(readSavedAssigneeFilter(selectedProject.id));
    setShowRoot(readSavedShowRoot(selectedProject.id));
    setStatusFilter('all');
    void window.benri
      .getProjectTasks(selectedProject.id)
      .then((snap) => {
        if (cancelled) return;
        setTasksSnapshots((prev) => ({ ...prev, [snap.projectId]: snap }));
        if (snap.config?.attention.defaultGroupBy) {
          setGroupBy(snap.config.attention.defaultGroupBy);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedProject]);

  const toggleShowRoot = () => {
    setShowRoot((prev) => {
      const next = !prev;
      if (selectedProject) writeSavedShowRoot(selectedProject.id, next);
      return next;
    });
  };

  const updateAssigneeFilter = (next: string | ((prev: string) => string)) => {
    setAssigneeFilter((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      if (selectedProject) writeSavedAssigneeFilter(selectedProject.id, value);
      return value;
    });
  };

  const handleSaveProject = async (input: ProjectInput, existingId?: string, presetId?: string) => {
    if (existingId) {
      const updated = await window.benri.updateProject(existingId, input);
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setSelectedId(updated.id);
    } else {
      const created = await window.benri.addProject(input, presetId);
      setProjects((prev) => [...prev, created]);
      setSelectedId(created.id);
    }
  };

  const handleDeleteProject = async (project: ProjectConfig) => {
    if (!window.confirm(`Delete project "${project.name}"?`)) return;
    try {
      await window.benri.deleteProject(project.id);
    } catch {
      window.alert(
        'Could not delete the project. Check projects.json and its permissions, then restart Benri.'
      );
      return;
    }
    writeSavedAssigneeFilter(project.id, 'all');
    writeSavedShowRoot(project.id, false);
    setProjects((prev) => {
      const next = prev.filter((p) => p.id !== project.id);
      if (selectedId === project.id) {
        setSelectedId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const handleToggleAutoRefresh = async () => {
    const { enabled } = await window.benri.setAutoRefresh(!autoRefresh);
    setAutoRefresh(enabled);
  };

  const containersById = useMemo(() => {
    const map = new Map<string, ContainerInfo>();
    for (const c of snapshot?.containers ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [snapshot]);

  const allTerminalsFlat = useMemo(() => {
    if (!snapshot) return [];
    const list: Array<{ terminal: OrcaTerminalInfo; workspaceName: string }> = [];
    for (const ws of snapshot.workspaces) {
      for (const t of ws.terminals) {
        list.push({ terminal: t, workspaceName: ws.name });
      }
    }
    for (const t of snapshot.orphanTerminals) {
      list.push({ terminal: t, workspaceName: '(unassigned)' });
    }
    return list;
  }, [snapshot]);

  const query = search.trim().toLowerCase();

  const workspaceList = useWorkspaceList({
    snapshot,
    tasksSnap,
    selectedProject,
    containersById,
    nowMs,
    selectedGomindUser,
    showRoot,
    direct,
    statusFilter,
    query,
    assigneeFilter,
    attentionFilter,
    groupBy,
  });
  const filteredTerminals = useMemo(() => {
    if (!query) return allTerminalsFlat;
    return allTerminalsFlat.filter(({ terminal, workspaceName }) => {
      const hay =
        `${workspaceName} ${terminal.title} ${terminal.handle} ${terminal.agentIdentity ?? ''} ${terminal.agentState ?? ''} ${terminal.cwd ?? ''}`.toLowerCase();
      return hay.includes(query);
    });
  }, [allTerminalsFlat, query]);

  const isContainerScoped = Array.isArray(snapshot?.projectContainerIds);

  const projectContainers = useMemo(() => {
    if (!snapshot) return [];
    if (!Array.isArray(snapshot.projectContainerIds)) return snapshot.containers;
    const allowed = new Set(snapshot.projectContainerIds);
    return snapshot.containers.filter((c) => allowed.has(c.id));
  }, [snapshot]);

  const scopedContainers = useMemo(() => {
    if (!snapshot) return [];
    if (isContainerScoped && containerScope === 'project') {
      return projectContainers;
    }
    return snapshot.containers;
  }, [snapshot, isContainerScoped, containerScope, projectContainers]);

  const filteredContainers = useMemo(() => {
    let list = scopedContainers;
    if (containerFilter === 'unhealthy') {
      list = list.filter(
        (c) =>
          c.health === 'unhealthy' ||
          c.health === 'dead' ||
          c.health === 'restarting' ||
          c.oomKilled
      );
    } else if (containerFilter === 'running') {
      list = list.filter(
        (c) => c.health === 'healthy' || c.health === 'running' || c.health === 'starting'
      );
    } else if (containerFilter === 'stopped') {
      list = list.filter(
        (c) => c.health === 'exited' || c.health === 'paused' || c.health === 'dead'
      );
    }
    if (query) {
      list = list.filter((c) =>
        `${c.name} ${c.image} ${c.shortId} ${c.ports} ${c.statusText}`.toLowerCase().includes(query)
      );
    }
    return list;
  }, [scopedContainers, containerFilter, query]);

  const kpis = useMemo(() => {
    return {
      totalWorkspaces: snapshot?.workspaces.length ?? 0,
      totalTerminals: allTerminalsFlat.length,
      totalContainers: projectContainers.length,
    };
  }, [snapshot, allTerminalsFlat, projectContainers]);

  const isSelectedPolling = selectedProject ? pollingIds.has(selectedProject.id) : false;

  const handleConfirmCloseTerminal = async () => {
    if (!selectedProject || !pendingCloseTerminal) {
      return { ok: false, error: 'No terminal selected.' };
    }
    const { terminal } = pendingCloseTerminal;
    const res = await window.benri.closeTerminal(selectedProject.id, terminal.handle);
    if (res.ok) {
      setPendingCloseTerminal(null);
      setInspector((prev) =>
        prev?.kind === 'terminal' && prev.terminal.handle === terminal.handle ? null : prev
      );
    }
    return res;
  };

  return {
    ...workspaceList,
    settings,
    projects,
    setSettings,
    snapshots,
    selectedId,
    setSelectedId,
    handleToggleAutoRefresh,
    autoRefresh,
    selectedProject,
    workspaceCreation,
    snapshot,
    tasksSnap,
    setSkillRun,
    selectedGomindStatus,
    isSelectedPolling,
    setHistoryOpen,
    handleDeleteProject,
    direct,
    showContainers,
    activeTab,
    setActiveTab,
    kpis,
    search,
    setSearch,
    selectedGomindUser,
    groupBy,
    setGroupBy,
    attentionFilter,
    setAttentionFilter,
    showRoot,
    toggleShowRoot,
    assigneeFilter,
    updateAssigneeFilter,
    statusFilter,
    setStatusFilter,
    query,
    containersById,
    setInspector,
    setPendingCloseTerminal,
    setPendingRemoveWorkspace: workspaceRemoval.setPending,
    setLaunchTarget,
    prByUrl,
    filteredTerminals,
    filteredContainers,
    isContainerScoped,
    containerScope,
    setContainerScope,
    projectContainers,
    containerFilter,
    setContainerFilter,
    nowMs,
    historyOpen,
    inspector,
    pendingCloseTerminal,
    handleConfirmCloseTerminal,
    pendingRemoveWorkspace: workspaceRemoval.pending,
    handleConfirmRemoveWorkspace: workspaceRemoval.confirm,
    removalNotices: workspaceRemoval.notices,
    dismissRemovalNotice: workspaceRemoval.dismissNotice,
    launchTarget,
    skillRun,
    refreshGomindStatuses,
    handleSaveProject,
  };
}
function projectView(
  selectedProject: ProjectConfig | null,
  snapshots: Record<string, ProjectSnapshot>,
  tasksSnapshots: Record<string, ProjectTasksSnapshot>,
  gomindStatuses: Record<string, GomindAuthStatus>
) {
  const snapshot = selectedProject ? (snapshots[selectedProject.id] ?? null) : null;
  const direct = Boolean(selectedProject?.repositoryPath);
  const showContainers =
    !direct ||
    !snapshot?.connected ||
    Boolean(snapshot.containerRuntime.runtime || snapshot.containerRuntime.available);
  const tasksSnap = selectedProject ? (tasksSnapshots[selectedProject.id] ?? null) : null;
  const selectedGomindStatus = selectedProject
    ? (gomindStatuses[selectedProject.id] ?? null)
    : null;
  return { snapshot, tasksSnap, selectedGomindStatus, direct, showContainers };
}

export type Dashboard = ReturnType<typeof useDashboard>;
export interface ProjectViewProps {
  dashboard: Dashboard;
  selectedProject: ProjectConfig;
}
