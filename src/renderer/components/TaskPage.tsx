import { ArrowLeft } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { GomindTaskInfo } from '../../shared/types';
import { canCreateTaskWorkspace, matchesGomindUserAssignee } from '../../shared/workflow';
import type { ProjectViewProps } from '../use-dashboard';
import { CreateTaskWorkspace } from './CreateTaskWorkspace';
import { TaskCard } from './TaskCard';
import { TaskChat } from './TaskChat';
import { TaskPanel } from './TaskPanel';
import './workspace-overview.css';

export function TaskPage({
  dashboard,
  selectedProject,
  task,
  scope,
  readOnly,
}: ProjectViewProps & { task: GomindTaskInfo; scope: string; readOnly: boolean }) {
  const { tasksSnap, taskPage, selectedGomindUser, workspaceCreation, setSkillRun } = dashboard;
  const config = tasksSnap?.config;
  const { allTasks } = dashboard.unlinkedTasks;
  const back = useRef<HTMLButtonElement>(null);
  const returningCard = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (returningCard.current) {
      returningCard.current.focus({ preventScroll: true });
      returningCard.current.scrollIntoView({ block: 'center' });
      return;
    }
    back.current?.focus({ preventScroll: true });
  }, []);

  function chooseSkill(selected: GomindTaskInfo) {
    setSkillRun({ projectId: selectedProject.id, task: selected });
  }

  function renderSubtasks(children: GomindTaskInfo[]) {
    if (!config) return null;
    return (
      <ul className="task-list" aria-label="Subtasks">
        {children.map((child) => (
          <li key={child.subject} className="task-list-child">
            <TaskCard
              task={child}
              allTasks={allTasks}
              heading="h5"
              isMine={matchesGomindUserAssignee(child.assignee, selectedGomindUser)}
              config={config}
              creation={
                taskPage.unlinkedSubjects.has(child.subject) ? workspaceCreation : undefined
              }
              openRef={taskPage.returnTo === child.subject ? returningCard : undefined}
              onOpenTask={taskPage.open}
              onChooseSkill={chooseSkill}
            />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section
      className="overview-page task-page"
      aria-label={`Task ${task.id}`}
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented)
          return;
        if (event.currentTarget.querySelector(':popover-open, dialog[open]')) return;
        taskPage.back();
      }}
    >
      <div className="workspace-overview">
        <div className="overview-content">
          <header className="overview-header">
            <button type="button" className="btn" ref={back} onClick={taskPage.back}>
              <ArrowLeft size={15} /> Back to {taskPage.parentId ?? 'tasks'}
            </button>
            {config &&
              taskPage.unlinkedSubjects.has(task.subject) &&
              canCreateTaskWorkspace(task, config) && (
                <CreateTaskWorkspace
                  task={task}
                  tasks={allTasks}
                  config={config}
                  creation={workspaceCreation}
                  onChooseSkill={chooseSkill}
                />
              )}
          </header>
          <TaskPanel
            task={task}
            readOnly={readOnly}
            relatedTasks={allTasks}
            renderSubtasks={renderSubtasks}
            isMine={matchesGomindUserAssignee(task.assignee, selectedGomindUser)}
            projectId={selectedProject.id}
            tasks={tasksSnap}
            connected={!!dashboard.gomindStatuses[selectedProject.id]?.connected}
            prByUrl={dashboard.prByUrl}
          />
        </div>
      </div>
      {!readOnly && (
        <TaskChat
          scope={scope}
          project={selectedProject}
          task={task}
          connected={dashboard.canLaunchSessions}
          onManageAccounts={() =>
            dashboard.setSettings({ project: selectedProject, section: 'providers' })
          }
        />
      )}
    </section>
  );
}
