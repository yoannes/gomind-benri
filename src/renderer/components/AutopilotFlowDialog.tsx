import { ArrowDown, ArrowUp, Link2, Loader2, Plus, RefreshCw, Save, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  type AutopilotCatalogResult,
  type AutopilotConfig,
  type AutopilotConfigSnapshot,
  type AutopilotFlow,
  type AutopilotSaveRequest,
  type AutopilotSaveResult,
  type AutopilotSaveTarget,
  type AutopilotStep,
  slugifyFlowId,
  validExpectedOutput,
  validFlowName,
} from '../../shared/autopilot';
import { isSkillName, validSkillArguments } from '../../shared/skills';
import { PROVIDER_KINDS, type ProviderKind, providerLabel } from '../../shared/types';
import { readAutopilotChoice, rememberAutopilotChoice } from '../workspace-preferences';
import './autopilot.css';

interface StepDraft {
  key: string;
  stepType: 'skill' | 'depend_on';
  harness: ProviderKind;
  skill: string;
  arguments: string;
  expectedOutput: string;
  workspace: string;
  label: string;
}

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

function makeStepDraft(
  harness: ProviderKind = 'claude',
  skill = '',
  args = '',
  expectedOutput = '',
  stepType: 'skill' | 'depend_on' = 'skill',
  workspace = '',
  label = ''
): StepDraft {
  return {
    key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    stepType,
    harness,
    skill,
    arguments: args,
    expectedOutput,
    workspace,
    label,
  };
}

function initialSteps(flow: AutopilotFlow | null, harness?: ProviderKind): StepDraft[] {
  if (!flow || flow.steps.length === 0) return [makeStepDraft(harness)];
  return flow.steps.map((step) =>
    step.type === 'depend_on'
      ? makeStepDraft(
          harness ?? 'claude',
          '',
          '',
          '',
          'depend_on',
          step.workspace ?? '',
          step.label ?? ''
        )
      : makeStepDraft(step.harness, step.skill, step.arguments ?? '', step.expectedOutput ?? '')
  );
}

function defaultSaveTarget(configSnap: AutopilotConfigSnapshot | null): AutopilotSaveTarget {
  if (configSnap?.source !== 'none') return 'auto';
  return configSnap.repoRoot ? 'repo' : 'benri';
}

function draftToStep(step: StepDraft): AutopilotStep {
  if (step.stepType === 'depend_on') {
    const workspace = step.workspace.trim();
    const label = step.label.trim();
    return {
      type: 'depend_on',
      ...(workspace ? { workspace } : {}),
      ...(label ? { label } : {}),
    };
  }
  return {
    type: 'skill',
    harness: step.harness,
    skill: step.skill.trim(),
    ...(step.arguments.trim() ? { arguments: step.arguments.trim() } : {}),
    ...(step.expectedOutput.trim() ? { expectedOutput: step.expectedOutput.trim() } : {}),
  };
}

function buildNextAutopilotConfig(params: {
  name: string;
  steps: StepDraft[];
  initialFlow: AutopilotFlow | null;
  existingConfig: AutopilotConfig | null;
  evaluatorChoice: 'default' | ProviderKind;
}): AutopilotConfig {
  const prevFlows = params.existingConfig?.flows ?? [];
  const flowId =
    params.initialFlow?.id ??
    slugifyFlowId(
      params.name,
      prevFlows.map((f) => f.id)
    );
  // The first flow sets the project default. Later flows can override it.
  const evaluator =
    params.evaluatorChoice === 'default' ? undefined : { harness: params.evaluatorChoice };
  const nextFlow: AutopilotFlow = {
    id: flowId,
    name: params.name.trim(),
    ...(params.existingConfig && evaluator ? { evaluator } : {}),
    steps: params.steps.map(draftToStep),
  };
  const nextFlows = params.initialFlow
    ? prevFlows.map((item) => (item.id === params.initialFlow?.id ? nextFlow : item))
    : [...prevFlows, nextFlow];
  return {
    evaluator: params.existingConfig?.evaluator ?? evaluator ?? { harness: 'claude' },
    flows: nextFlows,
  };
}

