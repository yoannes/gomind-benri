import { Loader2, RefreshCw, Save, Workflow, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  type AutopilotConfigSnapshot,
  type AutopilotEvaluatorConfig,
  type AutopilotFlow,
  type AutopilotSaveRequest,
  type AutopilotSaveResult,
  type AutopilotSaveTarget,
  type AutopilotStep,
  validateAutopilotEnvEntries,
} from '../../shared/autopilot';
import { readAutopilotChoice, rememberAutopilotChoice } from '../workspace-preferences';
import { AutopilotAgentFields } from './AutopilotAgentFields';
import { AutopilotEnvEditor } from './AutopilotEnvEditor';
import { AutopilotFlowNav } from './AutopilotFlowNav';
import { AutopilotStepEditor } from './AutopilotStepEditor';
import { type EnvDraft, envDraftsToWriteEntries, snapshotToEnvDrafts } from './autopilot-env-draft';
import {
  buildNextAutopilotConfig,
  draftToStep,
  type FlowIssue,
  initialSteps,
  lastWorkHarness,
  makeStepDraft,
  runsAgent,
  type StepDraft,
  validateFlowForm,
} from './autopilot-flow-draft';
import { useAutopilotCatalog } from './use-autopilot-catalog';
import './autopilot.css';
import './autopilot-flow.css';

interface Props {
  projectId: string;
  choiceKey: string;
  initialFlow: AutopilotFlow | null;
  configSnap: AutopilotConfigSnapshot | null;
  saving: boolean;
  onSave: (request: Omit<AutopilotSaveRequest, 'projectId'>) => Promise<AutopilotSaveResult>;
  onReloadConfig: () => Promise<void>;
  onClose: () => void;
}

function defaultSaveTarget(configSnap: AutopilotConfigSnapshot | null): AutopilotSaveTarget {
  if (configSnap?.source !== 'none') return 'auto';
  return configSnap.repoRoot ? 'repo' : 'benri';
}

function SaveTargetField({
  configSnap,
  saveTarget,
  saving,
  onTargetChange,
}: {
  configSnap: AutopilotConfigSnapshot | null;
  saveTarget: AutopilotSaveTarget;
  saving: boolean;
  onTargetChange: (target: AutopilotSaveTarget) => void;
}) {
  return (
    <div className="autopilot-save-target">
      <span>{destinationLabel(configSnap, saveTarget)}</span>
      {configSnap?.source === 'none' && (
        <div className="autopilot-target-radios" role="radiogroup" aria-label="Save location">
          <label>
            <input
              type="radio"
              name="save-target"
              value="repo"
              disabled={saving || !configSnap.repoRoot}
              checked={saveTarget === 'repo'}
              onChange={() => onTargetChange('repo')}
            />
            Repository benri.yaml
          </label>
          <label>
            <input
              type="radio"
              name="save-target"
              value="benri"
              disabled={saving}
              checked={saveTarget === 'benri'}
              onChange={() => onTargetChange('benri')}
            />
            Benri saved copy
          </label>
        </div>
      )}
    </div>
  );
}

function destinationLabel(
  configSnap: AutopilotConfigSnapshot | null,
  target: AutopilotSaveTarget
): string {
  if (!configSnap) return 'Loading benri.yaml status…';
  if (configSnap.source === 'repo') {
    return `Updates ${configSnap.repoPath ?? 'benri.yaml'}`;
  }
  if (configSnap.source === 'benri') {
    return 'Updates the Benri copy of benri.yaml';
  }
  return target === 'benri'
    ? 'Saves a copy of benri.yaml in Benri'
    : `Creates ${configSnap.repoPath ?? 'benri.yaml'}`;
}

