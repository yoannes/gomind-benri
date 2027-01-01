import { Link2 } from 'lucide-react';
import { taskStatusLabel } from '../../shared/task-status';
import type { GomindTaskInfo, WorkflowConfig } from '../../shared/types';
import './task-dependencies.css';

function DependencyBadge({ id }: { id: string }) {
  return <span className="badge badge-blue mono">{id}</span>;
}

export function TaskDependencyBadges({
  ids,
  label = 'Depends on',
}: {
  ids: readonly string[];
  label?: string;
}) {
  if (!ids.length) return null;
  return (
    <span className="task-dependencies">
      <span className="task-dependency-label">
        <Link2 size={12} aria-hidden="true" />
        {label}
      </span>
      {ids.map((id) => (
        <DependencyBadge key={id} id={id} />
      ))}
    </span>
  );
}

export function TaskDependencyList({
  task,
  tasks,
  config,
  heading: Heading = 'h3',
}: {
  task: GomindTaskInfo;
  tasks: readonly GomindTaskInfo[];
  config: WorkflowConfig | null;
  heading?: 'h3' | 'h4';
}) {
  if (!task.dependsOn.length) return null;
  const label = config?.gomind.fields.dependsOn?.label ?? 'Depends on';
  return (
    <div className="task-dependency-list">
      <Heading className="task-dependency-label">
        <Link2 size={13} aria-hidden="true" /> {label}
      </Heading>
      <ul aria-label={label}>
        {task.dependsOn.map((id) => {
          const dependency = tasks.find((other) => other.id === id);
          return (
            <li key={id}>
              <DependencyBadge id={id} />
              <span className="task-dependency-title">
                {dependency ? dependency.title !== id && dependency.title : 'Details unavailable'}
              </span>
              {dependency?.status && (
                <span
                  className={`badge badge-${dependency.lifecycle === 'done' ? 'green' : 'gray'}`}
                >
                  {taskStatusLabel(dependency.status, config)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
