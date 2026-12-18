import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { OrcaWorkspaceInfo, ProjectConfig, WorkspaceAttentionKind } from '../shared/types';
import { isRootWorkspace } from './use-workspace-list';
import { forgetWorkspaceChoices } from './workspace-preferences';

type DashboardTab = 'overview' | 'workspaces' | 'autopilot' | 'terminals' | 'containers';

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

export function useProjectNavigation(projects: ProjectConfig[]) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [workspaceTarget, setWorkspaceTarget] = useState<{ id: string } | null>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [search, setSearch] = useState('');
  const [attentionFilter, setAttentionFilter] = useState<'all' | WorkspaceAttentionKind>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [showRoot, setShowRoot] = useState<boolean>(false);

  // Each click requests one jump, even if the same workspace was selected before.
  useLayoutEffect(() => {
    if (!workspaceTarget) return;
    workspaceRef.current?.focus({ preventScroll: true });
    workspaceRef.current?.scrollIntoView({ block: 'start' });
  }, [workspaceTarget]);

  const selectProject = useCallback((id: string | null) => {
    setSelectedId(id);
    setWorkspaceTarget(null);
    setAttentionFilter('all');
    setAssigneeFilter(id ? readSavedAssigneeFilter(id) : 'all');
    setShowRoot(id ? readSavedShowRoot(id) : false);
    setStatusFilter('all');
  }, []);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedId) ?? null,
    [projects, selectedId]
  );
  // Choose the first project on startup or if the current project was removed.
  useLayoutEffect(() => {
    if (!selectedProject && (selectedId || projects.length)) selectProject(projects[0]?.id ?? null);
  }, [projects, selectedId, selectedProject, selectProject]);

  function revealWorkspace(project: ProjectConfig, workspace: OrcaWorkspaceInfo, visible: boolean) {
    setSelectedId(project.id);
    setWorkspaceTarget({ id: workspace.id });
    if (activeTab !== 'overview') setActiveTab('workspaces');
    if (visible) return;

    // Reveal filtered cards without changing the project's saved preferences.
    setSearch('');
    setAttentionFilter('all');
    setAssigneeFilter('all');
    setStatusFilter('all');
    const includeRoot = selectedId === project.id ? showRoot : readSavedShowRoot(project.id);
    setShowRoot(includeRoot || isRootWorkspace(workspace, project));
  }

  function forgetProject(id: string) {
    writeSavedAssigneeFilter(id, 'all');
    writeSavedShowRoot(id, false);
    forgetWorkspaceChoices(id);
  }

  const toggleShowRoot = () => {
    setShowRoot((prev) => {
      const next = !prev;
      if (selectedId) writeSavedShowRoot(selectedId, next);
      return next;
    });
  };

  const updateAssigneeFilter = (next: string | ((prev: string) => string)) => {
    setAssigneeFilter((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      if (selectedId) writeSavedAssigneeFilter(selectedId, value);
      return value;
    });
  };

  return {
    selectedId,
    selectedProject,
    selectProject,
    revealWorkspace,
    cardTargetId: workspaceTarget?.id ?? null,
    setWorkspaceTarget,
    workspaceRefFor: (id: string) => (workspaceTarget?.id === id ? workspaceRef : undefined),
    forgetProject,
    activeTab,
    setActiveTab,
    search,
    setSearch,
    attentionFilter,
    setAttentionFilter,
    showRoot,
    toggleShowRoot,
    assigneeFilter,
    updateAssigneeFilter,
    statusFilter,
    setStatusFilter,
  };
}
