import type { CodeReviewReport } from '../../shared/autopilot';

export function ReviewDetails({
  report,
  onOpen,
}: {
  report: CodeReviewReport;
  onOpen: (id: string, path: string) => void;
}) {
  return (
    <details className="review-details" open={report.files.length > 0 && report.files.length <= 5}>
      <summary>
        {report.files.length} flagged {report.files.length === 1 ? 'file' : 'files'} ·{' '}
        <code>
          {report.base.slice(0, 8)}..{report.head.slice(0, 8)}
        </code>
      </summary>
      {report.files.map((file) => (
        <div key={file.path} className="review-file">
          <div className="autopilot-chain-main">
            <strong className="mono">{file.path}</strong>
            {file.commit && (
              <span className="badge badge-gray mono">Commit {file.commit.slice(0, 8)}</span>
            )}
            {file.finalEdit && <span className="badge badge-gray">Final edit not rescored</span>}
            {file.sessions.map((id, index) => (
              <button
                type="button"
                key={id}
                className="btn btn-sm"
                onClick={() => onOpen(id, file.path)}
                aria-label={`Open editor ${index + 1} for ${file.path}`}
              >
                Editor {index + 1}
              </button>
            ))}
          </div>
          <div className="autopilot-chain-sub">{file.rules.join(' · ')}</div>
        </div>
      ))}
    </details>
  );
}
