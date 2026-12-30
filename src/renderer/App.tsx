import { Plus, Sparkles } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { AssistantViewContext } from '../shared/assistant';
import { AutopilotSection } from './components/AutopilotSection';
import { BenriAssistantButton } from './components/BenriAssistantButton';
import { BenriMark } from './components/BenriBrand';
import { HostStrip } from './components/HostStrip';
import { ProjectChat } from './components/ProjectChat';
import {
  DashboardToolbar,
  ProjectAlerts,
  ProjectContainers,
  ProjectTerminals,
} from './components/ProjectPanels';
import { ProjectSidebar } from './components/ProjectSidebar';
import { SessionCanvas } from './components/SessionCanvas';
import { SessionDialogs } from './components/SessionDialogs';
import { SharedActivityProvider } from './components/SharedActivity';
import { TaskPage } from './components/TaskPage';
import { UsageFooter } from './components/UsageFooter';
import { WorkspaceNotices } from './components/WorkspaceCreation';
import { WorkspaceSection } from './components/WorkspaceSection';
import { type ProjectViewProps, useDashboard } from './use-dashboard';

const ProjectSettings = lazy(() =>
  import('./components/ProjectSettings').then((module) => ({ default: module.ProjectSettings }))
);
const BenriAssistant = lazy(() =>
  import('./components/BenriAssistant').then((module) => ({ default: module.BenriAssistant }))
);

function ProjectDashboard({ dashboard, selectedProject }: ProjectViewProps) {
  const { sessionTabs, taskPage, setSettings } = dashboard;
  const hidden = !!sessionTabs.view || !!taskPage.active;
  return (
    <>
      <div className="main-scroll" hidden={hidden}>
        <ProjectAlerts dashboard={dashboard} selectedProject={selectedProject} />
        <DashboardToolbar dashboard={dashboard} />
        <WorkspaceSection dashboard={dashboard} selectedProject={selectedProject} />
        <AutopilotSection dashboard={dashboard} selectedProject={selectedProject} />
        <ProjectTerminals dashboard={dashboard} selectedProject={selectedProject} />
        <ProjectContainers dashboard={dashboard} selectedProject={selectedProject} />
      </div>
      <ProjectChat
        project={selectedProject}
        snapshot={dashboard.snapshot}
        gomindStatus={dashboard.gomindStatuses[selectedProject.id]}
        tasksConfigured={!!dashboard.tasksSnap?.configured}
        hidden={hidden}
        onManageAccounts={() => setSettings({ project: selectedProject, section: 'providers' })}
        onManageRelay={() => setSettings({ project: selectedProject, section: 'relay' })}
      />
      {taskPage.active && (
        <TaskPage
          key={taskPage.active.scope}
          {...taskPage.active}
          dashboard={dashboard}
          selectedProject={selectedProject}
        />
      )}
    </>
  );
}

function SelectedProject({
  dashboard,
  selectedProject,
  assistantButton,
}: ProjectViewProps & { assistantButton: React.ReactNode }) {
  const { workspaceCreation, workspaceRemoval, snapshot, tasksSnap, setSkillRun } = dashboard;

  return (
    <>
      <WorkspaceNotices
        {...workspaceCreation}
        removal={workspaceRemoval}
        onRetry={(taskId, workspaceId, previous) => {
          const workspace = snapshot?.workspaces.find((item) => item.id === workspaceId);
          const task = tasksSnap?.tasks.find((item) => item.id === taskId);
          if (task && workspace && !workspaceRemoval.isRemoving(workspaceId))
            setSkillRun({ projectId: selectedProject.id, task, workspace, previous });
        }}
      />
      {snapshot?.host ? (
        <HostStrip host={snapshot.host} endSlot={assistantButton} />
      ) : (
        <div className="app-top-strip">{assistantButton}</div>
      )}

      <SharedActivityProvider
        projectId={
          selectedProject.sharedRelay && snapshot?.relay?.state === 'connected'
            ? selectedProject.id
            : null
        }
        revision={selectedProject.updatedAt}
        workspaceId={dashboard.selectedWorkspaceId}
      >
        <SessionCanvas dashboard={dashboard} projectId={selectedProject.id}>
          <ProjectDashboard dashboard={dashboard} selectedProject={selectedProject} />
        </SessionCanvas>
      </SharedActivityProvider>
    </>
  );
}