async function persistRelayEnv(
  projectId: string,
  envRows: EnvDraft[]
): Promise<{ ok: true; drafts: EnvDraft[] } | { ok: false; error: string }> {
  const entries = envDraftsToWriteEntries(envRows);
  const envErr = validateAutopilotEnvEntries(entries);
  if (envErr) return { ok: false, error: envErr };
  try {
    const savedEnv = await window.benri.saveAutopilotEnv({ projectId, entries });
    if (!savedEnv.ok) {
      return {
        ok: false,
        error: savedEnv.error ?? 'Could not save Autopilot environment variables.',
      };
    }
    return { ok: true, drafts: snapshotToEnvDrafts(savedEnv.entries) };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function FlowName({
  name,
  busy,
  error,
  onChange,
}: {
  name: string;
  busy: boolean;
  error?: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="field flow-name">
      <label htmlFor={`${id}-name`}>Flow name</label>
      <input
        id={`${id}-name`}
        type="text"
        maxLength={120}
        value={name}
        disabled={busy}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        placeholder="e.g. Implement & Verify"
        required
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && (
        <span className="flow-error" id={`${id}-error`} role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function FlowFooter({
  configSnap,
  saveTarget,
  busy,
  onTargetChange,
  onClose,
}: Pick<Props, 'configSnap' | 'onClose'> & {
  saveTarget: AutopilotSaveTarget;
  busy: boolean;
  onTargetChange: (next: AutopilotSaveTarget) => void;
}) {
  return (
    <footer className="skill-picker-foot">
      <SaveTargetField
        configSnap={configSnap}
        saveTarget={saveTarget}
        saving={busy}
        onTargetChange={onTargetChange}
      />
      <button type="button" className="btn" onClick={onClose} disabled={busy}>
        Cancel
      </button>
      <button type="submit" className="btn btn-primary" disabled={busy || !configSnap}>
        {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
        {busy ? 'Saving…' : 'Save flow'}
      </button>
    </footer>
  );
}

function EvaluatorRecoveryField({
  attempts,
  busy,
  onChange,
}: {
  attempts: number;
  busy: boolean;
  onChange: (attempts: number) => void;
}) {
  const id = useId();
  return (
    <div className="flow-agent">
      <h4>Error recovery</h4>
      <p className="field-hint">
        Recovery checks the linked ticket and tries to fix issues within its scope. The Judge and
        Jev still check the result.
      </p>
      <div className="field">
        <label htmlFor={id}>Recovery attempts per step</label>
        <select
          id={id}
          value={attempts}
          disabled={busy}
          onChange={(event) => onChange(Number(event.target.value))}
        >
          <option value={0}>Off — escalate immediately</option>
          <option value={1}>1 attempt before escalating</option>
          <option value={2}>2 attempts, then pass managed test failures</option>
        </select>
        {attempts === 2 && (
          <p className="field-hint">
            After two recovery attempts, Benri marks the step successful even if managed tests still
            fail. The next step can start, including shipping.
          </p>
        )}
      </div>
    </div>
  );
}

export function AutopilotFlowDialog({
  projectId,
  choiceKey,
  initialFlow,
  configSnap,
  saving,
  onSave,
  onReloadConfig,
  onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const existingConfig = configSnap?.config ?? null;

  const [saved] = useState(() => (initialFlow ? null : readAutopilotChoice(choiceKey)));
  const [name, setName] = useState(initialFlow?.name ?? '');
  const [steps, setSteps] = useState(() => initialSteps(initialFlow, saved?.harness));
  const [evaluator, setEvaluator] = useState<AutopilotEvaluatorConfig | undefined>(() => {
    if (initialFlow) return initialFlow.evaluator;
    if (saved && saved.evaluator !== 'default') return { harness: saved.evaluator };
    return undefined;
  });
  const [selected, setSelected] = useState(() => (steps.find(runsAgent) ?? steps[0]).key);
  const [issue, setIssue] = useState<FlowIssue | null>(null);
  const effectiveEvaluator = evaluator ?? existingConfig?.evaluator ?? { harness: 'claude' };
  const hasEvaluatorTarget = steps.some(runsAgent);
  const currentIndex = steps.findIndex((step) => step.key === selected);
  const current = steps[currentIndex];
  const { catalog, models } = useAutopilotCatalog(
    projectId,
    current,
    selected === 'evaluator' ? effectiveEvaluator : undefined
  );
  const flowSteps = steps.map(draftToStep);
  const [saveTarget, setSaveTarget] = useState<AutopilotSaveTarget>(() =>
    defaultSaveTarget(configSnap)
  );
  const [envRows, setEnvRows] = useState<EnvDraft[]>([]);
  const [envLoading, setEnvLoading] = useState(true);
  const [envCanEdit, setEnvCanEdit] = useState(false);
  const [envLoadError, setEnvLoadError] = useState<string | null>(null);
  const [envDirty, setEnvDirty] = useState(false);
  const [envSaving, setEnvSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const busy = saving || envSaving;

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setEnvLoading(true);
    setEnvLoadError(null);
    void window.benri
      .getAutopilotEnv(projectId)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setEnvRows(snapshotToEnvDrafts(res.entries));
          setEnvCanEdit(res.canEdit);
          setEnvDirty(false);
        } else {
          setEnvRows([]);
          setEnvCanEdit(false);
          setEnvLoadError(res.error ?? 'Could not load relay environment variables.');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setEnvRows([]);
        setEnvCanEdit(false);
        setEnvLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setEnvLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  useEffect(() => {
    if (issue) dialog.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [issue]);

  const clearError = () => {
    setIssue(null);
    setError(null);
  };

  const updateStep = (patch: Partial<StepDraft>) => {
    setSteps((prev) => prev.map((step) => (step.key === selected ? { ...step, ...patch } : step)));
    clearError();
  };

  const moveStep = (delta: -1 | 1) => {
    const target = currentIndex + delta;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    next.splice(currentIndex, 1);
    next.splice(target, 0, current);
    setSteps(next);
    clearError();
  };

  const removeStep = () => {
    if (steps.length <= 1) return;
    setSelected((steps[currentIndex + 1] ?? steps[currentIndex - 1]).key);
    setSteps(steps.filter((step) => step.key !== selected));
    clearError();
  };

  const addStep = (type: AutopilotStep['type']) => {
    const next = makeStepDraft(lastWorkHarness(steps, saved?.harness), type);
    setSteps([...steps, next]);
    setSelected(next.key);
    clearError();
  };

  const saveRelayEnvIfDirty = async (): Promise<boolean> => {
    if (!envDirty || !envCanEdit) return true;
    setEnvSaving(true);
    const result = await persistRelayEnv(projectId, envRows);
    setEnvSaving(false);
    if (!dialog.current?.open) return false;
    if (!result.ok) {
      setSelected('env');
      setError(result.error);
      return false;
    }
    setEnvRows(result.drafts);
    setEnvDirty(false);
    return true;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !configSnap) return;
    const problem = validateFlowForm(name, steps, flowSteps, evaluator);
    if (problem) {
      if (problem.target !== 'name') setSelected(problem.target);
      setIssue(problem);
      return;
    }
    clearError();
    setConflict(false);
    if (!(await saveRelayEnvIfDirty())) return;

    await saveFlow(configSnap);
  };

  const saveFlow = async (snapshot: AutopilotConfigSnapshot) => {
    const nextConfig = buildNextAutopilotConfig({
      name,
      steps: flowSteps,
      initialFlow,
      existingConfig,
      evaluator: hasEvaluatorTarget ? evaluator : initialFlow?.evaluator,
    });
    const save = onSave({
      config: nextConfig,
      target: saveTarget,
      expectedBenriHash: snapshot.benriHash,
      expectedRepoHash: snapshot.repoHash,
    });
    const res = await rememberAutopilotChoice(
      choiceKey,
      {
        harness: lastWorkHarness(steps, saved?.harness),
        evaluator: existingConfig && evaluator ? evaluator.harness : 'default',
      },
      save
    );
    if (res.ok) {
      onClose();
      return;
    }
    if (!dialog.current?.open) return;
    setError(res.error);
    setConflict(res.code === 'conflict');
  };

  const selectedIssue = issue?.target === selected ? issue : undefined;
  return (
    <dialog
      ref={dialog}
      className="skill-picker autopilot-dialog"
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form onSubmit={(event) => void handleSubmit(event)} noValidate>
        <header className="flow-dialog-head">
          <Workflow size={18} />
          <h2 id={id}>{initialFlow ? 'Edit Autopilot flow' : 'New Autopilot flow'}</h2>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>

        <FlowName
          name={name}
          busy={busy}
          error={issue?.target === 'name' ? issue.message : undefined}
          onChange={(next) => {
            setName(next);
            clearError();
          }}
        />

        <div className="flow-workspace">
          <AutopilotFlowNav
            steps={steps}
            selected={selected}
            invalid={issue?.target}
            disabled={busy}
            evaluator={hasEvaluatorTarget ? effectiveEvaluator : undefined}
            envLoading={envLoading}
            envFailed={Boolean(envLoadError)}
            envCount={envRows.length}
            onSelect={setSelected}
            onAdd={addStep}
          />
          <section className="flow-detail" key={selected} aria-label="Settings">
            {current && (
              <AutopilotStepEditor
                step={current}
                index={currentIndex}
                flowSteps={flowSteps}
                catalog={catalog}
                models={models}
                disabled={busy}
                issue={selectedIssue}
                onChange={updateStep}
                onMove={moveStep}
                onRemove={removeStep}
              />
            )}
            {selected === 'evaluator' && (
              <>
                <h3>Output evaluator</h3>
                <p>
                  The evaluator checks the result of each skill and can run bounded error recovery
                  before the flow stops for you.
                </p>
                <AutopilotAgentFields
                  label="Evaluator"
                  agent={effectiveEvaluator}
                  projectDefault={existingConfig?.evaluator.harness}
                  inherited={!evaluator}
                  catalog={catalog}
                  models={models}
                  disabled={busy}
                  error={selectedIssue?.message}
                  onChange={(next) => {
                    setEvaluator({
                      ...next,
                      ...(effectiveEvaluator.recoveryAttempts !== undefined && {
                        recoveryAttempts: effectiveEvaluator.recoveryAttempts,
                      }),
                    });
                    clearError();
                  }}
                  onInherit={() => {
                    setEvaluator(undefined);
                    clearError();
                  }}
                />
                <EvaluatorRecoveryField
                  attempts={effectiveEvaluator.recoveryAttempts ?? 0}
                  busy={busy}
                  onChange={(recoveryAttempts) => {
                    setEvaluator({ ...effectiveEvaluator, recoveryAttempts });
                    clearError();
                  }}
                />
              </>
            )}
            {selected === 'env' && (
              <AutopilotEnvEditor
                id={id}
                rows={envRows}
                loading={envLoading}
                canEdit={envCanEdit}
                loadError={envLoadError}
                hasCodeReview={steps.some((s) => s.stepType === 'code_review')}
                disabled={busy}
                onChange={(next) => {
                  setEnvRows(next);
                  setEnvDirty(true);
                  clearError();
                }}
              />
            )}
          </section>
        </div>
        {error && (
          <div className="skill-warn" role="alert">
            {error}
            {conflict && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setConflict(false);
                  setError(null);
                  void onReloadConfig();
                }}
              >
                <RefreshCw size={12} /> Reload benri.yaml
              </button>
            )}
          </div>
        )}

        <FlowFooter
          saveTarget={saveTarget}
          configSnap={configSnap}
          busy={busy}
          onTargetChange={setSaveTarget}
          onClose={onClose}
        />
      </form>
    </dialog>
  );
}
