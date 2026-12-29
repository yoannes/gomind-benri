import {
  CircleAlert,
  CircleCheck,
  CircleX,
  ExternalLink,
  GitPullRequest,
  Loader2,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PullRequestStatus } from '../../shared/pull-request';
import './pull-request.css';

interface Props {
  url: string;
  label?: string;
  status?: PullRequestStatus | null;
  onOpen: (url: string) => void;
}

function toneOf(
  status: PullRequestStatus | null | undefined
): 'failing' | 'pending' | 'passing' | 'conflicts' | 'quiet' {
  if (!status || status.error) return 'quiet';
  if (status.rollup === 'failing') return 'failing';
  if (status.conflicts) return 'conflicts';
  if (status.rollup === 'pending') return 'pending';
  if (status.rollup === 'passing') return 'passing';
  return 'quiet';
}

function Mark({ tone }: { tone: ReturnType<typeof toneOf> }) {
  if (tone === 'failing' || tone === 'conflicts') return <CircleX size={12} />;
  if (tone === 'pending') return <Loader2 size={12} className="spin" />;
  if (tone === 'passing') return <CircleCheck size={12} />;
  return <ExternalLink size={11} />;
}

function GithubMark() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.33C4.07 14.3 3.57 12.8 3.57 12.8a2.1 2.1 0 0 0-.88-1.16c-.72-.49.06-.48.06-.48a1.67 1.67 0 0 1 1.22.82 1.7 1.7 0 0 0 2.32.66 1.7 1.7 0 0 1 .51-1.07c-1.78-.2-3.64-.89-3.64-3.95a3.1 3.1 0 0 1 .82-2.15 2.88 2.88 0 0 1 .08-2.12s.67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.03 2.2-.82 2.2-.82a2.88 2.88 0 0 1 .08 2.12 3.1 3.1 0 0 1 .82 2.15c0 3.07-1.87 3.75-3.65 3.95a1.9 1.9 0 0 1 .54 1.48v2.19c0 .21.15.46.55.38A8 8 0 0 0 8 0"
      />
    </svg>
  );
}

export function PullRequestChip({ url, label, status, onOpen }: Props) {
  const anchor = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popover = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState({ left: 0, top: 0, above: false });
  const tone = toneOf(status);
  const failing = status?.checks.filter((check) => check.state === 'failing') ?? [];
  const pending = status?.checks.filter((check) => check.state === 'pending') ?? [];
  const title = status?.title || 'Pull request';

  const show = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    const rect = anchor.current?.getBoundingClientRect();
    if (rect) {
      const width = 360;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const above = rect.bottom + 240 > window.innerHeight && rect.top > 240;
      setPlace({ left, top: above ? rect.top - 8 : rect.bottom + 8, above });
    }
    setOpen(true);
  };

  const hide = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (popover.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, 140);
  };

  const summary = {
    failing: 'Checks failed',
    conflicts: 'Has conflicts',
    pending: 'Checks running',
    passing: 'Checks passed',
    quiet: 'Pull request',
  }[tone];

  function renderChecks() {
    return (
      <>
        {failing.length > 0 && (
          <ul className="pr-checks">
            {failing.slice(0, 4).map((check) => (
              <li key={check.name}>
                <button type="button" onClick={() => onOpen(check.url || status?.url || url)}>
                  <CircleAlert size={12} />
                  <span>{check.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {pending.length > 0 && failing.length === 0 && (
          <p className="pr-popover-note">
            {pending.length === 1
              ? '1 check is still running.'
              : `${pending.length} checks are still running.`}
          </p>
        )}
      </>
    );
  }

  return (
    <span className="pr-chip-anchor">
      <button
        ref={anchor}
        type="button"
        className={`workspace-details-toggle pr-chip ${tone}`}
        aria-label={`${label ? `${label} · ` : ''}${summary}. ${title}`}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={() => onOpen(url)}
      >
        <GitPullRequest size={12} />
        {label ?? 'PR'}
        {status?.number ? ` #${status.number}` : ''}
        <Mark tone={tone} />
      </button>
      {open &&
        createPortal(
          <dialog
            open
            ref={popover}
            className={`pr-popover${place.above ? ' above' : ''}`}
            aria-label="Pull request"
            style={{ left: place.left, top: place.top }}
            onPointerEnter={show}
            onPointerLeave={hide}
          >
            <div className="pr-popover-kicker">Review</div>
            <button
              type="button"
              className="pr-popover-title"
              onClick={() => onOpen(status?.url || url)}
            >
              <GitPullRequest size={14} />
              <span>{title}</span>
            </button>
            <div className="pr-popover-meta">
              <GithubMark />
              <span>{status?.number ? `PR #${status.number}` : 'Pull request'}</span>
              {tone !== 'quiet' && (
                <span className={`pr-popover-state ${tone}`}>
                  <Mark tone={tone} />
                  {summary}
                </span>
              )}
              {status?.repo && <span className="pr-popover-repo">{status.repo}</span>}
            </div>
            {status?.error && <p className="pr-popover-note">{status.error}</p>}
            {!status && <p className="pr-popover-note">Reading checks…</p>}
            {status?.conflicts && (
              <p className="pr-popover-note warn">Conflicts with the base branch.</p>
            )}
            {renderChecks()}
          </dialog>,
          document.body
        )}
    </span>
  );
}
