import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  History,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PullRequestStatus } from '../../shared/pull-request';
import type { WorkspaceCommitPage, WorkspaceGitSummary, WorkspaceInfo } from '../../shared/types';
import { formatIdleDuration } from '../../shared/workflow';
import { isWorkspaceFilePath } from '../../shared/workspace-files';
import type { WorkspaceFileTabs } from './use-file-tabs';
import { WorkspacePullRequests } from './WorkspacePullRequests';

type FileChange = WorkspaceGitSummary['files'][number];

const changeNames: Record<FileChange['status'], string> = {
  A: 'Added',
  C: 'Copied',
  D: 'Deleted',
  M: 'Modified',
  R: 'Renamed',
  T: 'Type changed',
  U: 'Conflict',
  '?': 'Untracked',
};

function Change({ file, onOpenFile }: { file: FileChange } & Pick<Props, 'onOpenFile'>) {
  const { path, status: code, stage } = file;
  const preview = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(preview.current), []);
  const split = path.lastIndexOf('/') + 1;
  const label = (
    <>
      <span>{path.slice(0, split)}</span>
      {path.slice(split)}
    </>
  );
  return (
    <li>
      <span className="overview-change mono" data-code={code} aria-hidden="true">
        {code}
      </span>
      {onOpenFile && code !== 'D' && isWorkspaceFilePath(path) ? (
        <button
          type="button"
          className="overview-filename mono"
          title={`Open ${path}`}
          onClick={({ detail }) => {
            // Opening a file removes Overview, so let the second click land first.
            window.clearTimeout(preview.current);
            if (detail === 1) preview.current = window.setTimeout(() => onOpenFile(path), 250);
            else onOpenFile(path, detail > 1);
          }}
          onBlur={() => window.clearTimeout(preview.current)}
        >
          {label}
        </button>
      ) : (
        <span className="overview-filename mono">{label}</span>
      )}
      <span>
        {changeNames[code]}
        {stage === 'partial' && ' · Partially staged'}
        {stage === 'staged' && ' · Staged'}
      </span>
    </li>
  );
}

function WorkingTree({
  git,
  onOpenFile,
}: { git: WorkspaceGitSummary } & Pick<Props, 'onOpenFile'>) {
  const [expanded, setExpanded] = useState(false);
  const { changedFiles, files, upstream, tracking } = git;
  const visible = expanded ? files : files.slice(0, 6);
  return (
    <>
      {upstream && (
        <div className="overview-inline">
          <span className="mono">{upstream}</span>
          {tracking && (
            <span>
              {tracking.ahead} ahead · {tracking.behind} behind
            </span>
          )}
        </div>
      )}
      {changedFiles === 0 ? (
        <p className="overview-inline overview-clean">
          <CheckCircle2 size={14} /> Working tree clean
        </p>
      ) : (
        <>
          <div className="overview-inline">
            <FileDiff size={14} />
            {changedFiles} changed {changedFiles === 1 ? 'file' : 'files'}
          </div>
          <ul className="overview-files">
            {visible.map((file) => (
              <Change key={`${file.status}:${file.path}`} file={file} onOpenFile={onOpenFile} />
            ))}
          </ul>
          {files.length > 6 && (
            <button
              className="overview-expand"
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? 'Show fewer files' : `Show ${files.length - visible.length} more files`}
            </button>
          )}
          {expanded && files.length < changedFiles && (
            <p>Showing the first {files.length} files.</p>
          )}
        </>
      )}
    </>
  );
}

interface CommitProps {
  git: WorkspaceGitSummary;
  nowMs: number;
  loading: boolean;
  onPage: (page: WorkspaceCommitPage) => void;
}

function RecentCommits({ git, nowMs, loading, onPage }: CommitProps) {
  const { commitScope, commits, commitPage, hasMoreCommits } = git;
  return (
    <section className="overview-panel" aria-busy={loading}>
      <div className="overview-heading">
        <h3>
          <History size={15} /> {commitScope === 'recent' ? 'Recent commits' : 'Branch commits'}
        </h3>
        {commitScope === 'since-branch-start' && (
          <span className="overview-inline">Since branch creation</span>
        )}
        {commitScope === 'estimated-start' && (
          <span className="overview-inline">Since estimated branch start</span>
        )}
      </div>
      {commitScope === 'missing-start' ? (
        <p>Git couldn’t determine where this branch started.</p>
      ) : commits.length ? (
        <CommitList commits={commits} nowMs={nowMs} />
      ) : (
        <p>
          {commitScope === 'recent'
            ? 'No commits yet.'
            : 'No new commits since the branch started.'}
        </p>
      )}
      {commitPage && (commitPage.index > 0 || hasMoreCommits) && (
        <nav className="overview-inline overview-commit-pages" aria-label="Branch commit pages">
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Newer commits"
            disabled={loading || commitPage.index === 0}
            onClick={() => onPage({ ...commitPage, index: commitPage.index - 1 })}
          >
            <ChevronLeft size={13} /> Newer
          </button>
          <span aria-live="polite">Page {commitPage.index + 1}</span>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Older commits"
            disabled={loading || !hasMoreCommits}
            onClick={() => onPage({ ...commitPage, index: commitPage.index + 1 })}
          >
            Older <ChevronRight size={13} />
          </button>
        </nav>
      )}
    </section>
  );
}

