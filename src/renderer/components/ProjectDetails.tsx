import { ChevronRight, FolderGit2, Server } from 'lucide-react';
import { DEFAULT_POLL_INTERVAL_SEC, type RelayStatus } from '../../shared/types';
import { needsRelayUpdate, relayStateBadge } from '../relay-update';
import { SharedRelaySettings } from './SharedRelaySettings';
import type { SettingsProps } from './use-project-settings';

export function ProjectName({ settings }: SettingsProps) {
  const { name, setName, saving, section } = settings;
  const compact = section !== 'project';
  return (
    <div className="field">
      {!compact && <label htmlFor="project-name">Project name</label>}
      <input
        id="project-name"
        type="text"
        aria-label={compact ? 'Project name' : undefined}
        value={name}
        disabled={saving}
        onChange={(e) => setName(e.target.value)}
        placeholder={compact ? 'Project name' : 'Defaults to the server address'}
      />
    </div>
  );
}

function RelayBadge({ relay }: { relay: RelayStatus }) {
  if (needsRelayUpdate(relay))
    return <span className="badge badge-amber">Relay update available</span>;
  const badge = relayStateBadge(relay.state);
  return <span className={`badge badge-${badge.tone}`}>Relay {badge.label.toLowerCase()}</span>;
}

function ProjectSummary({ settings }: SettingsProps) {
  const { serverAddress, isTailscale, relay, setSection, sharedRelay, repositoryPath } = settings;
  const address = serverAddress.trim();
  const repository = repositoryPath.trim();
  return (
    <>
      <div className="project-summary">
        <Server size={16} aria-hidden="true" />
        <div>
          <div className="project-summary-title">
            Server
            {relay && <RelayBadge relay={relay} />}
          </div>
          <span className="field-hint">
            {address ? `${address} · ${isTailscale ? 'Tailscale' : 'SSH'}` : 'No server selected'}
          </span>
        </div>
        <button className="settings-link" type="button" onClick={() => setSection('server')}>
          {address ? 'Manage server' : 'Choose server'} <ChevronRight size={14} />
        </button>
      </div>
      {!settings.needsSetup && (
        <div className="project-summary">
          <FolderGit2 size={16} aria-hidden="true" />
          <div>
            <div className="project-summary-title">
              {sharedRelay ? 'Shared repository' : 'Repository'}
            </div>
            <span className="field-hint">{repository || 'No repository selected'}</span>
          </div>
          <button className="settings-link" type="button" onClick={() => setSection('workspaces')}>
            {repository ? 'Manage workspaces' : 'Choose repository'} <ChevronRight size={14} />
          </button>
        </div>
      )}
    </>
  );
}

export function ProjectDetails({ settings }: SettingsProps) {
  const { section, initial, pollIntervalText, setPollIntervalText, pollError } = settings;
  return (
    <section data-section="project" hidden={section !== 'project'}>
      <div className="settings-card project-fields">
        {(initial || section === 'project') && <ProjectName settings={settings} />}
        <div className="field">
          <label htmlFor="project-poll">Refresh interval</label>
          <div className="interval-input">
            <input
              id="project-poll"
              type="text"
              inputMode="numeric"
              value={pollIntervalText}
              onChange={(e) => {
                const value = e.currentTarget.value;
                if (/^\d*$/.test(value)) setPollIntervalText(value);
              }}
              ref={(input) => input?.setCustomValidity(pollError)}
              aria-invalid={!!pollError}
              aria-describedby={pollError ? 'project-poll-error' : 'project-poll-unit'}
              placeholder={String(DEFAULT_POLL_INTERVAL_SEC)}
            />
            <span id="project-poll-unit">seconds</span>
          </div>
          {pollError && (
            <span id="project-poll-error" className="field-hint">
              {pollError}
            </span>
          )}
        </div>
        <ProjectSummary settings={settings} />
        <label className="settings-toggle">
          <span>
            Suggested prompts
            <span className="field-hint">
              Press Tab to accept a follow-up in Codex or Claude chats. Each suggestion uses an
              extra model request.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.promptSuggestions}
            checked={settings.promptSuggestions}
            onChange={(event) => settings.setPromptSuggestions(event.target.checked)}
          />
        </label>
      </div>
      <SharedRelaySettings settings={settings} />
    </section>
  );
}
