import { RefreshCw, Trash2, Users } from 'lucide-react';
import { useState } from 'react';
import type { SharedServer } from '../../shared/shared-relay';
import type { SettingsProps } from './use-project-settings';

function serverStatus(server: SharedServer) {
  if (!server.installed) return 'No shared relay installed.';
  if (!server.ready) return 'Shared relay is not running.';
  if (server.admin && !server.permitted)
    return 'Apply access to enable this project on the shared server.';
  if (!server.permitted)
    return 'Ask the Benri server administrator to grant your SSH user access to this project.';
  if (!server.checkoutReady)
    return 'Project access granted. Check that benri can use the checkout and write its Git metadata.';
  return 'Shared relay running · Project access granted';
}

const personalStatus = {
  active:
    'Your personal relay is active. Finish personal sessions and disconnect single-user projects before cleanup.',
  required:
    'Another saved project still uses your personal relay. Switch it to shared mode before cleanup.',
  unverified:
    'Could not verify the personal relay files or check running sessions. Cleanup is unavailable.',
  idle: 'Your personal relay is idle. Cleanup keeps credentials, session history and workspaces.',
  absent: 'No personal relay installed for your SSH login.',
};

type Operation = 'inspect' | 'configure' | 'cleanup';

function ServerAccess({ projectId }: { projectId: string }) {
  const [server, setServer] = useState<SharedServer | null>(null);
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<Operation | null>(null);
  const pending = operation !== null;
  const [members, setMembers] = useState('');
  async function cleanup() {
    const result = await window.benri.cleanupPersonalRelay(projectId);
    if (!result.ok) {
      setError(result.error);
      setServer(null);
    } else if (result.removed && server) {
      setServer({ ...server, personalRelay: 'absent' });
    }
  }

  async function check(action: Operation) {
    if (pending) return;
    setOperation(action);
    setError('');
    try {
      if (action === 'cleanup') {
        await cleanup();
        return;
      }
      const result =
        action === 'configure'
          ? await window.benri.configureSharedRelay(projectId, [
              ...new Set(members.split(/[,\s]+/).filter(Boolean)),
            ])
          : await window.benri.inspectSharedRelay(projectId);
      if (!result.ok) {
        if (action === 'inspect') setServer(null);
        setError(result.error);
        return;
      }
      setServer(result.server);
      setMembers(result.server.members.join(', '));
    } catch {
      setServer(null);
      setError('Could not confirm server status. Check your SSH connection and check again.');
    } finally {
      setOperation(null);
    }
  }
  return (
    <>
      <div className="field-heading">
        <span role="status" className="field-hint">
          {server ? serverStatus(server) : 'Check the server before setup.'}
        </span>
        <button
          className="btn btn-sm"
          type="button"
          disabled={pending}
          onClick={() => void check('inspect')}
        >
          <RefreshCw size={13} className={operation === 'inspect' ? 'spin' : ''} /> Check server
        </button>
      </div>
      {server && (!server.installed || server.admin) && (
        <>
          <div className="field">
            <label htmlFor="shared-members">Allowed SSH users for this project</label>
            <input
              id="shared-members"
              type="text"
              value={members}
              onChange={(e) => setMembers(e.target.value)}
              disabled={pending}
              placeholder="Comma-separated Linux usernames"
            />
            <span className="field-hint">
              The installer stays an administrator. Use existing Linux users. Changes require
              non-interactive sudo.
            </span>
          </div>
          <div className="field-heading">
            <span className="field-hint">Existing checkout permissions stay unchanged.</span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={pending}
              onClick={() => void check('configure')}
            >
              <Users size={14} />
              {!server.installed
                ? 'Set up shared server'
                : server.ready
                  ? 'Apply access'
                  : 'Repair shared server'}
            </button>
          </div>
        </>
      )}
      {server?.checkoutReady && (
        <div className="field-heading personal-relay">
          <span role="status" className="field-hint">
            {personalStatus[server.personalRelay]}
          </span>
          {server.personalRelay === 'idle' && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={pending}
              onClick={() => void check('cleanup')}
            >
              <Trash2 size={13} />
              {operation === 'cleanup' ? 'Checking personal relay…' : 'Clean up personal relay'}
            </button>
          )}
        </div>
      )}
      {error && (
        <span role="alert" className="test-result fail">
          {error}
        </span>
      )}
    </>
  );
}

export function SharedRelaySettings({ settings }: SettingsProps) {
  const { sharedRelay, setSharedRelay, initial, changed } = settings;
  const saved = initial?.sharedRelay && !changed('connection') && !changed('workspaces');
  return (
    <>
      <h2>Shared relay</h2>
      <div className="settings-card">
        <label className="settings-toggle">
          <span>
            Share this project on Linux
            <span className="field-hint">
              Use your own SSH login. Terminals, agents and tests run as benri.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={!!sharedRelay}
            aria-checked={!!sharedRelay}
            onChange={(e) =>
              setSharedRelay(
                e.target.checked
                  ? (initial?.sharedRelay ?? {
                      gitName: '',
                      gitEmail: '',
                      editor: '',
                      timezone: '',
                    })
                  : undefined
              )
            }
          />
        </label>
        {sharedRelay && (
          <>
            <span className="field-hint">
              Trusted teammates only. Anyone with a Benri shell can access files and saved
              credentials available to benri.
            </span>
            <div className="shared-profile">
              <div className="field">
                <label htmlFor="shared-git-name">Your Git name</label>
                <input
                  id="shared-git-name"
                  type="text"
                  required
                  maxLength={128}
                  value={sharedRelay.gitName}
                  onChange={(e) => setSharedRelay({ ...sharedRelay, gitName: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="shared-git-email">Your commit email</label>
                <input
                  id="shared-git-email"
                  required
                  type="email"
                  maxLength={254}
                  value={sharedRelay.gitEmail}
                  onChange={(e) => setSharedRelay({ ...sharedRelay, gitEmail: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="shared-editor">Editor</label>
                <input
                  id="shared-editor"
                  type="text"
                  maxLength={80}
                  placeholder="Server default"
                  value={sharedRelay.editor}
                  onChange={(e) => setSharedRelay({ ...sharedRelay, editor: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="shared-timezone">Time zone</label>
                <input
                  id="shared-timezone"
                  type="text"
                  maxLength={80}
                  placeholder="Server default"
                  value={sharedRelay.timezone}
                  onChange={(e) => setSharedRelay({ ...sharedRelay, timezone: e.target.value })}
                />
              </div>
            </div>
            {saved ? (
              <ServerAccess key={initial.id} projectId={initial.id} />
            ) : (
              <span className="field-hint">
                Choose the server repository under Workspaces. Save, then reopen Project &amp;
                server to check access or install the shared relay.
              </span>
            )}
          </>
        )}
      </div>
    </>
  );
}
