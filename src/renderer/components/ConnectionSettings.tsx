import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  Network,
  RefreshCw,
  Server,
} from 'lucide-react';
import { DEFAULT_POLL_INTERVAL_SEC } from '../../shared/types';
import { SharedRelaySettings } from './SharedRelaySettings';
import { findMatchingSshHost, matchesTailscalePeer } from './tailscale-matching';
import type { SettingsProps } from './use-project-settings';

function TailscalePeers({ settings }: SettingsProps) {
  const {
    isTailscale,
    tailscaleStopped,
    tailscaleState,
    tailscaleWarnings,
    peersError,
    remotePeers,
    peersLoading,
    scanning,
    selfPeer,
    sshHosts,
    serverAddress,
    handleSelectTailscalePeer,
  } = settings;
  return (
    <>
      {' '}
      {isTailscale && (
        <div className="field">
          {tailscaleStopped && (
            <div className="banner banner-warn" style={{ padding: '8px 10px' }}>
              <div className="banner-body">
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div className="banner-title" style={{ fontSize: 12 }}>
                    Tailscale CLI reports status: {tailscaleState}
                  </div>
                  <div className="banner-detail" style={{ fontSize: 11 }}>
                    {tailscaleWarnings[0] ??
                      'Connect Tailscale and scan again, or type the IP address directly.'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {peersError ? (
            <div className="field-hint" style={{ color: 'var(--amber)' }}>
              {peersError} (you can still type any Tailscale IP/MagicDNS address above)
            </div>
          ) : remotePeers.length === 0 ? (
            <div className="field-hint">
              {peersLoading
                ? 'Discovering Tailscale peers...'
                : tailscaleStopped
                  ? 'No remote peers returned while Tailscale CLI is stopped.'
                  : 'No remote Tailscale peers found on this tailnet.'}
              {selfPeer && (
                <span>
                  {' '}
                  (Local machine: <span className="mono">{selfPeer.hostName}</span>)
                </span>
              )}
            </div>
          ) : (
            <div className="peer-list">
              {remotePeers.map((peer) => {
                const preferredAddr = peer.dnsName || peer.ips[0] || peer.hostName;
                const matched = findMatchingSshHost(peer, sshHosts);
                return (
                  <button
                    key={peer.id}
                    type="button"
                    className="peer-btn"
                    disabled={scanning}
                    aria-pressed={matchesTailscalePeer(peer, serverAddress)}
                    onClick={() => handleSelectTailscalePeer(peer)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className={`dot ${peer.online ? 'dot-green' : 'dot-gray'}`} />
                      <div>
                        <div style={{ fontWeight: 600 }}>{peer.hostName}</div>
                        <div className="cell-sub">
                          {preferredAddr} {peer.ips[0] ? `• ${peer.ips[0]}` : ''}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {matched && (
                        <span className="badge badge-green">
                          ssh {matched.alias}
                          {matched.user ? ` (${matched.user})` : ''}
                        </span>
                      )}
                      <span className="badge badge-gray">{peer.os}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}

function HostPicker({ settings }: SettingsProps) {
  const {
    showPeers,
    isTailscale,
    scanning,
    loadTailscalePeers,
    loadSshHosts,
    sshHostsError,
    sshHosts,
    serverAddress,
    handleSelectSshHost,
  } = settings;
  return (
    <div id="host-picker" hidden={!showPeers}>
      <div className="field-heading">
        <span className="field-hint">
          {isTailscale
            ? 'Select a machine to fill in its address and matching SSH settings.'
            : 'Select a host to use its settings from ~/.ssh/config.'}
        </span>
        <button
          className="btn btn-sm"
          type="button"
          disabled={scanning}
          onClick={isTailscale ? loadTailscalePeers : loadSshHosts}
        >
          <RefreshCw size={12} className={scanning ? 'spin' : ''} />
          {scanning ? 'Scanning…' : 'Scan again'}
        </button>
      </div>
      {!isTailscale && !sshHosts.length && !scanning && (
        <span className="field-hint">
          {sshHostsError
            ? 'Could not read SSH settings. Try scanning again.'
            : 'No SSH hosts found.'}
        </span>
      )}
      {!isTailscale && sshHosts.length > 0 && (
        <div className="field">
          <div className="peer-list">
            {sshHosts.map((host) => (
              <button
                key={host.alias}
                type="button"
                className="peer-btn"
                aria-pressed={host.alias === serverAddress}
                onClick={() => handleSelectSshHost(host)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="dot dot-blue" />
                  <div>
                    <div style={{ fontWeight: 600 }}>{host.alias}</div>
                    <div className="cell-sub">
                      {host.user ? `${host.user}@` : ''}
                      {host.hostName}
                      {host.port && host.port !== 22 ? `:${host.port}` : ''}
                    </div>
                  </div>
                </div>
                <span className="badge badge-gray">SSH alias</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <TailscalePeers settings={settings} />
    </div>
  );
}

function TailscaleAddressWarning({ settings }: SettingsProps) {
  const { nonTailscaleAddress, matchedSshForAddress, showPeers, setShowPeers } = settings;
  if (!nonTailscaleAddress) return null;
  return (
    <div id="tailscale-address-warning" className="address-warning" role="status">
      <AlertTriangle size={14} className="address-warning-icon" aria-hidden="true" />
      <span>
        {matchedSshForAddress
          ? `"${matchedSshForAddress.alias}" is an SSH config alias, not a Tailscale address. Select a Tailscale machine below or enter a *.ts.net or 100.x.x.x address.`
          : 'This does not look like a Tailscale address. Select a Tailscale machine below or enter a *.ts.net or 100.x.x.x address.'}
      </span>
      {!showPeers && (
        <button type="button" className="settings-link" onClick={() => setShowPeers(true)}>
          Show machines
        </button>
      )}
    </div>
  );
}

function HostFields({ settings }: SettingsProps) {
  const {
    isTailscale,
    nonTailscaleAddress,
    handleSelectConnectionType,
    updateConnection,
    showPeers,
    setShowPeers,
    hostCount,
    serverAddress,
    autoFillNote,
    matchedSshForAddress,
  } = settings;
  return (
    <div className="settings-card">
      <fieldset className="segmented" aria-label="Connection transport">
        <button
          type="button"
          aria-pressed={!isTailscale}
          onClick={() => handleSelectConnectionType('ssh')}
        >
          <Server size={16} /> SSH
        </button>
        <button
          type="button"
          aria-pressed={isTailscale}
          onClick={() => handleSelectConnectionType('tailscale')}
        >
          <Network size={16} /> Tailscale
        </button>
      </fieldset>
      <div className="field">
        <div className="field-heading">
          <label htmlFor="project-address">Server address</label>
          <button
            className="settings-link"
            type="button"
            aria-expanded={showPeers}
            aria-controls="host-picker"
            onClick={() => setShowPeers(!showPeers)}
          >
            {isTailscale ? 'Tailscale machines' : 'SSH hosts'}
            {hostCount > 0 && ` (${hostCount})`}
            <ChevronDown size={14} />
          </button>
        </div>
        <input
          id="project-address"
          type="text"
          value={serverAddress}
          aria-describedby={nonTailscaleAddress ? 'tailscale-address-warning' : undefined}
          onChange={(e) => updateConnection({ serverAddress: e.target.value })}
          placeholder={
            isTailscale ? 'server.tailnet.ts.net or 100.x.x.x' : 'SSH alias, hostname or IP address'
          }
          required
          pattern=".*\S.*"
        />
        <TailscaleAddressWarning settings={settings} />
        {autoFillNote ? (
          <span className="field-hint" role="status">
            {autoFillNote}
          </span>
        ) : matchedSshForAddress && !isTailscale ? (
          <span className="field-hint">
            Using {matchedSshForAddress.user && `${matchedSshForAddress.user}@`}
            {matchedSshForAddress.hostName}
            {matchedSshForAddress.port && matchedSshForAddress.port !== 22
              ? `:${matchedSshForAddress.port}`
              : ''}{' '}
            from ~/.ssh/config
          </span>
        ) : null}
      </div>
      <HostPicker settings={settings} />
    </div>
  );
}

export function ConnectionSettings({ settings }: SettingsProps) {
  const {
    section,
    name,
    setName,
    pollIntervalText,
    setPollIntervalText,
    pollError,
    isTailscale,
    matchedSshForAddress,
    sshUser,
    updateConnection,
    sshPort,
    useTailscaleSsh,
    sshIdentityFile,
    setSection,
  } = settings;
  return (
    <section data-section="connection" hidden={section !== 'connection'}>
      <div className="settings-card project-fields">
        <div className="field">
          <label htmlFor="project-name">Project name</label>
          <input
            id="project-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Defaults to the server address"
          />
        </div>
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
      </div>

      <h2>Server connection</h2>
      <HostFields settings={settings} />

      <h2>{isTailscale ? 'SSH over Tailscale' : 'SSH settings'}</h2>
      <div className="settings-card">
        <div className="ssh-fields">
          <div className="field">
            <label htmlFor="project-user">Username</label>
            <input
              id="project-user"
              type="text"
              value={sshUser}
              onChange={(e) => updateConnection({ sshUser: e.target.value })}
              placeholder={matchedSshForAddress?.user || 'Default user'}
            />
          </div>
          <div className="field">
            <label htmlFor="project-port">Port</label>
            <input
              id="project-port"
              type="number"
              value={sshPort}
              onChange={(e) => updateConnection({ sshPort: e.target.value })}
              placeholder={String(matchedSshForAddress?.port ?? 22)}
              min={1}
              max={65535}
              disabled={isTailscale && useTailscaleSsh}
            />
          </div>
          <div className="field">
            <label htmlFor="project-key">Identity key path</label>
            <input
              id="project-key"
              type="text"
              value={sshIdentityFile}
              onChange={(e) => updateConnection({ sshIdentityFile: e.target.value })}
              placeholder={matchedSshForAddress?.identityFile ?? '~/.ssh/id_ed25519'}
              disabled={isTailscale && useTailscaleSsh}
            />
          </div>
        </div>
        {isTailscale ? (
          <label className="settings-toggle">
            <span>
              Use Tailscale SSH
              <span className="field-hint">
                {useTailscaleSsh ? (
                  <>
                    Benri ignores the port and key. The server must have Tailscale SSH enabled (
                    <code>tailscale set --ssh</code> on Linux).
                  </>
                ) : (
                  'Leave off for standard SSH over Tailscale. Turn on only if the server has Tailscale SSH enabled.'
                )}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label="Use Tailscale SSH"
              checked={useTailscaleSsh}
              aria-checked={useTailscaleSsh}
              onChange={(e) => updateConnection({ useTailscaleSsh: e.target.checked })}
            />
          </label>
        ) : (
          <span className="field-hint">Leave fields blank to use your SSH defaults.</span>
        )}
      </div>
      <SharedRelaySettings settings={settings} />
      <button className="settings-next" type="button" onClick={() => setSection('workspaces')}>
        <FolderGit2 size={16} /> Configure Git workspaces <ChevronRight size={15} />
      </button>
    </section>
  );
}
