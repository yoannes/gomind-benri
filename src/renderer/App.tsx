import { Plus } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { AutopilotSection } from './components/AutopilotSection';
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

function SelectedProject({ dashboard, selectedProject }: ProjectViewProps) {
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
      {snapshot?.host && <HostStrip host={snapshot.host} />}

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
  } = dashboard;
  // Keep the dashboard mounted so returning restores scroll, expanded cards and chat drafts.
  const shell = (
    <div className="app-shell" hidden={!!settings}>
      {/* Sidebar */}
      <ProjectSidebar dashboard={dashboard} />

      {/* Main Content */}
      <main className="main-pane">
        {!selectedProject ? (
          <div className="empty-state">
            <BenriMark />
            <h2>Monitor Your Software Factory</h2>
            <p>
              Connect to remote build servers over SSH or Tailscale to track container health, Git
              worktrees, terminals, and agents from one dashboard.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setSettings({ project: null, section: 'server' })}
            >
              <Plus size={15} />
              Add Your First Project
            </button>
          </div>
        ) : (
          <SelectedProject
            key={selectedProject.id}
            dashboard={dashboard}
            selectedProject={selectedProject}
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
            initial={settings.project}
            initialSection={settings.section}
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
    </>
  );
}
