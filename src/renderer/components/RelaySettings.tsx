import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  ProjectConfig,
  RelayStatus,
  SharedRelayUpdateEvent,
  SharedRelayUpdateResult,
} from '../../shared/types';
import { formatTime } from '../format-time';
import type { SettingsProps } from './use-project-settings';

function stateBadge(state: RelayStatus['state']) {
  if (state === 'connected') return { label: 'Connected', tone: 'green' };
  if (state === 'error') return { label: 'Error', tone: 'red' };
  if (state === 'disconnected') return { label: 'Disconnected', tone: 'gray' };
  if (state === 'installing') return { label: 'Installing…', tone: 'blue' };
  if (state === 'updating') return { label: 'Updating…', tone: 'blue' };
  return { label: 'Connecting…', tone: 'blue' };
}

function relayModeDetails(project: ProjectConfig) {
  if (!project.sharedRelay) {
    return {
      mode: 'Personal relay',
      path: '~/.local/share/benri/benri-relay',
      hostLabel: null,
    };
  }
  const host = project.sharedRelay.host;
  return {
    mode: host ? 'Shared Linux relay' : 'Legacy shared system relay',
    path: host ? '~/.local/share/benri-host/relay' : '/usr/local/bin/benri-relay',
    hostLabel: host ? `${host.login} (uid ${host.uid})` : null,
  };
}

function sandboxStatus(relay: RelayStatus) {
  if (relay.state !== 'connected') {
    return { ok: null, label: 'Pending connection' };
  }
  if (relay.agentSandbox === 'bubblewrap') {
    return { ok: true, label: 'Supported' };
  }
  if (relay.agentSandbox === 'darwin') {
    return { ok: true, label: 'macOS runtime' };
  }
  return { ok: false, label: 'Update required' };
}

function flagRow(label: string, connected: boolean, supported?: boolean) {
  if (!connected) return { label, ok: null, value: 'Pending connection' };
  return { label, ok: Boolean(supported), value: supported ? 'Supported' : 'Update required' };
}

function capabilityRows(project: ProjectConfig, relay: RelayStatus) {
  const connected = relay.state === 'connected';
  const sandbox = sandboxStatus(relay);
  const rows: Array<{ label: string; ok: boolean | null; value: string }> = [
    { label: 'Agent sandbox', ok: sandbox.ok, value: sandbox.label },
    flagRow('Benri CLI & managed jobs', connected, relay.jobs),
    flagRow('Claude MCP browser sign-in', connected, relay.mcpLogin),
    flagRow('Claude MCP terminal fallback', connected, relay.mcpLoginTerminal),
  ];
  if (project.sharedRelay) {
    rows.push(flagRow('GitHub App publishing', connected, relay.githubApp));
  }
  return rows;
}

function needsRelayUpdate(relay: RelayStatus) {
  if (relay.state !== 'connected') return false;
  if (typeof relay.updateAvailable === 'boolean') return relay.updateAvailable;
  const versionMismatch =
    Boolean(relay.bundledVersion) &&
    Boolean(relay.version) &&
    relay.version !== relay.bundledVersion;
  const hashMismatch =
    Boolean(relay.bundledSha256Short) && relay.sha256Short !== relay.bundledSha256Short;
  const missingSandbox = relay.os === 'Linux' && relay.agentSandbox !== 'bubblewrap';
  return versionMismatch || hashMismatch || missingSandbox || !relay.mcpLogin || !relay.jobs;
}

function updateDetail(relay: RelayStatus) {
  if (relay.bundledVersion && relay.version && relay.version !== relay.bundledVersion) {
    return ` (running v${relay.version}, bundled v${relay.bundledVersion})`;
  }
  if (
    relay.bundledSha256Short &&
    relay.sha256Short &&
    relay.sha256Short !== relay.bundledSha256Short
  ) {
    return ` (running ${relay.sha256Short}, bundled ${relay.bundledSha256Short})`;
  }
  return '';
}

