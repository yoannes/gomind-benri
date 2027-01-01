import { ChevronRight, GitBranch, RefreshCw, Server, Users } from 'lucide-react';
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
  if (!status.admin)
    return <span>Ask the project host to install or manage the Benri GitHub App.</span>;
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
            {status.id ? (
              'Reconnecting revokes the previous grant first.'
            ) : (
              <>
                Select <strong>Connect GitHub</strong>, then <strong>Install App first</strong> to
                add this repository. If the App already has access, choose{' '}
                <strong>Authorize</strong>.
              </>
            )}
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

function GitHubSetup({ settings }: SettingsProps) {
  const { form, initial, serverAddress, setSection, sharedRelay, savedProviderAccount } = settings;
  const needsServer = !serverAddress.trim();
  const personal = initial && !initial.sharedRelay;

  function openSetup() {
    setSection(needsServer ? 'server' : 'project');
    requestAnimationFrame(() => {
      const target = form.current?.querySelector<HTMLInputElement>(
        needsServer ? '#project-address' : '#shared-relay-toggle'
      );
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'center' });
    });
  }

  return (
    <div className="settings-card">
      <div className="field">
        <strong>
          {sharedRelay ? 'Save the shared project first' : 'Set up a shared Linux relay'}
        </strong>
        {needsServer ? (
          <span>Choose a Linux server, then set up Team access under Project.</span>
        ) : sharedRelay ? (
          <span>
            Review the checkout and your Git identity under Team access, then save your changes.
          </span>
        ) : (
          <>
            <span>
              {personal && 'This project uses a personal relay. '}
              Under Team access, turn on <strong>Share or join a Linux project</strong>. Confirm the
              checkout has a GitHub origin, review your Git identity and save the project.
            </span>
            <span className="field-hint">
              Leave Teammates empty to skip invitations. Existing members keep their access.
            </span>
          </>
        )}
        {personal && savedProviderAccount && (
          <span className="field-hint">
            Switching relays clears this project’s AI provider selections. Choose them again after
            saving.
          </span>
        )}
      </div>
      <button type="button" className="btn btn-primary" onClick={openSetup}>
        {needsServer ? <Server size={14} /> : <Users size={14} />}
        {needsServer ? 'Choose server' : 'Open Team access'} <ChevronRight size={14} />
      </button>
      <div className="field">
        <strong>Install the GitHub App</strong>
        <span>
          After saving, reopen GitHub settings as the project host. Select{' '}
          <strong>Connect GitHub → Install App first</strong>, choose the repository on GitHub, then
          return to Benri to authorize it.
        </span>
      </div>
    </div>
  );
}

export function GitHubSettings({ settings }: SettingsProps) {
  const { initial, sharedRelay, changed, section } = settings;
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
        <GitHubSetup settings={settings} />
      )}
    </section>
  );
}