export function App() {
  const dashboard = useDashboard();
  const {
    settings,
    setSettings,
    selectedProject,
    snapshot,
    selectedGomindUser,
    autoRefresh,
    nowMs,
    refreshGomindStatuses,
    handleSaveProject,
    assistantOpen,
    setAssistantOpen,
    handleAssistantAction,
  } = dashboard;
  const [assistantMounted, setAssistantMounted] = useState(false);
  useEffect(() => {
    if (assistantOpen) setAssistantMounted(true);
  }, [assistantOpen]);
  const toggleAssistant = () => setAssistantOpen((prev) => !prev);
  const stripAssistantButton = (
    <BenriAssistantButton open={assistantOpen} onToggle={toggleAssistant} variant="strip" />
  );
  const topbarAssistantButton = (
    <BenriAssistantButton open={assistantOpen} onToggle={toggleAssistant} variant="topbar" />
  );
  const viewContext: AssistantViewContext = {
    selectedProjectId: selectedProject?.id ?? null,
    settingsOpen: Boolean(settings),
    settingsProjectId: settings?.project?.id ?? null,
    settingsSection: settings?.section ?? null,
  };
  // Keep the dashboard mounted so returning restores scroll, expanded cards and chat drafts.
  const shell = (
    <div className="app-shell" hidden={!!settings}>
      {/* Sidebar */}
      <ProjectSidebar dashboard={dashboard} />

      {/* Main Content */}
      <main className="main-pane">
        {!selectedProject ? (
          <>
            <div className="app-top-strip">{stripAssistantButton}</div>
            <div className="empty-state">
              <BenriMark />
              <h2>Monitor Your Software Factory</h2>
              <p>
                Connect to remote build servers over SSH or Tailscale to track container health, Git
                worktrees, terminals, and agents from one dashboard.
              </p>
              <div className="empty-state-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setSettings({ project: null, section: 'server' })}
                >
                  <Plus size={15} />
                  Add Your First Project
                </button>
                <button type="button" className="btn" onClick={() => setAssistantOpen(true)}>
                  <Sparkles size={15} />
                  Ask Benri Assistant
                </button>
              </div>
            </div>
          </>
        ) : (
          <SelectedProject
            key={selectedProject.id}
            dashboard={dashboard}
            selectedProject={selectedProject}
            assistantButton={stripAssistantButton}
          />
        )}
        {selectedProject && (
          <UsageFooter
            project={selectedProject}
            relayConnected={snapshot?.relay?.state === 'connected'}
            ownerUserId={
              selectedProject.sharedRelay
                ? (snapshot?.relay?.sharedOwner ?? null)
                : (selectedGomindUser?.id ?? null)
            }
            visible={!settings}
            autoRefresh={autoRefresh}
            nowMs={nowMs}
            onManageAccounts={() => setSettings({ project: selectedProject, section: 'providers' })}
          />
        )}
      </main>

      <SessionDialogs dashboard={dashboard} />
    </div>
  );

  return (
    <>
      {shell}
      {settings && (
        <Suspense fallback={<output className="empty-state">Loading project settings…</output>}>
          <ProjectSettings
            key={`${settings.project?.id ?? 'new'}:${settings.draft ? (settings.navigationKey ?? 0) : 0}`}
            initial={settings.project}
            initialSection={settings.section}
            draft={settings.draft}
            navigationKey={settings.navigationKey}
            topRightSlot={topbarAssistantButton}
            relay={
              settings.project ? (dashboard.snapshots[settings.project.id]?.relay ?? null) : null
            }
            onClose={() => {
              setSettings(null);
              void refreshGomindStatuses();
            }}
            onSave={handleSaveProject}
          />
        </Suspense>
      )}
      {assistantMounted && (
        <Suspense fallback={null}>
          <BenriAssistant
            open={assistantOpen}
            viewContext={viewContext}
            onClose={() => setAssistantOpen(false)}
            onAction={handleAssistantAction}
          />
        </Suspense>
      )}
    </>
  );
}
