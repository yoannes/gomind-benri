import {
  ArrowDown,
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
import { needsRelayUpdate, relayUpdateLabel } from '../relay-update';
import { SidebarBrand } from './BenriBrand';
import { CodeRulesSettings } from './CodeRulesSettings';
import { ConnectionSettings } from './ConnectionSettings';
import { GitHubSettings } from './GitHubSettings';
import { GomindSettings } from './GomindSettings';
import { ProjectDetails, ProjectName } from './ProjectDetails';
import { ProviderSettings } from './ProviderSettings';
import { SharedProjectInvitations } from './SharedProjectInvitations';
import {
  type ProjectSettingsProps,
  type SettingsProps,
  sections,
  useProjectSettings,
} from './use-project-settings';
import { WorkflowSettings } from './WorkflowSettings';
import { WorkspaceSettings } from './WorkspaceSettings';
import './project-settings.css';

export type { SettingsTarget } from './use-project-settings';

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
    serverAddress,
    dismissTest,
  } = settings;
  function renderPending() {
    return (
      <>
        {pending && pending !== section && (
          <button className="settings-pending" type="button" onClick={() => setSection(pending)}>
            {login
              ? 'Finish or cancel account sign-in to save'
              : pending === 'codeRules'
                ? 'Working on code rules…'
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
        testResult && (
          <div
            className={`settings-notice test-result ${testResult.ok ? 'ok' : 'fail'}`}
            role="status"
          >
            {testResult.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
            <div className="connection-result">
              <strong>
                {testResult.ok
                  ? `Connected to ${testResult.hostname || serverAddress} in ${testResult.latencyMs} ms`
                  : testResult.error || 'Connection failed'}
              </strong>
              {testResult.invitations && (
                <SharedProjectInvitations
                  result={testResult.invitations}
                  disabled={settings.saving}
                  onReview={(discovery, path) => {
                    settings.onboarding.reviewInvitation(discovery, path);
                    setSection('project');
                    requestAnimationFrame(() =>
                      settings.form.current
                        ?.querySelector<HTMLInputElement>('#shared-git-name')
                        ?.focus()
                    );
                  }}
                />
              )}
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
              onClick={dismissTest}
            >
              <X size={14} />
            </button>
          </div>
        )
      )}
    </>
  );
}

function submitLabel({ saving, needsSetup, onboarding, initial }: SettingsProps['settings']) {
  if (saving) return needsSetup ? 'Checking access…' : 'Saving…';
  if (initial) return 'Save changes';
  if (needsSetup) return onboarding.joining ? 'Join project' : 'Set up project';
  return 'Add project';
}

function SettingsActions({
  settings,
  topRightSlot,
}: SettingsProps & { topRightSlot?: React.ReactNode }) {
  const { dirty, handleTest, testing, showRelayNotice, saving, pending, initial } = settings;
  return (
    <div className="topbar-right">
      {dirty && <span className="settings-dirty">Unsaved changes</span>}
      <button type="button" className="btn" onClick={handleTest} disabled={testing || saving}>
        {testing ? <Loader2 size={14} className="spin" /> : <PlugZap size={15} />}
        {testing ? 'Testing…' : 'Test connection'}
      </button>
      <button
        type="submit"
        className="btn btn-primary"
        disabled={
          saving ||
          settings.rules.dirty ||
          settings.onboarding.noAccess ||
          settings.onboarding.searching ||
          !!pending ||
          (!!initial?.sharedRelay && !dirty)
        }
        aria-describedby={showRelayNotice ? 'relay-notice' : undefined}
      >
        {submitLabel(settings)}
      </button>
      {topRightSlot}
    </div>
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
      onChange={() => {
        setFormError(null);
        settings.onboarding.clearFailure();
      }}
      noValidate
    >
      <aside className="sidebar">
        <SidebarBrand />
        <nav className="settings-nav" aria-label="Project settings">
          <button
            type="button"
            className="settings-back"
            onClick={leaveSettings}
            disabled={saving || settings.rules.busy === 'save'}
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
                ) : id === 'server' && settings.relay && needsRelayUpdate(settings.relay) ? (
                  <span className="dot dot-amber" title={relayUpdateLabel(settings.relay)} />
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
            {!initial && section !== 'project' && <ProjectName settings={settings} />}
          </div>
          <SettingsActions settings={settings} topRightSlot={props.topRightSlot} />
        </header>

        <SettingsNotice settings={settings} />

        <div className="settings-scroll" ref={scroll}>
          <fieldset
            disabled={saving}
            className={section === 'codeRules' ? 'settings-content rules-wide' : 'settings-content'}
          >
            <div className="settings-title">
              <h1 aria-live="polite">{selectedSection.label}</h1>
              {section === 'server' && initial && (
                <button type="button" className="settings-link" onClick={settings.showRelay}>
                  {needsRelayUpdate(settings.relay) ? 'Relay update available' : 'View relay'}
                  <ArrowDown size={14} />
                </button>
              )}
              {section === 'providers' && initial && !settings.accountScopeChanged && (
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

            <ProjectDetails settings={settings} />

            <ConnectionSettings settings={settings} />

            <WorkspaceSettings settings={settings} />

            <CodeRulesSettings settings={settings} />

            <ProviderSettings settings={settings} />

            <GitHubSettings settings={settings} />

            <GomindSettings settings={settings} />

            <WorkflowSettings settings={settings} />
          </fieldset>
        </div>
      </main>
    </form>
  );
}
