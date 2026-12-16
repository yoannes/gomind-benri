import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FileCode2,
  Loader2,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import type { GomindAuthStatus } from '../../shared/types';
import { DEFAULT_GOMIND_URL } from './use-gomind-settings';
import type { SettingsProps } from './use-project-settings';

function ServerInfo({ gomindStatus }: { gomindStatus: GomindAuthStatus }) {
  return (
    <div className="cell-sub">
      {gomindStatus.user?.email && <>{gomindStatus.user.email} • </>}
      {gomindStatus.serverName ? `${gomindStatus.serverName} ` : ''}
      {gomindStatus.serverVersion
        ? `${gomindStatus.serverVersion.startsWith('v') ? gomindStatus.serverVersion : `v${gomindStatus.serverVersion}`} • `
        : ''}
      {gomindStatus.toolCount !== null
        ? `${gomindStatus.toolCount} MCP tool${gomindStatus.toolCount === 1 ? '' : 's'}`
        : 'MCP handshake verified'}
      {gomindStatus.hasRefreshToken ? ' • auto-refresh' : ''}
      {gomindStatus.lastVerifiedAt
        ? ` • verified ${new Date(gomindStatus.lastVerifiedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : ''}
    </div>
  );
}

function AuthStatus({ settings }: SettingsProps) {
  const { gomindBusy, gomindStatus } = settings;
  return (
    <div className="gomind-auth-info">
      {gomindBusy === 'connect' ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Loader2 size={14} className="spin" style={{ color: 'var(--accent)' }} />
          <span>Waiting for browser sign-in to complete…</span>
        </div>
      ) : gomindStatus?.connected ? (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <CheckCircle2 size={14} style={{ color: 'var(--green)' }} />
            <span>
              {gomindStatus.user
                ? `Signed in as ${gomindStatus.user.name || gomindStatus.user.email}`
                : 'Authenticated'}
              {gomindStatus.user?.orgName ? ` · ${gomindStatus.user.orgName}` : ''}
            </span>
          </div>
          <ServerInfo gomindStatus={gomindStatus} />
          {gomindStatus.sessionOnly && (
            <div className="cell-sub" role="status">
              Secure storage is unavailable. You’ll need to sign in again after quitting Benri.
            </div>
          )}
        </>
      ) : (
        <div style={{ color: 'var(--text-secondary)' }}>
          Sign in with your browser. Benri saves your sign-in only when it can encrypt it.
        </div>
      )}
    </div>
  );
}

function AuthActions({ settings }: SettingsProps) {
  const {
    gomindBusy,
    handleGomindCancel,
    gomindStatus,
    handleGomindVerify,
    handleGomindConnect,
    handleGomindDisconnect,
  } = settings;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      {gomindBusy === 'connect' ? (
        <button type="button" className="btn btn-sm" onClick={handleGomindCancel}>
          Cancel
        </button>
      ) : gomindStatus?.connected ? (
        <>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleGomindVerify()}
            disabled={gomindBusy !== null}
          >
            <RefreshCw size={12} className={gomindBusy === 'verify' ? 'spin' : ''} />
            Test auth
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleGomindConnect()}
            disabled={gomindBusy !== null}
          >
            <ExternalLink size={12} />
            Reconnect
          </button>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={() => void handleGomindDisconnect()}
            disabled={gomindBusy !== null}
          >
            <Unlink size={12} />
            Disconnect
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleGomindConnect()}
          disabled={gomindBusy !== null}
        >
          <ExternalLink size={12} />
          Connect Gomind
        </button>
      )}
    </div>
  );
}

export function GomindSettings({ settings }: SettingsProps) {
  const {
    section,
    gomindMcpUrl,
    setGomindMcpUrl,
    gomindCollection,
    setGomindCollection,
    gomindCollections,
    gomindStatus,
    gomindError,
    setSection,
  } = settings;
  return (
    <section data-section="gomind" hidden={section !== 'gomind'}>
      <p className="settings-intro">Connect a Gomind collection to match tasks to workspaces.</p>
      <div className="settings-card">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="gomind-url">Gomind MCP URL</label>
            <input
              id="gomind-url"
              type="text"
              value={gomindMcpUrl}
              onChange={(e) => setGomindMcpUrl(e.target.value)}
              placeholder={DEFAULT_GOMIND_URL}
            />
          </div>

          <div className="field">
            <label htmlFor="gomind-collection">Collection (optional)</label>
            <input
              id="gomind-collection"
              type="text"
              list="gomind-collections-list"
              value={gomindCollection}
              onChange={(e) => setGomindCollection(e.target.value)}
              placeholder="Collection code"
            />
            {gomindCollections.length > 0 && (
              <datalist id="gomind-collections-list">
                {gomindCollections.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </datalist>
            )}
          </div>
        </div>
        <div className="field">
          <div className={`gomind-auth-card ${gomindStatus?.connected ? 'connected' : ''}`}>
            <AuthStatus settings={settings} />

            <AuthActions settings={settings} />
          </div>

          {gomindError && (
            <div className="test-result fail" style={{ marginTop: 6 }}>
              <div className="mono" style={{ fontSize: 11.5 }}>
                {gomindError}
              </div>
            </div>
          )}
        </div>
      </div>
      {gomindStatus?.connected && (
        <button className="settings-next" type="button" onClick={() => setSection('workflow')}>
          <FileCode2 size={16} /> Configure task workflow <ChevronRight size={15} />
        </button>
      )}
    </section>
  );
}
