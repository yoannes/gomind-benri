import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import { useEffect } from 'react';
import type { SkillSelection } from '../../shared/types';
import type { Creation, WorkspaceCreation } from './use-workspace-creation';
import type { WorkspaceRemoval, WorkspaceRemovalNotice } from './use-workspace-removal';

type RetrySkill = (taskId: string, workspaceId: string, skill: SkillSelection) => void;

export function WorkspaceNotices({
  requests,
  dismiss,
  onRetry,
  removal,
}: WorkspaceCreation & {
  onRetry: RetrySkill;
  removal: Pick<WorkspaceRemoval, 'notices' | 'dismissNotice' | 'reviewNotice'>;
}) {
  return (
    <div className="workspace-notices">
      {requests.map((request) => (
        <WorkspaceNotice
          key={request.taskId}
          request={request}
          dismiss={dismiss}
          onRetry={onRetry}
        />
      ))}
      {removal.notices.map((notice) => (
        <RemovalNotice
          key={notice.id}
          notice={notice}
          onDismiss={removal.dismissNotice}
          onReview={removal.reviewNotice}
        />
      ))}
    </div>
  );
}

function removalTitle({ result, runHooks }: WorkspaceRemovalNotice) {
  if (!result) return runHooks ? 'Running archive hooks & removing…' : 'Removing workspace…';
  if (!result.ok) {
    return result.code === 'unconfirmed' ? 'Removal unconfirmed' : 'Workspace removal stopped';
  }
  return result.branchDeleted ? 'Workspace & branch removed' : 'Workspace removed';
}

function RemovalNotice({
  notice,
  onDismiss,
  onReview,
}: {
  notice: WorkspaceRemovalNotice;
  onDismiss: (id: string) => void;
  onReview: (id: string) => void;
}) {
  const { id, label, result, canReview } = notice;
  const message = result?.ok ? result.warning : result?.error;
  const title = removalTitle(notice);

  useEffect(() => {
    if (!result?.ok || message) return;
    const timer = setTimeout(() => onDismiss(id), 4500);
    return () => clearTimeout(timer);
  }, [id, result, message, onDismiss]);

  return (
    <div className="workspace-notice" role={message ? 'alert' : 'status'}>
      {!result ? (
        <Loader2 size={15} className="spin" />
      ) : message ? (
        <AlertCircle size={15} />
      ) : (
        <CheckCircle2 size={15} />
      )}
      <div>
        <strong>
          {label} · {title}
        </strong>
        {message && <div>{message}</div>}
        {canReview && (
          <button type="button" className="workspace-notice-action" onClick={() => onReview(id)}>
            Review options
          </button>
        )}
      </div>
      {result && (
        <button
          type="button"
          aria-label={`Dismiss ${label} notification`}
          onClick={() => onDismiss(id)}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}

function noticeTitle({ result, skill, existing }: Creation) {
  if (!result) {
    if (existing) return 'Starting agent…';
    return skill ? 'Creating workspace & starting agent…' : 'Creating workspace…';
  }
  if (!result.ok) return existing ? 'Launch unconfirmed' : 'Workspace creation stopped';
  const run = result.skill;
  const action = run?.ok
    ? `${skill?.name} started`
    : run?.unconfirmed
      ? 'Launch unconfirmed'
      : 'Agent did not start';
  return [!existing && 'Workspace created', skill && action].filter(Boolean).join(' · ');
}

function WorkspaceNotice({
  request,
  dismiss,
  onRetry,
}: {
  request: Creation;
  dismiss: (item: Creation) => void;
  onRetry: RetrySkill;
}) {
  const { result, taskId, skill } = request;
  const run = result?.ok ? result.skill : undefined;
  const workspaceId = result?.ok ? result.workspaceId : undefined;
  const message = run && !run.ok ? run.error : result?.ok ? result.warning : result?.error;
  const retry = run && !run.ok && !run.unconfirmed && workspaceId && skill;
  const title = noticeTitle(request);

  useEffect(() => {
    if (!result || message) return;
    const timer = setTimeout(() => dismiss(request), 4500);
    return () => clearTimeout(timer);
  }, [request, result, message, dismiss]);
  return (
    <div className="workspace-notice" role={message ? 'alert' : 'status'}>
      {!result ? (
        <Loader2 size={15} className="spin" />
      ) : message ? (
        <AlertCircle size={15} />
      ) : (
        <CheckCircle2 size={15} />
      )}
      <div>
        <strong>
          {taskId} · {title}
        </strong>
        {message && <div>{message}</div>}
        {retry && (
          <button
            type="button"
            className="workspace-notice-action"
            onClick={() => onRetry(taskId, workspaceId, skill)}
          >
            Retry skill
          </button>
        )}
      </div>
      {result && (
        <button
          type="button"
          aria-label={`Dismiss ${taskId} notification`}
          onClick={() => dismiss(request)}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}
