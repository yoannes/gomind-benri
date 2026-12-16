import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  FolderGit2,
  Loader2,
  PlugZap,
  RefreshCw,
  Server,
  X,
  XCircle,
} from 'lucide-react';
import React from 'react';
import { ConnectionSettings } from './ConnectionSettings';
import { GomindSettings } from './GomindSettings';
import { ProviderSettings } from './ProviderSettings';
import {
  type ProjectSettingsProps,
  type SettingsProps,
  sections,
  useProjectSettings,
} from './use-project-settings';
import { WorkflowSettings } from './WorkflowSettings';
import { WorkspaceSettings } from './WorkspaceSettings';
import './project-settings.css';

export type { SettingsSection } from './use-project-settings';

function SettingsNotice({ settings }: SettingsProps) {
  const {
    showRelayNotice,
    pending,
    section,
    setSection,
    login,
    deletingAccount,
    workflowDrafting,
    formError,
    setFormError,
    testResult,
    connectionKey,
    serverAddress,
    setTestResult,
  } = settings;
  function renderPending() {
    return (
      <>
        {pending && pending !== section && (
          <button className="settings-pending" type="button" onClick={() => setSection(pending)}>
            {login
              ? 'Finish or cancel account sign-in to save'
              : deletingAccount
                ? 'Removing account…'
                : workflowDrafting
                  ? 'Drafting workflow…'
                  : 'Connecting to Gomind…'}
            <ChevronRight size={14} />
          </button>
        )}
      </>
    );
  }

  return (
    <>
      {' '}
      {showRelayNotice && (
        <div id="relay-notice" className="settings-notice test-result">
          <Server size={16} aria-hidden="true" />
          <span>
            Saving installs or updates the relay in <code>~/.local/share/benri/</code> on the
            server. Testing the connection skips installation.
          </span>
        </div>
      )}
      {renderPending()}
      {formError ? (
        <div className="settings-notice test-result fail" role="alert">
          <XCircle size={16} />
          <strong>{formError}</strong>
          <button
            className="btn btn-sm btn-icon"
            type="button"
            aria-label="Dismiss error"
            onClick={() => setFormError(null)}
          >
            <X size={14} />
          </button>
        </div>
      ) : (
        testResult?.key === connectionKey && (
          <div
            className={`settings-notice test-result ${testResult.ok ? 'ok' : 'fail'}`}
            role="status"
          >
            {testResult.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
            <div>
              <strong>
                {testResult.ok
                  ? `Connected to ${testResult.hostname || serverAddress} in ${testResult.latencyMs} ms`
                  : testResult.error || 'Connection failed'}
              </strong>
              {testResult.details.length > 0 && (
                <details>
                  <summary>Connection details</summary>
                  <div className="mono" style={{ whiteSpace: 'pre-wrap' }}>
                    {testResult.details.join('\n')}
                  </div>
                </details>
              )}
            </div>
            <button
              className="btn btn-sm btn-icon"
              type="button"
              aria-label="Dismiss result"
              onClick={() => setTestResult(null)}
            >
              <X size={14} />
            </button>
          </div>
        )
      )}
    </>
  );
}

export function ProjectSettings(props: ProjectSettingsProps) {
  const settings = useProjectSettings(props);
  const {
    form,
    handleSubmit,
    setFormError,
    leaveSettings,
    saving,
    section,
    setSection,
    pending,
    changed,
    initial,
    dirty,
    handleTest,
    testing,
    showRelayNotice,
    scroll,
    selectedSection,
    loadRelayAccounts,
    relayProviders,
    accountsBusy,
    relayAccountsRefreshing,
    relayAccountsLoading,
  } = settings;
  return (
    <form
      ref={form}
      className="app-shell settings-page"
      onSubmit={handleSubmit}
      onChange={() => setFormError(null)}
      noValidate
    >
      <aside className="sidebar">
        <div className="sidebar-drag">
          <div className="brand">
            <Activity size={16} color="var(--accent)" />
            <span>Benri</span>
            <span className="brand-tag">Factory</span>
          </div>
        </div>
        <nav className="settings-nav" aria-label="Project settings">
          <button
            type="button"
            className="settings-back"
            onClick={leaveSettings}
            disabled={saving}
            title="Back to dashboard (Esc)"
          >
            <ArrowLeft size={16} /> Back to dashboard
          </button>
          {sections.map(({ id, label, icon: Icon, group }) => (
            <React.Fragment key={id}>
              {group && <h2 className="sidebar-title">{group}</h2>}
              <button
                type="button"
                aria-current={section === id ? 'page' : undefined}
                onClick={() => setSection(id)}
              >
                <Icon size={16} />
                {label}
                {pending === id ? (
                  <Loader2 size={14} className="spin" aria-label="In progress" />
                ) : changed(id) ? (
                  <span className="dot dot-blue" title="Unsaved changes" />
                ) : null}
              </button>
            </React.Fragment>
          ))}
        </nav>
      </aside>

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-left">
            <FolderGit2 size={16} />
            {initial && (
              <>
                <span className="settings-project" title={initial.name}>
                  {initial.name}
                </span>
                <ChevronRight size={14} />
              </>
            )}
            <strong>{initial ? 'Project settings' : 'New project'}</strong>
          </div>
          <div className="topbar-right">
            {dirty && <span className="settings-dirty">Unsaved changes</span>}
            <button type="button" className="btn" onClick={handleTest} disabled={testing || saving}>
              {testing ? <Loader2 size={14} className="spin" /> : <PlugZap size={15} />}
              {testing ? 'Testing…' : 'Test connection'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving || !!pending}
              aria-describedby={showRelayNotice ? 'relay-notice' : undefined}
            >
              {saving ? 'Saving…' : initial ? 'Save changes' : 'Add project'}
            </button>
          </div>
        </header>

        <SettingsNotice settings={settings} />

        <div className="settings-scroll" ref={scroll}>
          <div className="settings-content">
            <div className="settings-title">
              <h1 aria-live="polite">{selectedSection.label}</h1>
              {section === 'providers' && initial && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void loadRelayAccounts({ force: true, background: !!relayProviders })
                  }
                  disabled={accountsBusy || relayAccountsRefreshing}
                >
                  <RefreshCw
                    size={12}
                    className={relayAccountsLoading || relayAccountsRefreshing ? 'spin' : ''}
                  />
                  Refresh
                </button>
              )}
            </div>

            <ConnectionSettings settings={settings} />

            <WorkspaceSettings settings={settings} />

            <ProviderSettings settings={settings} />

            <GomindSettings settings={settings} />

            <WorkflowSettings settings={settings} />
          </div>
        </div>
      </main>
    </form>
  );
}
