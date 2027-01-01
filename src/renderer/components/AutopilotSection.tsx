import {
  AlertTriangle,
  Copy,
  Edit3,
  Link2,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  Workflow,
} from 'lucide-react';
import { useState } from 'react';
import {
  type AutopilotConfig,
  type AutopilotConfigSnapshot,
  type AutopilotFlow,
  type AutopilotRunInfo,
  effectiveEvaluator,
  slugifyFlowId,
} from '../../shared/autopilot';
import { formatTime } from '../format-time';
import type { Dashboard, ProjectViewProps } from '../use-dashboard';
import { autopilotChoiceKey } from '../workspace-preferences';
import { AutopilotFlowDialog } from './AutopilotFlowDialog';
import { agentLabel } from './autopilot-agent-label';
import { ProviderIcon } from './ProviderIcon';
import './autopilot.css';

function sourceBadge(configSnap: AutopilotConfigSnapshot | null) {
  if (!configSnap) return null;
  if (configSnap.source === 'repo') {
    return <span className="badge badge-blue">Repository benri.yaml</span>;
  }
  if (configSnap.source === 'benri') {
    return <span className="badge badge-amber">Saved in Benri</span>;
  }
  return <span className="badge badge-gray">No benri.yaml yet</span>;
}

function runStatusBadge(run: AutopilotRunInfo) {
  switch (run.status) {
    case 'running': {
      const idx = (run.currentStepIndex ?? 0) + 1;
      return (
        <span className="badge badge-blue">
          <Loader2 size={11} className="spin" /> Running {idx}/{run.steps.length}
        </span>
      );
    }
    case 'succeeded':
      return <span className="badge badge-green">Succeeded</span>;
    case 'failed':
      return <span className="badge badge-red">Failed</span>;
    case 'cancelled':
      return <span className="badge badge-gray">Stopped</span>;
  }
}

function FlowStep({ step }: { step: AutopilotFlow['steps'][number] }) {
  if (step.type === 'depend_on')
    return (
      <>
        <div className="autopilot-chain-main">
          <Link2 size={13} style={{ color: 'var(--amber)' }} />
          <strong>Depend on workspace</strong>
          {step.workspace ? (
            <span className="badge badge-gray mono">{step.workspace}</span>
          ) : (
            <span className="badge badge-gray">Auto (GoMind dependsOn)</span>
          )}
          {step.label && <span className="badge badge-gray">{step.label}</span>}
        </div>
        <div className="autopilot-chain-sub">
          Waits for selected upstream workspace(s) to finish before continuing
        </div>
      </>
    );
  if (step.type === 'code_review')
    return (
      <>
        <div className="autopilot-chain-main">
          <strong>Code review</strong>
          <span className="badge badge-gray">TypeSafe Jev</span>
          {step.autoFix !== false && <ProviderIcon provider={step.harness} />}
        </div>
        <div className="autopilot-chain-sub">
          {step.autoFix === false
            ? 'Review only'
            : `Fix and commit locally with ${agentLabel(step)}`}
          {step.baseBranch && ` · Base ${step.baseBranch}`}
          {step.maxRounds && step.maxRounds > 1 ? ` · Up to ${step.maxRounds} rounds` : null}
        </div>
      </>
    );
  return (
    <>
      <div className="autopilot-chain-main">
        <ProviderIcon provider={step.harness} />
        <strong>{agentLabel(step)}</strong>
        <span className="mono">{step.skill}</span>
        {step.arguments && <span className="badge badge-gray mono">{step.arguments}</span>}
      </div>
      {step.expectedOutput && (
        <div className="autopilot-chain-sub">Expected: {step.expectedOutput}</div>
      )}
    </>
  );
}