function RelayUpdateAlert({
  project,
  relay,
  onOpenSharedUpdate,
}: {
  project: ProjectConfig;
  relay: RelayStatus;
  onOpenSharedUpdate: () => void;
}) {
  const [updating, setUpdating] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const isShared = Boolean(project.sharedRelay);
  const canUpdate = !isShared || Boolean(project.sharedRelay?.host);
  const detail = updateDetail(relay);

  async function handlePersonalUpdate() {
    if (updating) return;
    setUpdating(true);
    setFeedback(null);
    try {
      const res = await window.benri.updateMcpRelay(project.id);
      setFeedback(
        res.ok
          ? res.state === 'ready'
            ? 'Relay is already up to date.'
            : 'Relay is reconnecting with the updated binary.'
          : res.error
      );
    } catch {
      setFeedback('Could not restart the relay. Check the connection and try again.');
    } finally {
      setUpdating(false);
    }
  }

  return (
    <>
      <div className="test-result fail relay-update-alert" role="status">
        <div className="relay-update-alert-body">
          <AlertTriangle size={15} className="relay-update-alert-icon" />
          <div>
            <strong>Relay update available.</strong> A newer relay binary is bundled with Benri
            {detail}.{!canUpdate && ' Ask the project host to update the shared relay.'}
          </div>
        </div>
        {canUpdate && (
          <button
            type="button"
            className="btn btn-sm btn-primary relay-update-alert-action"
            disabled={!isShared && updating}
            onClick={() => (isShared ? onOpenSharedUpdate() : void handlePersonalUpdate())}
          >
            {!isShared && updating ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <RefreshCw size={12} />
            )}
            {!isShared && updating ? 'Updating…' : 'Update relay'}
          </button>
        )}
      </div>
      {feedback && (
        <span className="field-hint" role="status">
          {feedback}
        </span>
      )}
    </>
  );
}

function RelayStatusCard({ project, relay }: { project: ProjectConfig; relay: RelayStatus }) {
  const [updateOpen, setUpdateOpen] = useState(false);
  const badge = stateBadge(relay.state);
  const { mode, path, hostLabel } = relayModeDetails(project);
  const platform = [relay.os, relay.arch].filter(Boolean).join(' · ') || '—';
  const versionText = relay.version
    ? `v${relay.version}${relay.sha256Short ? ` (${relay.sha256Short})` : ''}`
    : '—';
  const updateNeeded = needsRelayUpdate(relay);

  return (
    <>
      <div className="settings-card">
        <div className="relay-card-header">
          <strong>Connection &amp; binary</strong>
          <span className={`badge badge-${badge.tone}`}>{badge.label}</span>
        </div>
        {updateNeeded && (
          <RelayUpdateAlert
            project={project}
            relay={relay}
            onOpenSharedUpdate={() => setUpdateOpen(true)}
          />
        )}
        {relay.error && (
          <div className="test-result fail" role="alert">
            <XCircle size={15} />
            <div className="mono" style={{ fontSize: 11.5 }}>
              {relay.error}
            </div>
          </div>
        )}
        <dl className="relay-info-grid">
          <div>
            <dt>Mode</dt>
            <dd>{mode}</dd>
          </div>
          {hostLabel && (
            <div>
              <dt>Host account</dt>
              <dd className="mono">{hostLabel}</dd>
            </div>
          )}
          <div>
            <dt>Running version</dt>
            <dd className="mono">{versionText}</dd>
          </div>
          {relay.bundledVersion && (
            <div>
              <dt>Bundled in Benri</dt>
              <dd className="mono">
                {`v${relay.bundledVersion}${relay.bundledSha256Short ? ` (${relay.bundledSha256Short})` : ''}`}
              </dd>
            </div>
          )}
          <div>
            <dt>Platform</dt>
            <dd className="mono">{platform}</dd>
          </div>
          <div>
            <dt>Remote binary</dt>
            <dd className="mono">{path}</dd>
          </div>
          {relay.installAction && (
            <div>
              <dt>Last sync</dt>
              <dd>{relay.installAction}</dd>
            </div>
          )}
          {relay.connectedAt && (
            <div>
              <dt>Connected at</dt>
              <dd>{formatTime(relay.connectedAt)}</dd>
            </div>
          )}
        </dl>
      </div>
      {updateOpen && (
        <SharedRelayUpdateModal
          project={project}
          relay={relay}
          onClose={() => setUpdateOpen(false)}
        />
      )}
    </>
  );
}

