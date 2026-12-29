import { ArrowLeft } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { GomindTaskInfo } from '../../shared/types';
import { canCreateTaskWorkspace, matchesGomindUserAssignee } from '../../shared/workflow';
import type { ProjectViewProps } from '../use-dashboard';
import { CreateTaskWorkspace } from './CreateTaskWorkspace';
import { TaskChat } from './TaskChat';
import { TaskPanel } from './TaskPanel';
import './workspace-overview.css';

export function TaskPage({
  dashboard,
  selectedProject,
  task,
  scope,
}: ProjectViewProps & { task: GomindTaskInfo; scope: string }) {
  const { tasksSnap, taskPage, selectedGomindUser, workspaceCreation, setSkillRun } = dashboard;
  const config = tasksSnap?.config;
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);

  return (
    <section
      className="overview-page task-page"
      aria-label={`Task ${task.id}`}
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented)
          return;
        if (event.currentTarget.querySelector(':popover-open, dialog[open]')) return;
        taskPage.close();
      }}
    >
      <div className="workspace-overview">
        <div className="overview-content">
          <header className="overview-header">
            <button type="button" className="btn" ref={back} onClick={taskPage.close}>
              <ArrowLeft size={15} /> Back to tasks
            </button>
            {config && canCreateTaskWorkspace(task, config) && (
              <CreateTaskWorkspace
                task={task}
                config={config}
                creation={workspaceCreation}
                onChooseSkill={(selected) =>
                  setSkillRun({ projectId: selectedProject.id, task: selected })
                }
              />
            )}
          </header>
          <TaskPanel
            task={task}
            isMine={matchesGomindUserAssignee(task.assignee, selectedGomindUser)}
            projectId={selectedProject.id}
            tasks={tasksSnap}
            connected={!!dashboard.gomindStatuses[selectedProject.id]?.connected}
            prByUrl={dashboard.prByUrl}
          />
        </div>
      </div>
      <TaskChat
        scope={scope}
        project={selectedProject}
        task={task}
        connected={dashboard.canLaunchSessions}
        onManageAccounts={() =>
          dashboard.setSettings({ project: selectedProject, section: 'providers' })
        }
      />
    </section>
  );
}