function FlowCard({
  flow,
  config,
  disabled,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  flow: AutopilotFlow;
  config: AutopilotConfig;
  disabled: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const judge = effectiveEvaluator(config, flow);
  return (
    <article className="autopilot-flow-card">
      <div className="autopilot-flow-head">
        <div>
          <h3 className="autopilot-flow-title">{flow.name}</h3>
          <div className="autopilot-flow-meta">
            <span className="mono">{flow.id}</span>
            <span>·</span>
            <span>
              {flow.steps.length} step{flow.steps.length === 1 ? '' : 's'}
            </span>
            {(flow.steps.some((step) => step.type === 'skill') ||
              (judge.recoveryAttempts ?? 0) > 0) && (
              <>
                <span>·</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  Judge: <ProviderIcon provider={judge.harness} /> {agentLabel(judge)}
                  {(judge.recoveryAttempts ?? 0) > 0
                    ? ` · Recovery ${judge.recoveryAttempts}×`
                    : ''}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="autopilot-flow-actions">
          <button
            type="button"
            className="btn btn-icon btn-sm"
            title="Edit flow"
            aria-label={`Edit ${flow.name}`}
            disabled={disabled}
            onClick={onEdit}
          >
            <Edit3 size={13} />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            title="Duplicate flow"
            aria-label={`Duplicate ${flow.name}`}
            disabled={disabled}
            onClick={onDuplicate}
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            title="Delete flow"
            aria-label={`Delete ${flow.name}`}
            disabled={disabled}
            onClick={onDelete}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      <div className="autopilot-chain">
        {(() => {
          const seen = new Map<string, number>();
          return flow.steps.map((step, stepNum) => {
            const sig =
              step.type === 'depend_on'
                ? `depend_on:${step.label ?? ''}`
                : `${step.harness}:${step.type === 'skill' ? step.skill : step.type}`;
            const count = (seen.get(sig) ?? 0) + 1;
            seen.set(sig, count);
            return (
              <div key={`${flow.id}:${sig}:${count}`} className="autopilot-chain-step">
                <span className="autopilot-step-num">{stepNum + 1}</span>
                <div className="autopilot-chain-body">
                  <FlowStep step={step} />
                </div>
              </div>
            );
          });
        })()}
      </div>
    </article>
  );
}

function RecentRuns({
  projectId,
  runs,
  dashboard,
}: {
  projectId: string;
  runs: AutopilotRunInfo[];
  dashboard: Dashboard;
}) {
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  if (runs.length === 0) return null;

  const workspaceName = (run: AutopilotRunInfo) =>
    dashboard.snapshot?.workspaces.find((ws) => ws.id === run.worktreeId)?.name ??
    run.worktreePath.split('/').filter(Boolean).pop() ??
    run.worktreePath;

  return (
    <div style={{ marginTop: 22 }}>
      <div className="section-header">
        <h3 className="section-title">
          <Play size={14} /> Active &amp; Recent Runs ({runs.length})
        </h3>
      </div>
      <div className="autopilot-runs-table">
        {runs.map((run) => {
          const wsName = workspaceName(run);
          return (
            <div key={run.runId} className="autopilot-run-row">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong>{run.flowName}</strong>
                  {runStatusBadge(run)}
                  <span className="badge badge-gray">{wsName}</span>
                </div>
                {run.error && (
                  <span style={{ fontSize: 12, color: 'var(--red)' }}>{run.error}</span>
                )}
                {run.updatedAt && (
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Updated {formatTime(new Date(run.updatedAt * 1000).toISOString())}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    dashboard.sessionTabs.openAutopilot(run, wsName, run.worktreeId ?? null)
                  }
                >
                  Open
                </button>
                {run.status === 'running' && !run.readOnly && (
                  <button
                    type="button"
                    className="btn btn-sm autopilot-stop-btn"
                    disabled={stoppingId === run.runId}
                    onClick={() => {
                      setStoppingId(run.runId);
                      void window.benri.stopAutopilot(projectId, run.runId).finally(() => {
                        setStoppingId((prev) => (prev === run.runId ? null : prev));
                      });
                    }}
                  >
                    {stoppingId === run.runId ? (
                      <Loader2 size={12} className="spin" />
                    ) : (
                      <Square size={12} />
                    )}
                    Stop
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AutopilotAlerts({
  configSnap,
  actionError,
}: {
  configSnap: AutopilotConfigSnapshot | null;
  actionError: string | null;
}) {
  return (
    <>
      {configSnap && !configSnap.ok && configSnap.error && (
        <div className="banner banner-warn" style={{ marginBottom: 12 }}>
          <div className="banner-body">
            <AlertTriangle size={15} />
            <div>
              <div className="banner-title">Could not read benri.yaml</div>
              <div className="banner-detail">{configSnap.error}</div>
            </div>
          </div>
        </div>
      )}
      {actionError && (
        <div className="banner banner-error" style={{ marginBottom: 12 }}>
          <div className="banner-body">
            <AlertTriangle size={15} />
            <div className="banner-detail">{actionError}</div>
          </div>
        </div>
      )}
    </>
  );
}

function AutopilotFlowList({
  loading,
  configSnap,
  config,
  flows,
  projectName,
  disabled,
  onCreate,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  loading: boolean;
  configSnap: AutopilotConfigSnapshot | null;
  config: AutopilotConfig | null;
  flows: AutopilotFlow[];
  projectName: string;
  disabled: boolean;
  onCreate: () => void;
  onEdit: (flow: AutopilotFlow) => void;
  onDuplicate: (flow: AutopilotFlow) => void;
  onDelete: (flow: AutopilotFlow) => void;
}) {
  if (loading && !configSnap) {
    return (
      <div className="empty-state-box">
        <Loader2 size={14} className="spin" /> Reading benri.yaml…
      </div>
    );
  }
  if (flows.length === 0) {
    return (
      <div className="empty-state-box">
        <p style={{ margin: '0 0 10px' }}>
          No Autopilot flows configured for {projectName} yet. Create a sequence of steps saved in{' '}
          <code>benri.yaml</code> and invoke it inside any workspace.
        </p>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={disabled}
          onClick={onCreate}
        >
          <Plus size={13} /> Create first flow
        </button>
      </div>
    );
  }
  return (
    <div className="autopilot-flow-grid">
      {config &&
        flows.map((flow) => (
          <FlowCard
            key={flow.id}
            flow={flow}
            config={config}
            disabled={disabled}
            onEdit={() => onEdit(flow)}
            onDuplicate={() => onDuplicate(flow)}
            onDelete={() => onDelete(flow)}
          />
        ))}
    </div>
  );
}

export function AutopilotSection({ dashboard, selectedProject }: ProjectViewProps) {
  const { activeTab, autopilot, snapshot } = dashboard;
  const { configSnap, loading, saving, reload, saveConfig } = autopilot;
  const [dialogState, setDialogState] = useState<{ flow: AutopilotFlow | null } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (activeTab !== 'autopilot') return null;

  const config = configSnap?.config ?? null;
  const flows = config?.flows ?? [];
  const runs = snapshot?.autopilotRuns ?? [];
  const choiceKey = autopilotChoiceKey(selectedProject, dashboard.selectedGomindUser?.id);

  const handleSaveFlows = async (nextConfig: AutopilotConfig) => {
    if (!configSnap) return;
    setActionError(null);
    const res = await saveConfig({
      config: nextConfig,
      expectedBenriHash: configSnap.benriHash,
      expectedRepoHash: configSnap.repoHash,
    });
    if (!res.ok) {
      setActionError(res.error);
    }
  };

  const handleDuplicate = (flow: AutopilotFlow) => {
    if (!config) return;
    const copyName = `${flow.name} Copy`;
    const copy: AutopilotFlow = {
      ...flow,
      id: slugifyFlowId(
        copyName,
        config.flows.map((f) => f.id)
      ),
      name: copyName,
    };
    void handleSaveFlows({ ...config, flows: [...config.flows, copy] });
  };

  const handleDelete = (flow: AutopilotFlow) => {
    if (!config) return;
    if (!window.confirm(`Delete Autopilot flow "${flow.name}" from benri.yaml?`)) return;
    void handleSaveFlows({
      ...config,
      flows: config.flows.filter((item) => item.id !== flow.id),
    });
  };

  const openCreateDialog = () => {
    setActionError(null);
    setDialogState({ flow: null });
  };

  return (
    <section className="section">
      <div className="section-header">
        <h2 className="section-title">
          <Workflow size={15} />
          Autopilot Flows ({flows.length}){sourceBadge(configSnap)}
        </h2>
        <div className="autopilot-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading || saving}
            onClick={() => void reload()}
            title="Reload benri.yaml"
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> Reload
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={loading || saving}
            title="Create a new Autopilot flow"
            onClick={openCreateDialog}
          >
            <Plus size={13} /> New flow
          </button>
        </div>
      </div>

      <AutopilotAlerts configSnap={configSnap} actionError={actionError} />

      <AutopilotFlowList
        loading={loading}
        configSnap={configSnap}
        config={config}
        flows={flows}
        projectName={selectedProject.name}
        disabled={saving}
        onCreate={openCreateDialog}
        onEdit={(flow) => setDialogState({ flow })}
        onDuplicate={handleDuplicate}
        onDelete={handleDelete}
      />

      <RecentRuns projectId={selectedProject.id} runs={runs} dashboard={dashboard} />

      {dialogState && (
        <AutopilotFlowDialog
          key={JSON.stringify([
            choiceKey,
            selectedProject.claudeAccountId,
            selectedProject.codexAccountId,
            selectedProject.antigravityAccountId,
            dashboard.snapshot?.relay?.sharedOwner,
            dialogState.flow?.id,
            configSnap?.benriHash,
            configSnap?.repoHash,
          ])}
          projectId={selectedProject.id}
          choiceKey={choiceKey}
          initialFlow={dialogState.flow}
          configSnap={configSnap}
          saving={saving}
          onSave={saveConfig}
          onReloadConfig={reload}
          onClose={() => setDialogState((current) => (current === dialogState ? null : current))}
        />
      )}
    </section>
  );
}
