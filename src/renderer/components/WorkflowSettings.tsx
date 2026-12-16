import { Brain, Loader2, Sparkles } from 'lucide-react';
import { buildDefaultWorkflowYaml } from '../../shared/workflow';
import type { SettingsProps } from './use-project-settings';

function WorkflowActions({ settings }: SettingsProps) {
  const {
    workflowDrafting,
    initial,
    gomindCollection,
    savedProviderAccount,
    handleDraftWorkflowYaml,
    setWorkflowYaml,
    setWorkflowDraftError,
    usingSavedWorkflow,
    repoYaml,
    forgetSavedWorkflow,
  } = settings;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <button
        type="button"
        className="btn btn-sm"
        disabled={
          workflowDrafting || !initial?.id || !gomindCollection.trim() || !savedProviderAccount
        }
        title={
          !initial?.id
            ? 'Save project first'
            : !gomindCollection.trim()
              ? 'Choose a collection in Gomind settings first'
              : !savedProviderAccount
                ? 'Select and save an account in AI providers first'
                : 'Inspect Gomind collection + repo docs (read-only) to draft benri.yaml'
        }
        onClick={() => void handleDraftWorkflowYaml()}
      >
        {workflowDrafting ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
        {workflowDrafting ? 'Analyzing workflow…' : 'Draft with AI'}
      </button>
      <button
        type="button"
        className="btn btn-sm"
        disabled={workflowDrafting}
        onClick={() => {
          setWorkflowYaml(buildDefaultWorkflowYaml(gomindCollection));
          setWorkflowDraftError(null);
        }}
      >
        Load example
      </button>
      {usingSavedWorkflow &&
        (repoYaml ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={workflowDrafting}
            onClick={forgetSavedWorkflow}
          >
            Use repository file
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            disabled={workflowDrafting}
            onClick={forgetSavedWorkflow}
          >
            Clear
          </button>
        ))}
    </div>
  );
}

function WorkflowHeader({ settings }: SettingsProps) {
  const { parsedWorkflow, repoWorkflow, usingSavedWorkflow, repoYaml } = settings;
  return (
    <div className="workflow-yaml-header">
      <div className="provider-heading" style={{ flexWrap: 'wrap' }}>
        <label htmlFor="workflow-yaml" className="mono">
          benri.yaml
        </label>
        {parsedWorkflow ? (
          parsedWorkflow.ok ? (
            <span className="badge badge-green">
              Valid · {parsedWorkflow.config.gomind.collection}
            </span>
          ) : (
            <span className="badge badge-red">Invalid YAML</span>
          )
        ) : repoWorkflow.loading && !usingSavedWorkflow ? (
          <span className="badge badge-gray">Checking repository…</span>
        ) : (
          <span className="badge badge-gray">Not configured</span>
        )}
        {usingSavedWorkflow ? (
          <span className="badge badge-amber">Saved in Benri</span>
        ) : repoYaml ? (
          <span className="badge badge-blue">Repository</span>
        ) : null}
      </div>
      <WorkflowActions settings={settings} />
    </div>
  );
}

export function WorkflowSettings({ settings }: SettingsProps) {
  const {
    section,
    gomindStatus,
    setSection,
    parsedWorkflow,
    repoWorkflow,
    usingSavedWorkflow,
    repoYaml,
    workflowDrafting,
    initial,
    gomindCollection,
    savedProviderAccount,
    setWorkflowYaml,
    displayedWorkflowYaml,
    workflowDraftSummary,
    workflowDraftError,
  } = settings;
  return (
    <section data-section="workflow" hidden={section !== 'workflow'}>
      <p className="settings-intro">
        Benri uses the <code>benri.yaml</code> saved for this project. When the project has none, it
        uses <code>benri.yaml</code> from the repository root.
      </p>
      {!gomindStatus?.connected ? (
        <div className="settings-card">
          <span>Connect Gomind to configure the task workflow for this project.</span>
          <button type="button" className="btn" onClick={() => setSection('gomind')}>
            <Brain size={15} /> Open Gomind settings
          </button>
        </div>
      ) : (
        <div className="settings-card">
          <WorkflowHeader settings={settings} />

          {usingSavedWorkflow && repoYaml && (
            <span className="field-hint">Benri is using the copy saved for this project.</span>
          )}
          {!usingSavedWorkflow && repoYaml && (
            <span className="field-hint">
              Editing and saving keeps a copy in Benri for this project.
              {repoWorkflow.path ? (
                <>
                  {' '}
                  Source: <span className="mono">{repoWorkflow.path}</span>.
                </>
              ) : null}
            </span>
          )}
          {!usingSavedWorkflow && !repoYaml && repoWorkflow.loading && (
            <span className="field-hint">Looking for benri.yaml in the repository root.</span>
          )}
          {!usingSavedWorkflow && !repoYaml && !repoWorkflow.loading && !repoWorkflow.error && (
            <span className="field-hint">
              Put benri.yaml in the repository root, or create one here and save it.
            </span>
          )}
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
                <button
                  type="button"
                  className="settings-link"
                  onClick={() => setSection('gomind')}
                >
                  choose a Gomind collection
                </button>
              ) : (
                <button
                  type="button"
                  className="settings-link"
                  onClick={() => setSection('providers')}
                >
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
            readOnly={workflowDrafting}
          />
          {workflowDraftSummary && (
            <div className="field-hint" style={{ color: 'var(--green)' }}>
              {workflowDraftSummary}
            </div>
          )}
          {workflowDraftError && (
            <div className="test-result fail">
              <div className="mono" style={{ fontSize: 11.5 }}>
                {workflowDraftError}
              </div>
            </div>
          )}
          {parsedWorkflow && !parsedWorkflow.ok && (
            <div className="test-result fail">
              <div className="mono" style={{ fontSize: 11.5 }}>
                {parsedWorkflow.error}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
