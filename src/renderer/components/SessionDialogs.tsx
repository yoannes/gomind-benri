import type { Dashboard } from '../use-dashboard';
import { ConfirmCloseTerminalModal } from './ConfirmCloseTerminalModal';
import { ConfirmRemoveWorkspaceModal } from './ConfirmRemoveWorkspaceModal';
import { InspectorDrawer } from './InspectorDrawer';
import { SessionHistory } from './SessionHistory';
import { SkillRun } from './SkillRun';
import { WorkspaceLauncher } from './WorkspaceLauncher';
export function SessionDialogs({ dashboard }: { dashboard: Dashboard }) {
  const {
    historyOpen,
    selectedProject,
    snapshot,
    setHistoryOpen,
    setInspector,
    sessionTabs,
    inspector,
    pendingCloseTerminal,
    setPendingCloseTerminal,
    handleConfirmCloseTerminal,
    pendingRemoveWorkspace,
    setPendingRemoveWorkspace,
    handleConfirmRemoveWorkspace,
    launchTarget,
    direct,
    setLaunchTarget,
    skillRun,
    tasksSnap,
    workspaceCreation,
    setSkillRun,
  } = dashboard;

  return (
    <>
      {historyOpen && selectedProject && (
        <SessionHistory
          key={selectedProject.id}
          projectId={selectedProject.id}
          projectName={selectedProject.name}
          workspaces={snapshot?.workspaces ?? []}
          onOpenSession={(session, name, workspaceId) => {
            setHistoryOpen(false);
            sessionTabs.openSession(session, name, workspaceId);
          }}
          onSessionDeleted={sessionTabs.removeSession}
          onClose={() => setHistoryOpen(false)}
        />
      )}
      <InspectorDrawer target={inspector} onClose={() => setInspector(null)} />
      {pendingCloseTerminal && selectedProject?.id === pendingCloseTerminal.projectId && (
        <ConfirmCloseTerminalModal
          key={`${selectedProject.id}:${pendingCloseTerminal.terminal.handle}`}
          terminal={pendingCloseTerminal.terminal}
          workspaceName={pendingCloseTerminal.workspaceName}
          onCancel={() => setPendingCloseTerminal(null)}
          onConfirm={handleConfirmCloseTerminal}
        />
      )}
      {pendingRemoveWorkspace && selectedProject?.id === pendingRemoveWorkspace.projectId && (
        <ConfirmRemoveWorkspaceModal
          key={`${pendingRemoveWorkspace.projectId}:${pendingRemoveWorkspace.workspace.id}`}
          target={pendingRemoveWorkspace}
          onCancel={() => setPendingRemoveWorkspace(null)}
          onConfirm={handleConfirmRemoveWorkspace}
        />
      )}
      {launchTarget && selectedProject && (
        <WorkspaceLauncher
          key={`${selectedProject.id}:${launchTarget.workspace.id}:${launchTarget.kind}`}
          target={launchTarget}
          project={selectedProject}
          relayConnected={snapshot?.relay?.state === 'connected'}
          orcaAvailable={!direct && Boolean(snapshot?.orcaRuntime.running)}
          onClose={() => setLaunchTarget(null)}
          onOpened={(session) => {
            setLaunchTarget(null);
            const { id, name } = launchTarget.workspace;
            sessionTabs.openSession(session, name, id);
          }}
        />
      )}
      {skillRun && selectedProject?.id === skillRun.projectId && tasksSnap?.config && (
        <SkillRun
          target={skillRun}
          project={selectedProject}
          config={tasksSnap.config}
          onStart={(skill) => {
            void workspaceCreation.create(
              skillRun.task.id,
              skillRun.repoId,
              skill,
              skillRun.workspace?.id
            );
            setSkillRun(null);
          }}
          onClose={() => setSkillRun(null)}
        />
      )}
    </>
  );
}