function CommitList({
  commits,
  nowMs,
}: {
  commits: WorkspaceGitSummary['commits'];
  nowMs: number;
}) {
  return (
    <ol className="overview-commits">
      {commits.map(({ hash, subject, committedAt }) => {
        const minutes = (nowMs - Date.parse(committedAt)) / 60_000;
        return (
          <li key={hash}>
            <GitCommitHorizontal size={16} />
            <div>
              {subject || 'Untitled commit'}
              <div className="overview-inline">
                <code title={hash}>{hash.slice(0, 8)}</code>
                <time dateTime={committedAt} title={new Date(committedAt).toLocaleString()}>
                  {minutes < 1 ? 'Just now' : `${formatIdleDuration(minutes)} ago`}
                </time>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function useWorkspaceGit(
  projectId: string,
  workspaceId: string,
  autoRefresh: boolean,
  connected: boolean
) {
  const [git, setGit] = useState<WorkspaceGitSummary | null>();
  const [loading, setLoading] = useState(connected);
  const request = useRef(0);
  const refresh = useCallback(
    async (page?: WorkspaceCommitPage) => {
      if (!connected) {
        setLoading(false);
        return;
      }
      const id = ++request.current;
      setLoading(true);
      const summary = await window.benri
        .getWorkspaceGit(projectId, workspaceId, page)
        .catch(() => null);
      if (request.current !== id) return;
      setGit((prev) => summary ?? prev ?? null);
      setLoading(false);
    },
    [projectId, workspaceId, connected]
  );

  useEffect(() => {
    if (!connected) {
      setLoading(false);
      return;
    }
    // Skip intermediate selections while moving quickly between workspaces.
    const timer = window.setTimeout(refresh, 100);
    return () => {
      request.current++;
      window.clearTimeout(timer);
      void window.benri.cancelWorkspaceGit(projectId, workspaceId).catch(() => {});
    };
  }, [refresh, projectId, workspaceId, connected]);

  const page = git?.commitPage;
  useEffect(() => {
    if (!autoRefresh || !connected || loading) return;
    const timer = window.setTimeout(() => refresh(page ?? undefined), 60_000);
    return () => window.clearTimeout(timer);
  }, [autoRefresh, connected, loading, refresh, page]);

  return { git, loading, refresh };
}

interface BranchPrState {
  scope: string;
  pullRequests: PullRequestStatus[];
  error: string | null;
}

function useBranchPullRequests(
  repo: string | null | undefined,
  branch: string | null | undefined,
  autoRefresh: boolean
) {
  const scope = repo && branch ? `${repo}\0${branch}` : null;
  const [state, setState] = useState<BranchPrState | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);

  const refresh = useCallback(
    async (force = false) => {
      if (!repo || !branch || !scope) return;
      const id = ++request.current;
      setLoading(true);
      const result = await window.benri
        .getBranchPullRequests(repo, branch, force)
        .catch(() => null);
      if (request.current !== id) return;
      setLoading(false);
      if (!result || result.error) {
        const message = result?.error ?? 'Couldn’t load pull requests.';
        setState((prev) => ({
          scope,
          pullRequests: prev?.scope === scope ? prev.pullRequests : [],
          error: message,
        }));
        return;
      }
      setState({ scope, pullRequests: result.pullRequests, error: null });
    },
    [repo, branch, scope]
  );

  useEffect(() => {
    if (!scope) {
      request.current++;
      setLoading(false);
      return;
    }
    void refresh(false);
    return () => {
      request.current++;
    };
  }, [scope, refresh]);

  useEffect(() => {
    if (!autoRefresh || !scope || loading) return;
    const timer = window.setTimeout(() => void refresh(false), 60_000);
    return () => window.clearTimeout(timer);
  }, [autoRefresh, scope, loading, refresh]);

  const scoped = scope && state?.scope === scope ? state : null;
  return {
    scope,
    pullRequests: scoped?.pullRequests ?? [],
    error: scoped?.error ?? null,
    loading: Boolean(scope && loading),
    refresh,
  };
}

interface Props {
  projectId: string;
  workspace: WorkspaceInfo;
  nowMs: number;
  autoRefresh: boolean;
  connected?: boolean;
  onOpenFile?: WorkspaceFileTabs['open'];
}

export function WorkspaceCode({
  projectId,
  workspace,
  nowMs,
  autoRefresh,
  connected = true,
  onOpenFile,
}: Props) {
  const { git, loading, refresh } = useWorkspaceGit(
    projectId,
    workspace.id,
    autoRefresh,
    connected
  );
  const branchPrs = useBranchPullRequests(git?.githubRepo, git?.branch, autoRefresh);
  const refreshAll = () => {
    void refresh(git?.commitPage ?? undefined);
    void branchPrs.refresh(true);
  };
  return (
    <>
      <section className="overview-panel">
        <div className="overview-heading">
          <h3>
            <GitBranch size={15} /> Working tree
          </h3>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            aria-label="Refresh Git status"
            title="Refresh Git status"
            onClick={refreshAll}
            disabled={loading || !connected}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>
        <div className="overview-branch mono">{workspace.branch || 'Detached HEAD'}</div>
        {git ? (
          <WorkingTree git={git} onOpenFile={onOpenFile} />
        ) : !connected ? (
          <p role="status">Git status will load once connected.</p>
        ) : loading ? (
          <p role="status">Reading Git status…</p>
        ) : (
          <p role="status" className="overview-warning">
            Couldn’t read Git status. Check the checkout and refresh.
          </p>
        )}
      </section>
      {git && branchPrs.scope && (
        <WorkspacePullRequests
          key={branchPrs.scope}
          pullRequests={branchPrs.pullRequests}
          loading={branchPrs.loading}
          error={branchPrs.error}
          nowMs={nowMs}
          onRefresh={() => void branchPrs.refresh(true)}
          onOpen={(url) => void window.benri.openExternalUrl(url)}
        />
      )}
      {git && <RecentCommits git={git} nowMs={nowMs} loading={loading} onPage={refresh} />}
    </>
  );
}
