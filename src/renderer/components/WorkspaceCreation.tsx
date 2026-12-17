import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import { useEffect } from 'react';
import type { SkillSelection } from '../../shared/types';
import type { Creation, WorkspaceCreation } from './use-workspace-creation';
import type { WorkspaceRemovalNotice } from './use-workspace-removal';

type RetrySkill = (taskId: string, workspaceId: string, skill: SkillSelection) => void;

export function WorkspaceNotices({
  requests,
  dismiss,
  onRetry,
  removalNotices = [],
  onDismissRemoval,
}: WorkspaceCreation & {
  onRetry: RetrySkill;
  removalNotices?: WorkspaceRemovalNotice[];
  onDismissRemoval?: (id: string) => void;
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
      {removalNotices.map((notice) => (
        <RemovalNotice key={notice.id} notice={notice} onDismiss={onDismissRemoval} />
      ))}
    </div>
  );
}

function RemovalNotice({
  notice,
  onDismiss,
}: {
  notice: WorkspaceRemovalNotice;
  onDismiss?: (id: string) => void;
}) {
  useEffect(() => {
    if (notice.warning || !onDismiss) return;
    const timer = setTimeout(() => onDismiss(notice.id), 4500);
    return () => clearTimeout(timer);
  }, [notice.id, notice.warning, onDismiss]);

  return (
    <div className="workspace-notice" role={notice.warning ? 'alert' : 'status'}>
      {notice.warning ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
      <div>
        <strong>
          {notice.label} · {notice.title}
        </strong>
        {notice.warning && <div>{notice.warning}</div>}
      </div>
      {onDismiss && (
        <button
          type="button"
          aria-label={`Dismiss ${notice.label} notification`}
          onClick={() => onDismiss(notice.id)}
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
            className="retry-workspace-skill"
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
