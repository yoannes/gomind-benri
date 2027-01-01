import { Brain, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { buildDefaultWorkflowYaml } from '../../shared/workflow';
import type { SettingsProps } from './use-project-settings';

function draftDisabledTitle({
  initial,
  gomindCollection,
  savedProviderAccount,
}: SettingsProps['settings']): string {
  if (!initial?.id) return 'Save project first';
  if (!gomindCollection.trim()) return 'Choose a collection in Gomind settings first';
  if (!savedProviderAccount) return 'Select and save an account in AI providers first';
  return 'Inspect Gomind collection + repo docs (read-only) to draft benri.yaml';
}

function WorkflowActions({ settings }: SettingsProps) {
  const {
    workflowDrafting,
    initial,
    gomindCollection,
    savedProviderAccount,
    handleDraftWorkflowYaml,
    reloadRepoWorkflow,
    setWorkflowYaml,
    setWorkflowDraftError,
    usingRepoWorkflow,
    hasSavedWorkflow,
    repoWorkflow,
    repoConflict,
    repoTargetChanged,
    forgetSavedWorkflow,
  } = settings;
  const busy = workflowDrafting || repoWorkflow.loading;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy || !initial?.id || !gomindCollection.trim() || !savedProviderAccount}
        title={draftDisabledTitle(settings)}
        onClick={() => void handleDraftWorkflowYaml()}
      >
        {workflowDrafting ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
        {workflowDrafting ? 'Analyzing workflow…' : 'Draft with AI'}
      </button>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={() => {
          setWorkflowYaml(buildDefaultWorkflowYaml(gomindCollection));
          setWorkflowDraftError(null);
        }}
      >
        Load example
      </button>
      {initial?.id && !repoTargetChanged && (
        <button
          type="button"
          className={`btn btn-sm${repoConflict ? ' btn-primary' : ''}`}
          disabled={busy}
          title="Reload benri.yaml from the repository root"
          onClick={() => void reloadRepoWorkflow()}
        >
          <RefreshCw size={12} className={repoWorkflow.loading ? 'spin' : ''} />
          Reload
        </button>
      )}
      {hasSavedWorkflow && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={workflowDrafting}
          onClick={forgetSavedWorkflow}
        >
          {usingRepoWorkflow ? 'Clear saved copy' : 'Clear'}
        </button>
      )}
    </div>
  );
}

function WorkflowHeader({ settings }: SettingsProps) {
  const {
    parsedWorkflow,
    repoWorkflow,
    usingRepoWorkflow,
    usingSavedWorkflow,
    canWriteRepoWorkflow,
    repoWorkflowDirty,
  } = settings;
  const targetsRepo = usingRepoWorkflow || (canWriteRepoWorkflow && repoWorkflowDirty);
  return (
    <div className="workflow-yaml-header">
      <div className="provider-heading" style={{ flexWrap: 'wrap' }}>
        <label htmlFor="workflow-yaml" className="mono">
          benri.yaml
        </label>
        {repoWorkflow.loading ? (
          <span className="badge badge-gray">Checking repository…</span>
        ) : parsedWorkflow ? (
          parsedWorkflow.ok ? (
            <span className="badge badge-green">
              Valid · {parsedWorkflow.config.gomind.collection}
            </span>
          ) : (
            <span className="badge badge-red">Invalid YAML</span>
          )
        ) : (
          <span className="badge badge-gray">Not configured</span>
        )}
        {!repoWorkflow.loading && targetsRepo ? (
          <span className="badge badge-blue">Repository</span>
        ) : !repoWorkflow.loading && usingSavedWorkflow ? (
          <span className="badge badge-amber">Saved in Benri</span>
        ) : null}
      </div>
      <WorkflowActions settings={settings} />
    </div>
  );
}

