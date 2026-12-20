import { GitPullRequest, RefreshCw, Upload } from 'lucide-react';
import { useId, useState } from 'react';
import { type GitHubPublish, type GitHubStatus, validPublish } from '../../shared/github';
import { useGitHub } from './use-github';

interface Target {
  projectId: string;
  workspaceId: string;
}

function Actions({
  status,
  send,
  busy,
}: {
  status: GitHubStatus;
  send: (req: GitHubPublish) => void;
  busy: boolean;
}) {
  const [form, setForm] = useState(false);
  const [base, setBase] = useState('');
  const [title, setTitle] = useState('');
  const fields = useId();
  const { id, branch, commit, operations } = status;
  if (!branch || !commit || !operations.includes('push')) return null;
  const ref = { id, branch, commit };
  const pull = { ...ref, action: 'pull', base: base.trim(), title: title.trim() } as const;
  return (
    <>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={() => send({ ...ref, action: 'push' })}
      >
        <Upload size={13} /> Push branch
      </button>
      {operations.includes('create_pull_request') && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          aria-expanded={form}
          onClick={() => setForm(!form)}
        >
          <GitPullRequest size={13} /> Pull request
        </button>
      )}
      {form && (
        <div className="github-fields">
          <label htmlFor={`${fields}base`}>Base branch</label>
          <input
            id={`${fields}base`}
            disabled={busy}
            value={base}
            placeholder="Target branch"
            maxLength={240}
            onChange={(e) => setBase(e.target.value)}
          />
          <label htmlFor={`${fields}title`}>Title</label>
          <input
            id={`${fields}title`}
            disabled={busy}
            value={title}
            maxLength={240}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy || !validPublish(pull)}
            onClick={() => send(pull)}
          >
            Open pull request
          </button>
        </div>
      )}
      {status.agents.map(({ session, turn, approved }) => (
        <div key={turn} className="github-approval">
          <p>
            Agent …{session.slice(-8)} ·{' '}
            {approved
              ? 'Push approved for this turn'
              : 'Push new commits once this turn succeeds, even while offline.'}
          </p>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() =>
              send({ ...ref, action: approved ? 'withdraw' : 'approve', session, turn })
            }
          >
            {approved ? 'Withdraw approval' : 'Approve agent push'}
          </button>
        </div>
      ))}
    </>
  );
}

const success = {
  push: 'Branch published.',
  approve: 'Push approved for this turn.',
  withdraw: 'Approval withdrawn.',
  pull: 'Pull request opened.',
};

export function GitHubWorkspace({ projectId, workspaceId }: Target) {
  const { status, error, busy, notice, refresh, act } = useGitHub(projectId, workspaceId);
  function send(request: GitHubPublish) {
    void act(
      request.action,
      () => window.benri.githubPublish(projectId, workspaceId, request),
      success[request.action]
    );
  }
  return (
    <div className="github-workspace">
      <div className="field-heading">
        <h3>GitHub</h3>
        <button
          className="btn btn-icon btn-sm"
          type="button"
          disabled={!!busy}
          aria-label="Refresh GitHub connection"
          onClick={refresh}
        >
          <RefreshCw size={13} />
        </button>
      </div>
      {status?.state === 'connected' ? (
        <>
          <p>
            <strong>{status.repository}</strong> · {status.branch} ·{' '}
            <code>{status.commit?.slice(0, 8)}</code>
          </p>
          <div className="github-actions">
            <button
              className="btn btn-sm"
              type="button"
              disabled={!!busy}
              onClick={() =>
                void act(
                  'fetch',
                  () => window.benri.githubFetch(projectId, status.id),
                  'Fetched origin branches.'
                )
              }
            >
              Fetch
            </button>
            <Actions status={status} send={send} busy={!!busy} />
          </div>
        </>
      ) : (
        status && <p>Manage the GitHub App connection in Project settings → GitHub.</p>
      )}
      {busy && (
        <span role="status">
          {busy === 'refresh' ? 'Checking connection…' : 'Working with GitHub…'}
        </span>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
