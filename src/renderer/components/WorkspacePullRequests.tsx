import {
  CircleCheck,
  CircleX,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { useState } from 'react';
import type { PullRequestStatus } from '../../shared/pull-request';
import { formatIdleDuration } from '../../shared/workflow';

const PR_PREVIEW_LIMIT = 5;

const stateMeta: Record<PullRequestStatus['state'], { label: string; badge: string }> = {
  open: { label: 'Open', badge: 'badge-green' },
  draft: { label: 'Draft', badge: 'badge-gray' },
  merged: { label: 'Merged', badge: 'badge-purple' },
  closed: { label: 'Closed', badge: 'badge-red' },
};

function PrStateIcon({ state }: { state: PullRequestStatus['state'] }) {
  switch (state) {
    case 'merged':
      return <GitMerge size={15} />;
    case 'closed':
      return <GitPullRequestClosed size={15} />;
    case 'draft':
      return <GitPullRequestDraft size={15} />;
    case 'open':
      return <GitPullRequest size={15} />;
  }
}

function PrChecks({ pr }: { pr: PullRequestStatus }) {
  if (pr.state !== 'open' && pr.state !== 'draft') return null;
  if (pr.conflicts) {
    return (
      <span className="overview-inline overview-pr-check failing">
        <CircleX size={12} /> Conflicts
      </span>
    );
  }
  if (pr.rollup === 'failing') {
    return (
      <span className="overview-inline overview-pr-check failing">
        <CircleX size={12} /> Checks failed
      </span>
    );
  }
  if (pr.rollup === 'pending') {
    return (
      <span className="overview-inline overview-pr-check pending">
        <Loader2 size={12} className="spin" /> Checks running
      </span>
    );
  }
  if (pr.rollup === 'passing') {
    return (
      <span className="overview-inline overview-pr-check passing">
        <CircleCheck size={12} /> Checks passed
      </span>
    );
  }
  return null;
}

function prTimestamp(pr: PullRequestStatus, nowMs: number): { iso: string; text: string } | null {
  const pair: [string, string | null | undefined] =
    pr.state === 'merged' && pr.mergedAt
      ? ['Merged', pr.mergedAt]
      : pr.state === 'closed' && pr.closedAt
        ? ['Closed', pr.closedAt]
        : pr.updatedAt
          ? ['Updated', pr.updatedAt]
          : ['Opened', pr.createdAt];
  const [label, iso] = pair;
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const minutes = Math.max(0, (nowMs - parsed) / 60_000);
  const relative = minutes < 1 ? 'just now' : `${formatIdleDuration(minutes)} ago`;
  return { iso, text: `${label} ${relative}` };
}

function PullRequestRow({
  pr,
  nowMs,
  onOpen,
}: {
  pr: PullRequestStatus;
  nowMs: number;
  onOpen: (url: string) => void;
}) {
  const meta = stateMeta[pr.state];
  const stamp = prTimestamp(pr, nowMs);
  const title = pr.title || 'Untitled pull request';
  const aria = `${pr.number !== null ? `PR #${pr.number}: ` : ''}${title} (${meta.label})`;
  return (
    <li>
      <button
        type="button"
        className="overview-pr-item"
        onClick={() => onOpen(pr.url)}
        aria-label={aria}
      >
        <span className={`overview-pr-icon ${pr.state}`} aria-hidden="true">
          <PrStateIcon state={pr.state} />
        </span>
        <span className="overview-pr-body">
          <span className="overview-pr-title">
            <span>{title}</span>
            <ExternalLink size={12} className="overview-pr-link" aria-hidden="true" />
          </span>
          <span className="overview-inline overview-pr-meta">
            {pr.number !== null && <code>#{pr.number}</code>}
            <span className={`badge ${meta.badge}`}>{meta.label}</span>
            {pr.baseBranch && <span className="mono">→ {pr.baseBranch}</span>}
            <PrChecks pr={pr} />
            {stamp && (
              <time dateTime={stamp.iso} title={new Date(stamp.iso).toLocaleString()}>
                {stamp.text}
              </time>
            )}
          </span>
        </span>
      </button>
    </li>
  );
}

interface Props {
  pullRequests: PullRequestStatus[];
  loading: boolean;
  error: string | null;
  nowMs: number;
  onRefresh: () => void;
  onOpen: (url: string) => void;
}

export function WorkspacePullRequests({
  pullRequests,
  loading,
  error,
  nowMs,
  onRefresh,
  onOpen,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  if (pullRequests.length === 0) return null;
  const visible = expanded ? pullRequests : pullRequests.slice(0, PR_PREVIEW_LIMIT);
  return (
    <section className="overview-panel" aria-busy={loading}>
      <div className="overview-heading">
        <h3>
          <GitPullRequest size={15} /> Pull requests
        </h3>
        <button
          type="button"
          className="btn btn-sm btn-icon"
          aria-label="Refresh pull requests"
          title="Refresh pull requests"
          onClick={onRefresh}
          disabled={loading}
        >
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
        </button>
      </div>
      {error && (
        <p role="status" className="overview-warning">
          Showing the last loaded pull requests. {error}
        </p>
      )}
      <ul className="overview-prs">
        {visible.map((pr) => (
          <PullRequestRow key={pr.url} pr={pr} nowMs={nowMs} onOpen={onOpen} />
        ))}
      </ul>
      {pullRequests.length > PR_PREVIEW_LIMIT && (
        <button
          type="button"
          className="overview-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? 'Show fewer pull requests'
            : `Show ${pullRequests.length - visible.length} more pull requests`}
        </button>
      )}
    </section>
  );
}
