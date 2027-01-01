import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AssistantAction, ProjectSettingsDraft } from '../shared/assistant';
import { githubPullUrl, type PullRequestStatus } from '../shared/pull-request';
import type {
  ContainerInfo,
  GomindAuthStatus,
  ProjectConfig,
  ProjectInput,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  WorkspaceGroupBy,
} from '../shared/types';
import type { InspectorTarget } from './components/InspectorDrawer';
import type { SettingsTarget } from './components/ProjectSettings';
import type { SkillTarget } from './components/SkillRun';
import { useFileTabs } from './components/use-file-tabs';
import { useWorkspaceCreation } from './components/use-workspace-creation';
import {
  type PendingRemoveWorkspace,
  useWorkspaceRemoval,
} from './components/use-workspace-removal';
import type { WorkspaceLaunchTarget } from './components/WorkspaceLauncher';
import { useAgentEfforts } from './use-agent-efforts';
import { useAutopilotConfig } from './use-autopilot-config';
import { useProjectNavigation } from './use-project-navigation';
import { useProjectSessions } from './use-project-sessions';
import { useTaskPage } from './use-task-page';
import { useWorkspaceList } from './use-workspace-list';
import { useWorkspaceScripts } from './use-workspace-scripts';
import { forgetWorkspaceChoices, projectTargetChanged } from './workspace-preferences';

function inspectorMatchesWorkspace(
  inspector: InspectorTarget | null,
  target: PendingRemoveWorkspace
): boolean {
  if (!inspector || inspector.projectId !== target.projectId) return false;
  const { workspace } = target;
  return workspace.linkedContainerIds.includes(inspector.container.id);
}

