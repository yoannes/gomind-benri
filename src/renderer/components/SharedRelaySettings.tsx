import { RefreshCw, Trash2, Users } from 'lucide-react';
import { useEffect, useEffectEvent, useState } from 'react';
import type { SharedServer, SharedSetupResult } from '../../shared/shared-relay';
import { SharedTeammates } from './SharedTeammates';
import { TeammateInput } from './TeammateInput';
import { type TeammateDraft, teammateNames } from './teammate-draft';
import type { SettingsProps } from './use-project-settings';

function serverStatus(server: SharedServer | null, operation: Operation | null, edited: boolean) {
  if (operation === 'repair') return 'Checking checkout access…';
  if (operation === 'inspect' || !server) return 'Checking team access over SSH…';
  if (operation === 'configure') return 'Checking access…';
  if (!server.installed) return 'No shared relay installed.';
  if (!server.ready) return 'Shared relay is not running.';
  if (server.admin && !server.permitted)
    return 'Apply access to enable this project on the shared server.';
  if (!server.permitted)
    return 'Ask the Benri server administrator to grant your SSH user access to this project.';
  if (!server.checkoutReady)
    return 'Check that the account running the relay can write to the checkout and Git metadata.';
  if (!server.admin)
    return server.host
      ? `Only the project host (${server.host.login}) can view and edit teammates.`
      : 'Only the server administrator can view and edit teammates.';
  if (edited) return 'Use Apply access to save teammate changes separately.';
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

type Operation = 'inspect' | 'configure' | 'cleanup' | 'repair';

function setupLabel(server: SharedServer, operation: Operation | null) {
  if (operation === 'configure') return 'Working…';
  if (!server.installed) return 'Set up shared relay';
  return server.ready ? 'Apply access' : 'Repair shared server';
}

function sameTeammates(current: string[], saved: string[]) {
  return current.length === saved.length && current.every((name) => saved.includes(name));
}

function ServerAccess({ projectId }: { projectId: string }) {
  const [server, setServer] = useState<SharedServer | null>(null);
  const [error, setError] = useState('');
  const [memberError, setMemberError] = useState('');
  const [operation, setOperation] = useState<Operation | null>(null);
  const pending = operation !== null;
  const [draft, setDraft] = useState<TeammateDraft | null>(null);
  const savedMembers = server?.members.filter((user) => user !== server.login) ?? [];
  const selection = draft ?? { names: savedMembers, text: '' };
  const members = server ? teammateNames(selection, server.login) : [];

  function editTeammates(next: TeammateDraft) {
    setDraft(!next.text && sameTeammates(next.names, savedMembers) ? null : next);
    setMemberError('');
  }

  function receive(result: SharedSetupResult, action: 'inspect' | 'configure') {
    if (result.ok) {
      setServer(result.server);
      if (action === 'configure') setDraft(null);
      return;
    }
    if (action === 'inspect' || result.code === 'recheck' || result.code === 'checkout')
      setServer(null);
    if (action === 'configure' && result.code === 'members') setMemberError(result.error);
    else setError(result.error);
  }

  function unavailable() {
    setServer(null);
    setError('Could not confirm server status. Check your SSH connection and check again.');
  }

  const inspect = useEffectEvent(() => check('inspect'));
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      void inspect();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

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
    setMemberError('');
    try {
      if (action === 'cleanup') {
        await cleanup();
        return;
      }
      if (action === 'repair') {
        receive(await window.benri.repairSharedCheckout(projectId), 'configure');
        return;
      }
      const result =
        action === 'configure'
          ? await window.benri.configureSharedRelay(projectId, members)
          : await window.benri.inspectSharedRelay(projectId);
      receive(result, action);
    } catch {
      unavailable();
    } finally {
      setOperation(null);
    }
  }
  return (
    <div className="shared-access">
      <div className="field">
        <div className="field-heading">
          {server?.admin ? (
            <label htmlFor="shared-members">Teammates</label>
          ) : (
            <span className="field-label">Teammates</span>
          )}
          <button
            className="settings-link"
            type="button"
            disabled={pending}
            onClick={() => void check('inspect')}
          >
            <RefreshCw size={13} className={operation === 'inspect' ? 'spin' : ''} /> Check server
          </button>
        </div>
        {server?.admin && (
          <>
            <TeammateInput
              login={server.login}
              draft={selection}
              errorId={memberError ? 'shared-members-error' : undefined}
              onChange={editTeammates}
              disabled={pending}
            />
            <span className="field-hint" id="shared-members-hint">
              Press Enter or use commas to add usernames. Your login <strong>{server.login}</strong>{' '}
              is always included.
            </span>
            {memberError && (
              <span id="shared-members-error" role="alert" className="test-result fail">
                {memberError}
              </span>
            )}
          </>
        )}
        <div className="field-heading">
          {error ? (
            <span role="alert" className="test-result fail">
              {error}
            </span>
          ) : (
            <span role="status" className="field-hint">
              {serverStatus(server, operation, !sameTeammates(members, savedMembers))}
              {server?.admin && !server.host && ' Changes may require sudo.'}
            </span>
          )}
          {server?.admin && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={pending}
              onClick={() => void check('configure')}
            >
              <Users size={14} />
              {setupLabel(server, operation)}
            </button>
          )}
        </div>
      </div>
      {!server?.host &&
        server?.admin &&
        server.ready &&
        server.permitted &&
        !server.checkoutReady && (
          <button
            type="button"
            className="btn"
            disabled={pending}
            onClick={() => void check('repair')}
          >
            Fix checkout access
          </button>
        )}
      {!server?.host && server?.checkoutReady && (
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
    </div>
  );
}

type Onboarding = SettingsProps['settings']['onboarding'];

function repositoryHint({ discovery, options, joining, selected }: Onboarding) {
  if (!discovery) return 'Choose a server and find projects over SSH.';
  if (!discovery.ok) return discovery.error;
  if (!discovery.canManage && !options.length)
    return 'Ask the administrator to add your SSH login, then refresh.';
  if (joining) return `Hosted by ${discovery.host.login}. Join with your own SSH login.`;
  if (discovery.partial) return 'Some folders could not be searched. You can enter a path.';
  if (selected?.source === 'shared')
    return 'This repository is already shared. Benri will check access before saving.';
  if (!options.length) return 'No repositories found. Enter a full checkout path.';
  return 'Choose an existing checkout to share with your team.';
}

function RepositoryPicker({ settings }: SettingsProps) {
  const { onboarding, formError, sharedPathMissing } = settings;
  const { options, selected, searching, choose, noAccess } = onboarding;
  const shared = options.filter((repo) => repo.source === 'shared');
  const others = options.filter((repo) => repo.source !== 'shared');
  return (
    <select
      id="shared-picker"
      value={selected?.path ?? ''}
      disabled={searching || noAccess}
      aria-invalid={!!formError && sharedPathMissing}
      onChange={(event) => choose(event.target.value)}
    >
      <option value="" disabled>
        {searching
          ? 'Looking for repositories…'
          : noAccess
            ? 'No shared projects available'
            : 'Select a project'}
      </option>
      {shared.length > 0 && (
        <optgroup label="Available shared projects">
          {shared.map((repo) => (
            <option key={repo.path} value={repo.path}>
              {repo.name} · {repo.path}
            </option>
          ))}
        </optgroup>
      )}
      {others.length > 0 && (
        <optgroup label="Set up a new shared project">
          {others.map((repo) => (
            <option key={repo.path} value={repo.path}>
              {repo.name} · Git · {repo.path}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

function RepositoryHeading({ settings }: SettingsProps) {
  const { showPath, discovery, searching, discover } = settings.onboarding;
  const label = discovery?.ok && !discovery.canManage ? 'Available shared projects' : 'Repository';
  return (
    <div className="field-heading">
      <label htmlFor={showPath ? 'shared-repository' : 'shared-picker'}>
        {showPath ? 'Repository path' : label}
      </label>
      <button
        className="settings-link"
        type="button"
        onClick={discover}
        disabled={searching || !settings.serverAddress.trim()}
      >
        <RefreshCw size={13} className={searching ? 'spin' : ''} />
        {searching ? 'Finding projects…' : discovery ? 'Refresh' : 'Find projects'}
      </button>
    </div>
  );
}

function SharedRepository({ settings }: SettingsProps) {
  const { onboarding, repositoryPath, formError, sharedPathMissing, setRepositoryPath } = settings;
  const { showPath, searching, options, showList, setManual } = onboarding;
  return (
    <div className="field">
      <RepositoryHeading settings={settings} />
      {showPath ? (
        <input
          id="shared-repository"
          className="mono"
          type="text"
          placeholder="/srv/git/project"
          value={repositoryPath}
          aria-invalid={!!formError && sharedPathMissing}
          onChange={(event) => {
            setRepositoryPath(event.target.value);
          }}
        />
      ) : (
        <RepositoryPicker settings={settings} />
      )}
      {!searching && (
        <div className="field-heading">
          <span className="field-hint" role="status">
            {repositoryHint(onboarding)}
          </span>
          {onboarding.canEnterPath && (!showPath || options.length > 0) && (
            <button
              type="button"
              className="settings-link"
              onClick={showPath ? showList : () => setManual(true)}
            >
              {showPath ? 'Choose from list' : 'Enter path'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function GitIdentity({ settings }: SettingsProps) {
  const { sharedRelay, setSharedRelay } = settings;
  if (!sharedRelay) return null;
  return (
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
          type="email"
          required
          maxLength={254}
          value={sharedRelay.gitEmail}
          onChange={(e) => setSharedRelay({ ...sharedRelay, gitEmail: e.target.value })}
        />
      </div>
    </div>
  );
}

function Advanced({ settings }: SettingsProps) {
  const { sharedRelay, setSharedRelay } = settings;
  if (!sharedRelay) return null;
  return (
    <details className="shared-advanced">
      <summary>Advanced settings</summary>
      <div className="shared-profile">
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
    </details>
  );
}

function Setup({ settings }: SettingsProps) {
  const { onboarding, saving } = settings;
  const { joining, discovery, searching, selected, failure } = onboarding;
  const sharedPath = selected?.source === 'shared' ? selected.path : undefined;
  return (
    <>
      <SharedRepository settings={settings} />
      {discovery?.ok && !joining && !searching && (
        <SharedTeammates
          key={sharedPath}
          connection={discovery.connection}
          host={discovery.host}
          repository={sharedPath}
          invitations={onboarding.teammates}
          onChange={onboarding.setTeammates}
          invalid={failure?.code === 'members'}
        />
      )}
      {saving && (
        <span role="status" className="field-hint">
          {joining ? 'Checking your access…' : 'Checking the checkout and setting up the relay…'}
        </span>
      )}
      {failure && (
        <span id="shared-error" tabIndex={-1} role="alert" className="test-result fail">
          {failure.error}
        </span>
      )}
    </>
  );
}

export function SharedRelaySettings({ settings }: SettingsProps) {
  const { sharedRelay, needsSetup, onboarding, initial, section } = settings;
  const [visited, setVisited] = useState(section === 'project');
  useEffect(() => {
    if (section === 'project') setVisited(true);
  }, [section]);
  return (
    <>
      <h2>Team access</h2>
      <div className="settings-card shared-settings">
        <label className="settings-toggle">
          <span>
            Share or join a Linux project
            <span className="field-hint">
              Use your own SSH login. Shared terminals and agents run as the project host.
            </span>
          </span>
          <input
            id="shared-relay-toggle"
            type="checkbox"
            role="switch"
            checked={!!sharedRelay}
            aria-checked={!!sharedRelay}
            onChange={(event) => onboarding.toggle(event.target.checked)}
          />
        </label>
        {sharedRelay && (
          <>
            {needsSetup ? (
              <Setup settings={settings} />
            ) : (
              visited &&
              initial?.sharedRelay && <ServerAccess key={initial.id} projectId={initial.id} />
            )}
            <GitIdentity settings={settings} />
            <span className="field-hint">
              {!needsSetup && !sharedRelay.host
                ? 'This project uses the legacy benri service account.'
                : `Trusted teams only. Members can access all files and credentials available to ${onboarding.discovery?.ok ? onboarding.discovery.host.login : (sharedRelay.host?.login ?? 'the host')}, even outside the checkout.`}
            </span>
            <Advanced settings={settings} />
          </>
        )}
      </div>
    </>
  );
}
