import { ArrowLeft, GitBranch, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import type { GitHubStatus } from '../../shared/github';
import { useGitHub } from './use-github';
import type { SettingsProps } from './use-project-settings';

const labels = {
  disconnected: 'Not connected',
  connected: 'Connected',
  mismatch: 'Origin changed. Disconnect before connecting the new repository.',
  pending: 'Setup incomplete. Disconnect to clear this attempt.',
  revoking: 'Revocation pending. Retry Disconnect to finish.',
};
const access = ['Fetch only', 'Fetch and push', 'Fetch, push and open pull requests'];

function Administration({
  id,
  status,
  busy,
  act,
}: {
  id: string;
  status: GitHubStatus;
  busy: string;
  act: ReturnType<typeof useGitHub>['act'];
}) {
  const [level, setLevel] = useState(status.operations.length || 3);
  const canConnect = status.state === 'disconnected' || status.state === 'connected';
  if (!status.admin) return <p>The shared server administrator manages this connection.</p>;
  return (
    <>
      {canConnect && (
        <div className="field">
          <label htmlFor="github-level">Allow project members to</label>
          <select
            id="github-level"
            value={level}
            disabled={!!busy}
            onChange={(e) => setLevel(Number(e.target.value))}
          >
            {access.map((name, i) => (
              <option key={name} value={i + 1}>
                {name}
              </option>
            ))}
          </select>
          <span className="field-hint">
            Choose the access the team needs. Reconnecting revokes the previous grant first.
          </span>
        </div>
      )}
      <div className="github-actions">
        {canConnect && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!!busy}
            onClick={() =>
              void act(
                'connect',
                () => window.benri.githubConnect(id, status.repository, level, status.id),
                'GitHub connected.'
              )
            }
          >
            {status.id ? 'Reconnect GitHub' : 'Connect GitHub'}
          </button>
        )}
        {busy === 'connect' && (
          <button className="btn" type="button" onClick={() => void window.benri.githubCancel(id)}>
            Cancel setup
          </button>
        )}
        {status.id && (
          <button
            type="button"
            disabled={!!busy}
            className="btn"
            onClick={() =>
              void act(
                'disconnect',
                () => window.benri.githubDisconnect(id, status.id),
                'GitHub disconnected.'
              )
            }
          >
            Disconnect
          </button>
        )}
      </div>
    </>
  );
}

function Connection({ id }: { id: string }) {
  const { status, error, notice, busy, refresh, act } = useGitHub(id);
  return (
    <>
      <div className="settings-card">
        <div className="field-heading">
          <strong className="github-repo">
            <GitBranch size={16} />
            {status?.repository || 'GitHub App'}
          </strong>
          <button type="button" className="btn btn-sm" disabled={!!busy} onClick={refresh}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        {status && (
          <>
            <div role="status">
              {labels[status.state]}
              {status.state === 'connected' && ` · ${access[status.operations.length - 1]}`}
            </div>
            {status.state === 'connected' && (
              <div className="field-heading">
                <span className="field-hint">
                  Update origin’s remote branches without changing your files.
                </span>
                <button
                  className="btn btn-sm"
                  disabled={!!busy}
                  type="button"
                  onClick={() =>
                    void act(
                      'fetch',
                      () => window.benri.githubFetch(id, status.id),
                      'Fetched origin branches.'
                    )
                  }
                >
                  Fetch
                </button>
              </div>
            )}
            <Administration key={status.id} id={id} status={status} busy={busy} act={act} />
          </>
        )}
        {busy && (
          <span role="status">
            {busy === 'connect'
              ? 'Complete authorization in your browser.'
              : busy === 'fetch'
                ? 'Fetching origin…'
                : busy === 'disconnect'
                  ? 'Disconnecting…'
                  : 'Checking the shared relay…'}
          </span>
        )}
        {error && (
          <div role="alert" className="test-result fail">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="test-result ok">
            {notice}
          </div>
        )}
      </div>
      <h2>Publishing from a shared workspace</h2>
      <div className="settings-card">
        <p>
          Open Activity in a workspace to push a commit, approve one agent turn or open a pull
          request. Git keeps each author’s name and email. The GitHub App publishes for the team.
        </p>
        <p className="field-hint">
          The relay can publish approved changes while your desktop is offline. Only connect trusted
          teammates. A shared shell can read files owned by benri, including the relay credential.
        </p>
      </div>
    </>
  );
}

export function GitHubSettings({ settings }: SettingsProps) {
  const { initial, sharedRelay, changed, section, setSection } = settings;
  if (section !== 'github') return null;
  const ready =
    initial?.sharedRelay &&
    sharedRelay &&
    !changed('project') &&
    !changed('server') &&
    !changed('workspaces');
  return (
    <section data-section="github">
      <p className="settings-intro">
        Connect the shared checkout to the Benri GitHub App. No GoMind account or personal token is
        required.
      </p>
      {ready ? (
        <Connection id={initial.id} key={initial.id} />
      ) : (
        <div className="settings-card">
          <p>
            Save the project with a shared Linux relay and a GitHub origin, then reopen GitHub
            settings.
          </p>
          <button className="btn" type="button" onClick={() => setSection('project')}>
            <ArrowLeft size={14} /> Back to Project
          </button>
        </div>
      )}
    </section>
  );
}