function RelayCapabilitiesCard({ project, relay }: { project: ProjectConfig; relay: RelayStatus }) {
  const rows = capabilityRows(project, relay);
  return (
    <div className="settings-card">
      <div className="relay-card-header">
        <strong className="relay-card-title">
          <ShieldCheck size={14} /> Capabilities
        </strong>
      </div>
      <dl className="relay-info-grid">
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd className="relay-capability">
              {row.ok === true ? (
                <CheckCircle2 size={13} color="var(--green)" />
              ) : row.ok === false ? (
                <AlertTriangle size={13} color="var(--amber)" />
              ) : (
                <Loader2 size={13} className="spin" />
              )}
              <span>{row.value}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

interface TerminalLine {
  id: number;
  stream: SharedRelayUpdateEvent['stream'];
  text: string;
}

function updateStatusBadge(
  running: boolean,
  result: SharedRelayUpdateResult | null,
  reconnected: boolean,
  relay: RelayStatus
) {
  if (running) return { label: 'Updating…', tone: 'blue' };
  if (result && !result.ok) return { label: 'Failed', tone: 'red' };
  if (reconnected) {
    return {
      label: relay.updateAvailable ? 'Reconnected' : 'Updated',
      tone: 'green',
    };
  }
  return { label: 'Reconnecting…', tone: 'blue' };
}

function SharedRelayUpdateModal({
  project,
  relay,
  onClose,
}: {
  project: ProjectConfig;
  relay: RelayStatus;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [lines, setLines] = useState<TerminalLine[]>([]);
  const [running, setRunning] = useState(true);
  const [result, setResult] = useState<SharedRelayUpdateResult | null>(null);
  const [initialConnectedAt] = useState(relay.connectedAt);
  const runIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    const runId = crypto.randomUUID();
    runIdRef.current = runId;
    let active = true;
    const scrollBottom = () => {
      requestAnimationFrame(() => {
        const el = logRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    };
    const unsubscribe = window.benri.onSharedRelayUpdateOutput((event) => {
      if (!active || event.runId !== runId) return;
      seqRef.current += 1;
      setLines((prev) => [...prev, { id: seqRef.current, stream: event.stream, text: event.text }]);
      scrollBottom();
    });
    void window.benri
      .updateSharedRelay(project.id, runId)
      .then((res) => {
        if (!active) return;
        setResult(res);
        setRunning(false);
        scrollBottom();
      })
      .catch(() => {
        if (!active) return;
        setResult({ ok: false, error: 'Could not update the shared relay.', exitCode: null });
        setRunning(false);
        scrollBottom();
      });
    return () => {
      active = false;
      unsubscribe();
      void window.benri.cancelUpdateSharedRelay(runId).catch(() => {});
    };
  }, [project.id]);

  const reconnected =
    Boolean(result?.ok) &&
    relay.state === 'connected' &&
    Boolean(relay.connectedAt) &&
    relay.connectedAt !== initialConnectedAt;
  const badge = updateStatusBadge(running, result, reconnected, relay);
  const target = project.sshUser?.trim()
    ? `${project.sshUser.trim()}@${project.serverAddress}`
    : project.serverAddress;

  return (
    <dialog
      ref={dialog}
      className="skill-picker relay-terminal-modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        if (running) event.preventDefault();
        else onClose();
      }}
      onMouseDown={(event) => {
        if (!running && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="relay-terminal-body">
        <div className="relay-terminal-header">
          <div className="relay-terminal-title">
            <Terminal size={16} />
            <h2 id={titleId} className="relay-terminal-heading">
              Update shared relay
            </h2>
            <span className="mono relay-terminal-target">{target}</span>
          </div>
          <div className="relay-terminal-controls">
            <span className={`badge badge-${badge.tone}`}>{badge.label}</span>
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label="Close terminal"
              disabled={running}
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="relay-terminal-log mono" ref={logRef} role="log" aria-live="polite">
          {lines.length === 0 && running && (
            <span className="relay-term-status">Connecting over SSH…</span>
          )}
          {lines.map((line) => (
            <span key={line.id} className={`relay-term-${line.stream}`}>
              {line.text}
            </span>
          ))}
          {result && !result.ok && (
            <span className="relay-term-stderr">{`\nError: ${result.error}`}</span>
          )}
          {reconnected && (
            <span className="relay-term-ok">
              {`\nRelay connected${
                relay.version
                  ? ` (v${relay.version}${relay.sha256Short ? `, ${relay.sha256Short}` : ''})`
                  : ''
              }.`}
            </span>
          )}
        </div>
        <div className="relay-terminal-footer">
          {running ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (runIdRef.current) {
                  void window.benri.cancelUpdateSharedRelay(runIdRef.current);
                }
              }}
            >
              Cancel
            </button>
          ) : (
            <button type="button" className="btn btn-sm btn-primary" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function RelaySettings({ settings }: SettingsProps) {
  const { section, initial, relay } = settings;
  return (
    <section data-section="relay" hidden={section !== 'relay'}>
      <p className="settings-intro">
        Inspect the live <code>benri-relay</code> daemon running on this project’s server, its
        version and capabilities, and update it when needed.
      </p>
      {!initial ? (
        <div className="settings-card">
          <span>Save this project first to connect and inspect its relay.</span>
        </div>
      ) : !relay ? (
        <div className="settings-card">
          <span>No live relay status is available yet. Check the server connection.</span>
        </div>
      ) : (
        <div className="relay-settings-stack">
          <RelayStatusCard project={initial} relay={relay} />
          <RelayCapabilitiesCard project={initial} relay={relay} />
        </div>
      )}
    </section>
  );
}
