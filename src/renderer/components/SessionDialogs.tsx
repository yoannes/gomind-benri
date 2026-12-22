import type { Dashboard } from '../use-dashboard';
import { agentChoiceKey, rememberSkillChoice, skillChoiceKey } from '../workspace-preferences';
import { ConfirmCloseSessionModal } from './ConfirmCloseSessionModal';
import { ConfirmRemoveWorkspaceModal } from './ConfirmRemoveWorkspaceModal';
import { InspectorDrawer } from './InspectorDrawer';
import { SessionHistory } from './SessionHistory';
import { type SkillLaunch, SkillRun, type SkillTarget } from './SkillRun';
import { WorkspaceLauncher } from './WorkspaceLauncher';

function skillLaunch(dashboard: Dashboard, target: SkillTarget | null): SkillLaunch | null {
  const { selectedProject, selectedGomindUser, tasksSnap, workspaceCreation } = dashboard;
  const config = tasksSnap?.config;
  if (!target || selectedProject?.id !== target.projectId || !config?.workspaceCreate.skill.enabled)
    return null;
  const { task, repoId, workspace } = target;
  if (workspace && dashboard.workspaceRemoval.isRemoving(workspace.id)) return null;
  const choiceKey = skillChoiceKey(
    selectedProject,
    config.gomind.collection,
    selectedGomindUser?.id
  );
  return {
    target,
    choiceKey,
    project: selectedProject,
    config,
    relayConnected: dashboard.snapshot?.relay?.state === 'connected',
    pending: workspaceCreation.requests.some((item) => !item.result && item.taskId === task.id),
    start(skill) {
      const launch = workspaceCreation.create(task.id, repoId, skill, workspace?.id);
      return rememberSkillChoice(choiceKey, skill, launch);
    },
  };
}

function launcherSkill(dashboard: Dashboard) {
  const target = dashboard.launchTarget;
  if (!target?.workspace.id || target.workspace.kind === 'folder') return null;
  const current = dashboard.allEnrichedWorkspaces.find(
    ({ workspace }) => workspace.id === target.workspace.id
  );
  if (!current?.task || (target.task && current.task.subject !== target.task.subject)) return null;
  return skillLaunch(dashboard, {
    projectId: target.projectId,
    workspace: current.workspace,
    task: current.task,
  });
}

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
    pendingCloseAgent,
    setPendingCloseAgent,
    handleConfirmCloseAgent,
    closeTabOnly,
    workspaceRemoval,
    launchTarget,
    setLaunchTarget,
  } = dashboard;
  const pendingRemoveWorkspace = workspaceRemoval.pending;
  const skill = skillLaunch(dashboard, dashboard.skillRun);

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
        <ConfirmCloseSessionModal
          key={`${selectedProject.id}:${pendingCloseTerminal.terminal.handle}`}
          target={{ kind: 'terminal', terminal: pendingCloseTerminal.terminal }}
          workspaceName={pendingCloseTerminal.workspaceName}
          onCancel={() => setPendingCloseTerminal(null)}
          onConfirm={handleConfirmCloseTerminal}
          onCloseTab={pendingCloseTerminal.row ? () => closeTabOnly('terminal') : undefined}
        />
      )}
      {pendingCloseAgent && selectedProject?.id === pendingCloseAgent.projectId && (
        <ConfirmCloseSessionModal
          key={JSON.stringify([selectedProject.id, pendingCloseAgent.agent.sessionId])}
          target={{ kind: 'agent', agent: pendingCloseAgent.agent }}
          workspaceName={pendingCloseAgent.workspaceName}
          initialError={pendingCloseAgent.error}
          onCancel={() => setPendingCloseAgent(null)}
          onConfirm={handleConfirmCloseAgent}
          onCloseTab={() => closeTabOnly('agent')}
        />
      )}
      {pendingRemoveWorkspace && (
        <ConfirmRemoveWorkspaceModal
          key={JSON.stringify([
            pendingRemoveWorkspace.choiceKey,
            pendingRemoveWorkspace.workspace.id,
          ])}
          choiceKey={pendingRemoveWorkspace.choiceKey}
          target={pendingRemoveWorkspace}
          review={pendingRemoveWorkspace.review}
          onCancel={() => workspaceRemoval.setPending(null)}
          onConfirm={(choice, allowFailedHook) =>
            void workspaceRemoval.confirm(choice, allowFailedHook)
          }
        />
      )}
      {launchTarget && selectedProject && (
        <WorkspaceLauncher
          key={JSON.stringify([
            sessionTabs.scope,
            dashboard.selectedGomindUser?.id,
            launchTarget.workspace.id,
            launchTarget.kind,
          ])}
          target={launchTarget}
          skill={launcherSkill(dashboard)}
          autopilotConfig={dashboard.autopilot.configSnap}
          workspaces={snapshot?.workspaces ?? []}
          tasksSnap={dashboard.tasksSnap}
          project={selectedProject}
          agentChoiceKey={agentChoiceKey(selectedProject, dashboard.selectedGomindUser?.id)}
          relayConnected={snapshot?.relay?.state === 'connected'}
          onClose={() => setLaunchTarget(null)}
          onOpened={(session) => {
            setLaunchTarget(null);
            const { id, name } = launchTarget.workspace;
            sessionTabs.openSession(session, name, id);
          }}
          onOpenedAutopilot={(run) => {
            setLaunchTarget(null);
            const { id, name } = launchTarget.workspace;
            sessionTabs.openAutopilot(run, name, id);
          }}
          onManageAutopilot={() => {
            setLaunchTarget(null);
            sessionTabs.showDashboard();
            dashboard.setActiveTab('autopilot');
          }}
        />
      )}
      {skill && (
        <SkillRun
          key={JSON.stringify([
            skill.choiceKey,
            skill.target.task.id,
            skill.target.workspace?.id,
            skill.target.repoId,
          ])}
          launch={skill}
          onClose={() => dashboard.setSkillRun(null)}
        />
      )}
    </>
  );
}