function EvaluatorField({
  id,
  saving,
  projectEvalHarness,
  evaluatorChoice,
  onChoiceChange,
}: {
  id: string;
  saving: boolean;
  projectEvalHarness?: ProviderKind;
  evaluatorChoice: 'default' | ProviderKind;
  onChoiceChange: (value: 'default' | ProviderKind) => void;
}) {
  return (
    <div className="form-grid">
      <div className="field">
        <label htmlFor={`${id}-eval`}>Output evaluator agent</label>
        <select
          id={`${id}-eval`}
          disabled={saving}
          value={!projectEvalHarness && evaluatorChoice === 'default' ? 'claude' : evaluatorChoice}
          onChange={(e) => onChoiceChange(e.target.value as 'default' | ProviderKind)}
        >
          {projectEvalHarness && (
            <option value="default">Project default ({providerLabel(projectEvalHarness)})</option>
          )}
          {PROVIDER_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {providerLabel(kind)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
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
  if (configSnap.source === 'both') {
    return `Updates both: Benri saved copy + ${configSnap.repoPath ?? 'benri.yaml'}`;
  }
  if (configSnap.source === 'benri') {
    return 'Updates: Saved in Benri (project benri.yaml)';
  }
  if (configSnap.source === 'repo') {
    return `Updates: ${configSnap.repoPath ?? 'benri.yaml'} (root workspace)`;
  }
  return target === 'benri'
    ? 'Creates: Saved in Benri (project benri.yaml)'
    : `Creates: ${configSnap.repoPath ?? 'benri.yaml'} (root workspace)`;
}

function validateStepDrafts(steps: StepDraft[]): string | null {
  if (steps.length === 0) return 'Add at least one step.';
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.stepType === 'depend_on') {
      if (step.label.trim() && !validFlowName(step.label)) {
        return `Step ${i + 1} label must be a single line (max 120 characters).`;
      }
      continue;
    }
    if (!isSkillName(step.skill.trim())) return `Select a skill for step ${i + 1}.`;
    if (!validSkillArguments(step.arguments)) {
      return `Step ${i + 1} arguments must be a single line (max 4096 characters).`;
    }
    if (!validExpectedOutput(step.expectedOutput)) {
      return `Step ${i + 1} expected output must be a single line (max 1000 characters).`;
    }
  }
  return null;
}

interface StepRowProps {
  step: StepDraft;
  index: number;
  total: number;
  catalog: AutopilotCatalogResult | null;
  disabled: boolean;
  onChange: (patch: Partial<StepDraft>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

function SkillStepFields({
  step,
  index,
  catalog,
  disabled,
  onChange,
}: {
  step: StepDraft;
  index: number;
  catalog: AutopilotCatalogResult | null;
  disabled: boolean;
  onChange: (patch: Partial<StepDraft>) => void;
}) {
  const skills = catalog?.skills ?? [];
  const installedHarnesses = catalog?.harnesses ?? [];
  const knownSkill = skills.some((item) => item.name === step.skill);
  return (
    <>
      <select
        aria-label={`Step ${index + 1} harness`}
        disabled={disabled}
        value={step.harness}
        onChange={(e) => onChange({ harness: e.target.value as ProviderKind })}
      >
        {PROVIDER_KINDS.map((kind) => {
          const installed = !catalog?.ok || installedHarnesses.includes(kind);
          return (
            <option key={kind} value={kind}>
              {providerLabel(kind)}
              {installed ? '' : ' (not installed)'}
            </option>
          );
        })}
      </select>
      <select
        aria-label={`Step ${index + 1} skill`}
        disabled={disabled}
        value={step.skill}
        onChange={(e) => onChange({ skill: e.target.value })}
        required
      >
        <option value="" disabled>
          Choose skill…
        </option>
        {step.skill && !knownSkill && (
          <option value={step.skill}>{step.skill} (missing in root)</option>
        )}
        {skills.map((item) => (
          <option key={item.name} value={item.name} title={item.summary || item.name}>
            {item.name}
          </option>
        ))}
      </select>
      <input
        type="text"
        className="mono"
        aria-label={`Step ${index + 1} arguments`}
        disabled={disabled}
        maxLength={4096}
        value={step.arguments}
        onChange={(e) => onChange({ arguments: e.target.value })}
        placeholder="Arguments (optional)"
      />
      <input
        type="text"
        aria-label={`Step ${index + 1} expected output`}
        disabled={disabled}
        maxLength={1000}
        value={step.expectedOutput}
        onChange={(e) => onChange({ expectedOutput: e.target.value })}
        placeholder="Expected output (optional)"
      />
    </>
  );
}

function DependOnStepFields({
  step,
  index,
  disabled,
  onChange,
}: {
  step: StepDraft;
  index: number;
  disabled: boolean;
  onChange: (patch: Partial<StepDraft>) => void;
}) {
  return (
    <div className="autopilot-step-depend-fields">
      {step.workspace ? (
        <select
          aria-label={`Step ${index + 1} dependency mode`}
          disabled={disabled}
          value={step.workspace}
          onChange={(e) => onChange({ workspace: e.target.value })}
        >
          <option value="">Auto (from GoMind dependsOn)</option>
          <option value={step.workspace}>{step.workspace} (YAML override)</option>
        </select>
      ) : (
        <span className="autopilot-step-depend-auto">
          <Link2 size={12} style={{ color: 'var(--amber)', flexShrink: 0 }} />
          <span>Auto (from GoMind dependsOn)</span>
        </span>
      )}
      <input
        type="text"
        aria-label={`Step ${index + 1} dependency label`}
        disabled={disabled}
        maxLength={120}
        value={step.label}
        onChange={(e) => onChange({ label: e.target.value })}
        placeholder="Label (optional, e.g. Base PR)"
      />
    </div>
  );
}

function StepRowEditor({
  step,
  index,
  total,
  catalog,
  disabled,
  onChange,
  onMove,
  onRemove,
}: StepRowProps) {
  return (
    <div className="autopilot-step-row">
      <span className="autopilot-step-num">{index + 1}</span>
      <select
        aria-label={`Step ${index + 1} type`}
        disabled={disabled}
        value={step.stepType}
        onChange={(e) => onChange({ stepType: e.target.value as 'skill' | 'depend_on' })}
      >
        <option value="skill">Skill</option>
        <option value="depend_on">Depend on</option>
      </select>
      {step.stepType === 'depend_on' ? (
        <DependOnStepFields step={step} index={index} disabled={disabled} onChange={onChange} />
      ) : (
        <SkillStepFields
          step={step}
          index={index}
          catalog={catalog}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      <div className="autopilot-step-row-controls">
        <button
          type="button"
          className="btn btn-icon btn-sm"
          aria-label={`Move step ${index + 1} up`}
          disabled={disabled || index === 0}
          onClick={() => onMove(-1)}
        >
          <ArrowUp size={12} />
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm"
          aria-label={`Move step ${index + 1} down`}
          disabled={disabled || index === total - 1}
          onClick={() => onMove(1)}
        >
          <ArrowDown size={12} />
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm"
          aria-label={`Remove step ${index + 1}`}
          disabled={disabled || total <= 1}
          onClick={onRemove}
        >
          <Trash2 size={12} />
        </button>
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
  const [evaluatorChoice, setEvaluatorChoice] = useState<'default' | ProviderKind>(
    initialFlow?.evaluator?.harness ?? saved?.evaluator ?? 'default'
  );
  const [saveTarget, setSaveTarget] = useState<AutopilotSaveTarget>(() =>
    defaultSaveTarget(configSnap)
  );
  const [catalog, setCatalog] = useState<AutopilotCatalogResult | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    void window.benri
      .listAutopilotCatalog(projectId)
      .then((res) => {
        if (cancelled) return;
        setCatalog(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setCatalog({
          ok: false,
          root: null,
          skills: [],
          harnesses: [],
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const updateStep = (index: number, patch: Partial<StepDraft>) => {
    setSteps((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
    setError(null);
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    setSteps((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const removeStep = (index: number) => {
    if (steps.length <= 1) return;
    setSteps((prev) => prev.filter((_, i) => i !== index));
  };

  const addStep = (stepType: 'skill' | 'depend_on' = 'skill') => {
    const lastHarness =
      [...steps].reverse().find((s) => s.stepType === 'skill')?.harness ??
      saved?.harness ??
      'claude';
    setSteps((prev) => [...prev, makeStepDraft(lastHarness, '', '', '', stepType)]);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || !configSnap) return;
    if (!validFlowName(name)) {
      setError('Enter a single-line flow name (up to 120 characters).');
      return;
    }
    const stepErr = validateStepDrafts(steps);
    if (stepErr) {
      setError(stepErr);
      return;
    }
    setError(null);
    setConflict(false);

    const nextConfig = buildNextAutopilotConfig({
      name,
      steps,
      initialFlow,
      existingConfig,
      evaluatorChoice,
    });
    const save = onSave({
      config: nextConfig,
      target: saveTarget,
      expectedBenriHash: configSnap.benriHash,
      expectedRepoHash: configSnap.repoHash,
    });
    const lastSkillHarness =
      [...steps].reverse().find((s) => s.stepType === 'skill')?.harness ??
      saved?.harness ??
      'claude';
    const res = await rememberAutopilotChoice(
      choiceKey,
      {
        harness: lastSkillHarness,
        evaluator: existingConfig ? evaluatorChoice : 'default',
      },
      save
    );
    if (res.ok) {
      onClose();
      return;
    }
    if (!dialog.current?.open) return;
    setError(res.error);
    setConflict(res.code === 'conflict' || res.code === 'drift');
  };

  return (
    <dialog
      ref={dialog}
      className="skill-picker autopilot-dialog"
      aria-labelledby={id}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <header className="skill-picker-head">
          <div>
            <h2 id={id}>{initialFlow ? 'Edit Autopilot flow' : 'New Autopilot flow'}</h2>
            <p>
              Define a deterministic sequence of skills. Each step runs in its own Benri agent and
              is verified by an output evaluator agent before advancing.
            </p>
          </div>
          <button type="button" className="btn btn-icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="field">
          <label htmlFor={`${id}-name`}>Flow name</label>
          <input
            id={`${id}-name`}
            type="text"
            maxLength={120}
            value={name}
            disabled={saving}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            placeholder="e.g. Implement & Verify"
            required
          />
        </div>

        <div className="field">
          <label htmlFor={`${id}-add-step`}>Steps (one per line, executed in order)</label>
          {catalogLoading && (
            <div className="skill-loading" role="status">
              <Loader2 size={14} className="spin" /> Loading project skills and harnesses…
            </div>
          )}
          {catalog && !catalog.ok && (
            <div className="skill-warn" role="alert">
              {catalog.error}
            </div>
          )}
          {catalog?.ok && catalog.skills.length === 0 && (
            <div className="skill-warn" role="status">
              No skills found under <code>.agents/skills/</code> in the root checkout.
            </div>
          )}

          <div className="autopilot-step-col-headers" aria-hidden="true">
            <span>#</span>
            <span>Type</span>
            <span>Harness</span>
            <span>Skill</span>
            <span>Arguments</span>
            <span>Expected output</span>
            <span />
          </div>

          <div className="autopilot-steps-list">
            {steps.map((step, index) => (
              <StepRowEditor
                key={step.key}
                step={step}
                index={index}
                total={steps.length}
                catalog={catalog}
                disabled={saving}
                onChange={(patch) => updateStep(index, patch)}
                onMove={(delta) => moveStep(index, delta)}
                onRemove={() => removeStep(index)}
              />
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              id={`${id}-add-step`}
              type="button"
              className="btn btn-sm"
              disabled={saving || steps.length >= 50}
              onClick={() => addStep('skill')}
            >
              <Plus size={13} /> Add skill step
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving || steps.length >= 50}
              onClick={() => addStep('depend_on')}
            >
              <Link2 size={13} /> Add depend on
            </button>
          </div>
        </div>

        <EvaluatorField
          id={id}
          saving={saving}
          projectEvalHarness={existingConfig?.evaluator.harness}
          evaluatorChoice={evaluatorChoice}
          onChoiceChange={setEvaluatorChoice}
        />

        <SaveTargetField
          configSnap={configSnap}
          saveTarget={saveTarget}
          saving={saving}
          onTargetChange={setSaveTarget}
        />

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

        <footer className="skill-picker-foot">
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving || !configSnap}>
            {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
            {saving ? 'Saving…' : 'Save flow'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