function WorkflowSourceHint({ settings }: SettingsProps) {
  const { repoWorkflow, usingRepoWorkflow, hasSavedWorkflow, canWriteRepoWorkflow } = settings;
  if (repoWorkflow.loading) {
    return <span className="field-hint">Looking for benri.yaml in the repository root.</span>;
  }
  if (usingRepoWorkflow) {
    return (
      <>
        <span className="field-hint">
          Benri is using the repository file.{' '}
          {canWriteRepoWorkflow && repoWorkflow.path ? (
            <>
              Saving updates <span className="mono">{repoWorkflow.path}</span>.
            </>
          ) : repoWorkflow.path ? (
            <>
              Source: <span className="mono">{repoWorkflow.path}</span>.
            </>
          ) : null}
        </span>
        {hasSavedWorkflow && (
          <span className="field-hint">
            A fallback copy is also saved in Benri, but the repository file takes precedence.
          </span>
        )}
      </>
    );
  }
  if (canWriteRepoWorkflow && repoWorkflow.path) {
    return (
      <span className="field-hint">
        {hasSavedWorkflow ? (
          <>
            Benri is using the fallback copy saved for this project while the repository root has no{' '}
            <code>benri.yaml</code>. Saving edits writes{' '}
            <span className="mono">{repoWorkflow.path}</span>.
          </>
        ) : (
          <>
            Saving creates <span className="mono">{repoWorkflow.path}</span> in the repository root.
          </>
        )}
      </span>
    );
  }
  if (hasSavedWorkflow) {
    return (
      <span className="field-hint">
        Benri is using the fallback copy saved for this project while the repository root has no{' '}
        <code>benri.yaml</code>.
      </span>
    );
  }
  if (!repoWorkflow.error) {
    return (
      <span className="field-hint">
        Put benri.yaml in the repository root, or create a fallback copy here and save it.
      </span>
    );
  }
  return null;
}

function WorkflowCardBody({ settings }: SettingsProps) {
  const {
    gomindStatus,
    setSection,
    parsedWorkflow,
    repoWorkflow,
    repoTargetChanged,
    workflowDrafting,
    initial,
    gomindCollection,
    savedProviderAccount,
    setWorkflowYaml,
    displayedWorkflowYaml,
    workflowDraftSummary,
    workflowDraftError,
  } = settings;

  if (!gomindStatus?.connected) {
    return (
      <div className="settings-card">
        <span>Connect Gomind to configure the task workflow for this project.</span>
        <button type="button" className="btn" onClick={() => setSection('gomind')}>
          <Brain size={15} /> Open Gomind settings
        </button>
      </div>
    );
  }

  if (repoTargetChanged) {
    return (
      <div className="settings-card">
        <span>
          Save your server or workspace path changes first to edit <code>benri.yaml</code> in the
          repository root.
        </span>
      </div>
    );
  }

  return (
    <div className="settings-card">
      <WorkflowHeader settings={settings} />
      <WorkflowSourceHint settings={settings} />
      {repoWorkflow.error && (
        <div className="test-result fail">
          <div className="mono" style={{ fontSize: 11.5 }}>
            {repoWorkflow.error}
          </div>
        </div>
      )}
      {initial && (!gomindCollection.trim() || !savedProviderAccount) && (
        <span className="field-hint">
          To draft with AI,{' '}
          {!gomindCollection.trim() ? (
            <button type="button" className="settings-link" onClick={() => setSection('gomind')}>
              choose a Gomind collection
            </button>
          ) : (
            <button type="button" className="settings-link" onClick={() => setSection('providers')}>
              select and save a provider account
            </button>
          )}
          .
        </span>
      )}
      <textarea
        id="workflow-yaml"
        className="workflow-yaml-editor mono"
        rows={18}
        value={displayedWorkflowYaml}
        onChange={(e) => setWorkflowYaml(e.target.value)}
        placeholder="Paste your YAML here or load the template."
        spellCheck={false}
        readOnly={workflowDrafting || repoWorkflow.loading}
      />
      {workflowDraftSummary && (
        <div className="field-hint" style={{ color: 'var(--green)' }}>
          {workflowDraftSummary}
        </div>
      )}
      {workflowDraftError && (
        <div className="test-result fail" role="alert">
          <div className="mono" style={{ fontSize: 11.5 }}>
            {workflowDraftError}
          </div>
        </div>
      )}
      {parsedWorkflow && !parsedWorkflow.ok && (
        <div className="test-result fail" role="alert">
          <div className="mono" style={{ fontSize: 11.5 }}>
            {parsedWorkflow.error}
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkflowSettings({ settings }: SettingsProps) {
  return (
    <section data-section="workflow" hidden={settings.section !== 'workflow'}>
      <p className="settings-intro">
        Benri reads and updates <code>benri.yaml</code> in the repository root when available.
        Otherwise it uses a fallback copy saved for this project.
      </p>
      <WorkflowCardBody settings={settings} />
    </section>
  );
}
