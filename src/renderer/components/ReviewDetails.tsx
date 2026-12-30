import { Loader2 } from 'lucide-react';
import type { CodeReviewFileReport, CodeReviewReport } from '../../shared/autopilot';

function isIssue(file: CodeReviewFileReport): boolean {
  return file.status === 'failed' || file.status === 'blocked';
}

function statusRank(file: CodeReviewFileReport): number {
  switch (file.status) {
    case 'failed':
      return 0;
    case 'blocked':
      return 1;
    case 'pending':
      return 2;
    case 'fixed':
      return 3;
    case 'no_violation':
      return 4;
    default:
      return 5;
  }
}

function statusBadge(file: CodeReviewFileReport) {
  switch (file.status) {
    case 'failed':
      return <span className="badge badge-red">Failed</span>;
    case 'blocked':
      return <span className="badge badge-amber">Blocked</span>;
    case 'fixed':
      return <span className="badge badge-green">Fixed</span>;
    case 'no_violation':
      return <span className="badge badge-gray">No violation</span>;
    case 'pending':
      return <span className="badge badge-gray">Pending</span>;
    default:
      return null;
  }
}

function ReviewFileRow({
  file,
  workingSessions,
  onOpen,
}: {
  file: CodeReviewFileReport;
  workingSessions?: ReadonlySet<string>;
  onOpen: (id: string, path: string) => void;
}) {
  return (
    <div className={`review-file${isIssue(file) ? ' is-issue' : ''}`}>
      <div className="autopilot-chain-main">
        <strong className="mono review-file-path">{file.path}</strong>
        {statusBadge(file)}
        {file.commit && (
          <span className="badge badge-gray mono">Commit {file.commit.slice(0, 8)}</span>
        )}
        {file.finalEdit && <span className="badge badge-gray">Final edit not rescored</span>}
        {file.sessions.map((id, index) => {
          const working = workingSessions?.has(id) ?? false;
          return (
            <button
              type="button"
              key={id}
              className="btn btn-sm"
              onClick={() => onOpen(id, file.path)}
              aria-label={`Open editor ${index + 1} for ${file.path}${working ? ' (working)' : ''}`}
            >
              {working && <Loader2 size={12} className="spin" />}
              Editor {index + 1}
              {working ? ' · Working…' : ''}
            </button>
          );
        })}
      </div>
      {file.error && (
        <div className={`review-file-error${file.status === 'blocked' ? ' is-blocked' : ''}`}>
          {file.error}
        </div>
      )}
      {file.note && <div className="review-file-note">{file.note}</div>}
      <div className="autopilot-chain-sub">{file.rules.join(' · ')}</div>
    </div>
  );
}

export function ReviewDetails({
  report,
  workingSessions,
  onOpen,
}: {
  report: CodeReviewReport;
  workingSessions?: ReadonlySet<string>;
  onOpen: (id: string, path: string) => void;
}) {
  const ordered = [...report.files].sort((a, b) => statusRank(a) - statusRank(b));
  const issues = ordered.filter(isIssue);
  const fixedCount = report.files.filter(
    (file) => file.status === 'fixed' || (!file.status && file.commit !== null)
  ).length;
  const noViolationCount = report.files.filter((file) => file.status === 'no_violation').length;
  const blockedCount = report.files.filter((file) => file.status === 'blocked').length;
  const failedCount = report.files.filter((file) => file.status === 'failed').length;
  const pinIssues = report.files.length > 5 && issues.length > 0;
  const summaryCounts = [
    fixedCount > 0 ? `${fixedCount} fixed` : null,
    noViolationCount > 0 ? `${noViolationCount} no violation` : null,
    blockedCount > 0 ? `${blockedCount} blocked` : null,
    failedCount > 0 ? `${failedCount} failed` : null,
  ].filter((part): part is string => part !== null);

  return (
    <div className="review-report">
      {pinIssues && (
        <div className="review-issues">
          {issues.map((file) => (
            <ReviewFileRow
              key={file.path}
              file={file}
              workingSessions={workingSessions}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}
      <details
        className="review-details"
        open={report.files.length > 0 && report.files.length <= 5}
      >
        <summary>
          {report.files.length} flagged {report.files.length === 1 ? 'file' : 'files'}
          {summaryCounts.length > 0 ? ` · ${summaryCounts.join(' · ')}` : ''} ·{' '}
          <code>
            {report.base.slice(0, 8)}..{report.head.slice(0, 8)}
          </code>
        </summary>
        <div className="review-files-list">
          {ordered.map((file) => (
            <ReviewFileRow
              key={file.path}
              file={file}
              workingSessions={workingSessions}
              onOpen={onOpen}
            />
          ))}
        </div>
      </details>
    </div>
  );
}