export function useDashboard() {
  const [projects, setProjects] = useState<ProjectConfig[]>([]);
  const { revealWorkspace, forgetProject, setWorkspaceTarget, ...navigation } =
    useProjectNavigation(projects);
  const {
    selectedId,
    selectedProject,
    cardTargetId,
    selectProject,
    activeTab,
    setActiveTab,
    search,
    attentionFilter,
    assigneeFilter,
    statusFilter,
    showRoot,
  } = navigation;
  const [rawSnapshots, setRawSnapshots] = useState<Record<string, ProjectSnapshot>>({});
  const [gomindStatuses, setGomindStatuses] = useState<Record<string, GomindAuthStatus>>({});
  const [tasksSnapshots, setTasksSnapshots] = useState<Record<string, ProjectTasksSnapshot>>({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [pollingIds, setPollingIds] = useState<Set<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [groupBy, setGroupBy] = useState<WorkspaceGroupBy>('attention');
  const [containerScope, setContainerScope] = useState<'project' | 'all'>('project');
  const [containerFilter, setContainerFilter] = useState<
    'all' | 'unhealthy' | 'running' | 'stopped'
  >('all');

  const [settings, setSettings] = useState<{
    project: ProjectConfig | null;
    section: SettingsTarget;
    draft?: ProjectSettingsDraft;
    navigationKey?: number;
  } | null>(null);
  const [appSettingsOpen, setAppSettingsOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [inspector, setInspector] = useState<InspectorTarget | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [skillRun, setSkillRun] = useState<SkillTarget | null>(null);
  const [pendingLaunch, setLaunchTarget] = useState<WorkspaceLaunchTarget | null>(null);
  const [prByUrl, setPrByUrl] = useState<Record<string, PullRequestStatus>>({});

  const refreshGomindStatuses = async () => {
    try {
      const map = await window.benri.getAllGomindStatuses();
      setGomindStatuses(map ?? {});
    } catch {
      // ignore
    }
  };

  const reloadProjects = useCallback(async () => {
    try {
      const projList = await window.benri.listProjects();
      setProjects(projList);
    } catch {
      // ignore
    }
  }, []);

  const autopilot = useAutopilotConfig(selectedProject, reloadProjects);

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
      // A relay event can arrive while the other startup requests are pending.
      setRawSnapshots((current) => ({ ...snapMap, ...current }));
      setGomindStatuses(gmMap ?? {});
    };
    void boot();

    const unsub = window.benri.onSnapshotUpdate((snap) => {
      setRawSnapshots((prev) => ({ ...prev, [snap.projectId]: snap }));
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

  const query = search.trim().toLowerCase();
  const { snapshots, sessionTabs, sessionClose } = useProjectSessions(
    rawSnapshots,
    selectedProject,
    query
  );
  const { snapshot, tasksSnap, selectedGomindStatus, showContainers } = projectView(
    selectedProject,
    snapshots,
    tasksSnapshots,
    gomindStatuses
  );
  const fileTabsFor = useFileTabs();
  const workspaceScripts = useWorkspaceScripts(selectedProject, tasksSnap);
  const canLaunchSessions = Boolean(snapshot?.connected && snapshot.relay?.state === 'connected');
  const launchTarget =
    pendingLaunch &&
    snapshot?.connected &&
    snapshot.projectId === pendingLaunch.projectId &&
    snapshot.workspaces.some(
      (ws) =>
        ws.id === pendingLaunch.workspace.id &&
        ws.path === pendingLaunch.workspace.path &&
        ws.repoId === pendingLaunch.workspace.repoId &&
        ws.branch === pendingLaunch.workspace.branch &&
        ws.kind === pendingLaunch.workspace.kind
    )
      ? pendingLaunch
      : null;
  useEffect(() => {
    if (pendingLaunch && !launchTarget) setLaunchTarget(null);
  }, [pendingLaunch, launchTarget]);

  const showTerminals = sessionTabs.total > 0;
  useEffect(() => {
    if (
      (!showTerminals && activeTab === 'terminals') ||
      (!showContainers && activeTab === 'containers')
    )
      setActiveTab('overview');
  }, [showTerminals, activeTab, showContainers, setActiveTab]);
  const selectedGomindUser = selectedGomindStatus?.user ?? null;
  const providerOwner = selectedProject?.sharedRelay
    ? (snapshot?.relay?.sharedOwner ?? null)
    : (selectedGomindUser?.id ?? null);
  const agentEfforts = useAgentEfforts(
    selectedProject,
    providerOwner,
    snapshot?.relay?.state === 'connected'
  );
  const workspaceCreation = useWorkspaceCreation(selectedProject?.id, agentEfforts.defaults);
  const clearRemovedWorkspaceUi = (target: PendingRemoveWorkspace) => {
    const { workspace } = target;
    setInspector((prev) => (inspectorMatchesWorkspace(prev, target) ? null : prev));
    sessionClose.forgetSessions(
      target.projectId,
      new Set(workspace.terminals.map((t) => t.handle)),
      new Set(workspace.agents.flatMap((a) => (a.sessionId ? [a.sessionId] : [])))
    );
    setLaunchTarget((prev) =>
      prev?.projectId === target.projectId && prev.workspace.id === workspace.id ? null : prev
    );
    setSkillRun((prev) =>
      prev?.projectId === target.projectId && prev.workspace?.id === workspace.id ? null : prev
    );
  };
  const workspaceRemoval = useWorkspaceRemoval(
    selectedProject,
    selectedGomindUser?.id,
    snapshot,
    clearRemovedWorkspaceUi
  );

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

  const handleSaveProject = async (input: ProjectInput, existingId?: string, presetId?: string) => {
    if (existingId) {
      const previous = projects.find((project) => project.id === existingId);
      const updated = await window.benri.updateProject(existingId, input);
      if (previous && projectTargetChanged(previous, updated)) forgetWorkspaceChoices(existingId);
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      selectProject(updated.id);
    } else {
      const created = await window.benri.addProject(input, presetId);
      setProjects((prev) => [...prev, created]);
      selectProject(created.id);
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
    forgetProject(project.id);
    setProjects((prev) => prev.filter((p) => p.id !== project.id));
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

  const workspaceList = useWorkspaceList({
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
  });
  const { filteredWorkspaces } = workspaceList;
  const taskPage = useTaskPage(
    sessionTabs.view ? null : selectedProject,
    workspaceList.unlinkedTasks,
    tasksSnap?.collection,
    selectedGomindStatus,
    snapshot?.relay?.sharedOwner
  );
  useEffect(() => {
    if (!cardTargetId) return;
    if (
      (activeTab !== 'overview' && activeTab !== 'workspaces') ||
      !filteredWorkspaces.some(({ workspace }) => workspace.id === cardTargetId)
    ) {
      setWorkspaceTarget(null);
    }
  }, [activeTab, filteredWorkspaces, cardTargetId, setWorkspaceTarget]);

  const selectWorkspace = (projectId: string, workspaceId: string) => {
    const project = projects.find((item) => item.id === projectId);
    const snap = snapshots[projectId];
    const workspace = snap?.workspaces.find((item) => item.id === workspaceId);
    if (!project || !workspace || (!snap?.connected && !snap?.stale)) return;
    if (selectedId !== projectId) selectProject(projectId);
    setWorkspaceTarget(null);
    sessionTabs.selectWorkspace(project, workspace);
  };

  const showWorkspaceCard = (workspaceId: string) => {
    const workspace = snapshot?.workspaces.find((item) => item.id === workspaceId);
    if (!selectedProject || !workspace) return;
    sessionTabs.showDashboard();
    const visible = filteredWorkspaces.some((item) => item.workspace.id === workspaceId);
    revealWorkspace(selectedProject, workspace, visible);
  };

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
      totalTerminals: sessionTabs.total,
      totalContainers: projectContainers.length,
    };
  }, [snapshot, sessionTabs.total, projectContainers]);

  const openProjectSettingsAction = useCallback(
    (projectId: string | undefined, requested: SettingsTarget) => {
      const byId = projectId ? projects.find((item) => item.id === projectId) : undefined;
      const target = byId ?? selectedProject ?? projects[0] ?? null;
      const section: SettingsTarget = !target && requested === 'relay' ? 'server' : requested;
      setAppSettingsOpen(false);
      setSettings({ project: target, section, navigationKey: Date.now() });
    },
    [projects, selectedProject]
  );

  const handleAssistantAction = useCallback(
    (action: AssistantAction) => {
      if (action.kind === 'open_app_settings') {
        setSettings(null);
        setAppSettingsOpen(true);
        return;
      }
      if (action.kind === 'open_add_project') {
        const onlyRepo = Boolean(action.draft?.repositoryPath && !action.draft?.serverAddress);
        setAppSettingsOpen(false);
        setSettings({
          project: null,
          section: onlyRepo ? 'workspaces' : 'server',
          draft: action.draft,
          navigationKey: Date.now(),
        });
        return;
      }
      if (action.kind === 'open_project_settings') {
        openProjectSettingsAction(action.projectId, action.section);
      }
    },
    [openProjectSettingsAction]
  );

  return {
    ...workspaceList,
    settings,
    projects,
    setSettings,
    appSettingsOpen,
    setAppSettingsOpen,
    assistantOpen,
    setAssistantOpen,
    handleAssistantAction,
    snapshots,
    ...navigation,
    selectProject: (id: string | null) => {
      taskPage.close();
      sessionTabs.showDashboard();
      setWorkspaceTarget(null);
      if (id !== selectedId) selectProject(id);
    },
    selectedWorkspaceId: sessionTabs.view?.workspaceId ?? null,
    selectWorkspace,
    showWorkspaceCard,
    handleToggleAutoRefresh,
    autoRefresh,
    providerOwner,
    agentEfforts,
    workspaceCreation,
    taskPage,
    snapshot,
    tasksSnap,
    tasksSnapshots,
    setSkillRun,
    gomindStatuses,
    pollingIds,
    setHistoryOpen,
    handleDeleteProject,
    showContainers,
    kpis,
    selectedGomindUser,
    groupBy,
    setGroupBy,
    query,
    containersById,
    setInspector,
    canLaunchSessions,
    setLaunchTarget,
    prByUrl,
    sessionTabs,
    showTerminals,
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
    ...sessionClose,
    workspaceRemoval,
    workspaceScripts,
    fileTabsFor,
    launchTarget,
    skillRun,
    autopilot,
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
  const showContainers = Boolean(
    (snapshot?.connected || snapshot?.stale) &&
      (snapshot.containerRuntime.runtime || snapshot.containerRuntime.available)
  );
  const tasksSnap = selectedProject ? (tasksSnapshots[selectedProject.id] ?? null) : null;
  const selectedGomindStatus = selectedProject
    ? (gomindStatuses[selectedProject.id] ?? null)
    : null;
  return { snapshot, tasksSnap, selectedGomindStatus, showContainers };
}

export type Dashboard = ReturnType<typeof useDashboard>;
export interface ProjectViewProps {
  dashboard: Dashboard;
  selectedProject: ProjectConfig;
}
