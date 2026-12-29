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
  reviewRoundError,
  slugifyFlowId,
  validateAutopilotEnvEntries,
  validExpectedOutput,
  validFlowName,
} from '../../shared/autopilot';
import { isSkillName, validSkillArguments } from '../../shared/skills';
import { PROVIDER_KINDS, type ProviderKind, providerLabel } from '../../shared/types';
import { readAutopilotChoice, rememberAutopilotChoice } from '../workspace-preferences';
import { AutopilotEnvEditor } from './AutopilotEnvEditor';
import { type EnvDraft, envDraftsToWriteEntries, snapshotToEnvDrafts } from './autopilot-env-draft';
import { ReviewRoundField } from './ReviewRoundField';
import './autopilot.css';

interface StepDraft {
  key: string;
  stepType: AutopilotStep['type'];
  harness: ProviderKind;
  skill: string;
  arguments: string;
  expectedOutput: string;
  workspace: string;
  label: string;
  autoFix?: boolean;
  maxIterations?: number;
  maxRounds?: number;
  baseBranch?: string;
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
  stepType: AutopilotStep['type'] = 'skill',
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
      : step.type === 'code_review'
        ? {
            ...makeStepDraft(step.harness, '', '', '', 'code_review'),
            autoFix: step.autoFix,
            maxIterations: step.maxIterations,
            maxRounds: step.maxRounds,
            baseBranch: step.baseBranch,
          }
        : makeStepDraft(step.harness, step.skill, step.arguments ?? '', step.expectedOutput ?? '')
  );
}

function defaultSaveTarget(configSnap: AutopilotConfigSnapshot | null): AutopilotSaveTarget {
  if (configSnap?.source !== 'none') return 'auto';
  return configSnap.repoRoot ? 'repo' : 'benri';
}

function draftToStep(step: StepDraft): AutopilotStep {
  if (step.stepType === 'code_review') {
    const baseBranch = step.baseBranch?.trim();
    return {
      type: 'code_review',
      harness: step.harness,
      ...(step.autoFix !== undefined && { autoFix: step.autoFix }),
      ...(step.maxIterations !== undefined && { maxIterations: step.maxIterations }),
      ...(step.maxRounds !== undefined && { maxRounds: step.maxRounds }),
      ...(baseBranch && { baseBranch }),
    };
  }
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
  if (configSnap.source === 'repo') {
    return `Updates: ${configSnap.repoPath ?? 'benri.yaml'} (root workspace)`;
  }
  if (configSnap.source === 'benri') {
    return 'Updates: Saved in Benri (project benri.yaml)';
  }
  return target === 'benri'
    ? 'Creates: Saved in Benri (project benri.yaml)'
    : `Creates: ${configSnap.repoPath ?? 'benri.yaml'} (root workspace)`;
}

function validateStepDraft(step: StepDraft, number: number): string | null {
  if (step.stepType === 'depend_on') {
    return step.label.trim() && !validFlowName(step.label)
      ? `Step ${number} label must be a single line (max 120 characters).`
      : null;
  }
  if (step.stepType === 'code_review') return null;
  if (!isSkillName(step.skill.trim())) return `Select a skill for step ${number}.`;
  if (!validSkillArguments(step.arguments)) {
    return `Step ${number} arguments must be a single line (max 4096 characters).`;
  }
  if (!validExpectedOutput(step.expectedOutput)) {
    return `Step ${number} expected output must be a single line (max 1000 characters).`;
  }
  return null;
}

function validateFlowForm(name: string, steps: StepDraft[]): string | null {
  if (!validFlowName(name)) {
    return 'Enter a single-line flow name (up to 120 characters).';
  }
  return validateStepDrafts(steps);
}

function lastWorkHarness(steps: StepDraft[], fallback?: ProviderKind): ProviderKind {
  return (
    [...steps].reverse().find((s) => s.stepType !== 'depend_on')?.harness ?? fallback ?? 'claude'
  );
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

function validateStepDrafts(steps: StepDraft[]): string | null {
  if (steps.length === 0) return 'Add at least one step.';
  const flowSteps = steps.map(draftToStep);
  for (let i = 0; i < steps.length; i += 1) {
    const error = validateStepDraft(steps[i], i + 1);
    if (error) return error;
    const roundError = reviewRoundError(flowSteps, i);
    if (roundError) return `Step ${i + 1}. ${roundError}`;
  }
  return null;
}

interface StepRowProps {
  step: StepDraft;
  index: number;
  flowSteps: AutopilotStep[];
  catalog: AutopilotCatalogResult | null;
  disabled: boolean;
  onChange: (patch: Partial<StepDraft>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

function AgentStepFields({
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
        disabled={disabled || (step.stepType === 'code_review' && step.autoFix === false)}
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
      {step.stepType === 'code_review' ? (
        <>
          <select
            aria-label={`Step ${index + 1} review mode`}
            value={step.autoFix === false ? 'check' : 'fix'}
            disabled={disabled}
            onChange={(e) =>
              onChange(
                e.target.value === 'fix'
                  ? { autoFix: true }
                  : { autoFix: false, maxRounds: undefined }
              )
            }
          >
            <option value="fix">Fix and commit</option>
            <option value="check">Review only</option>
          </select>
          <input
            type="text"
            aria-label={`Step ${index + 1} base branch`}
            placeholder="Default branch"
            title="Base branch (defaults to origin’s default branch)"
            maxLength={120}
            disabled={disabled}
            value={step.baseBranch ?? ''}
            onChange={(e) => onChange({ baseBranch: e.target.value })}
          />
          <select
            className="autopilot-step-outcome"
            aria-label={`Step ${index + 1} edit limit`}
            value={step.maxIterations ?? 2}
            disabled={disabled || step.autoFix === false}
            onChange={(e) => onChange({ maxIterations: Number(e.target.value) })}
          >
            {[1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n} edit{n === 1 ? '' : 's'} per file
              </option>
            ))}
          </select>
        </>
      ) : (
        <>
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
            className="autopilot-step-outcome"
            aria-label={`Step ${index + 1} expected output`}
            disabled={disabled}
            maxLength={1000}
            value={step.expectedOutput}
            onChange={(e) => onChange({ expectedOutput: e.target.value })}
            placeholder="Expected output (optional)"
          />
        </>
      )}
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
  flowSteps,
  catalog,
  disabled,
  onChange,
  onMove,
  onRemove,
}: StepRowProps) {
  const total = flowSteps.length;
  return (
    <div className="autopilot-step-row">
      <span className="autopilot-step-num">{index + 1}</span>
      <select
        aria-label={`Step ${index + 1} type`}
        disabled={disabled}
        value={step.stepType}
        onChange={(e) => onChange({ stepType: e.target.value as AutopilotStep['type'] })}
      >
        <option value="skill">Skill</option>
        <option value="code_review">Code review</option>
        <option value="depend_on">Depend on</option>
      </select>
      {step.stepType === 'depend_on' ? (
        <DependOnStepFields step={step} index={index} disabled={disabled} onChange={onChange} />
      ) : (
        <AgentStepFields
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
      {step.stepType === 'code_review' && step.autoFix !== false && (
        <ReviewRoundField
          steps={flowSteps}
          index={index}
          disabled={disabled}
          onChange={(maxRounds) => onChange({ maxRounds })}
        />
      )}
    </div>
  );
}

function StepHeaders({ steps }: { steps: StepDraft[] }) {
  const review = steps.some((s) => s.stepType === 'code_review');
  const mixed = review && steps.some((s) => s.stepType === 'skill');
  const labels = mixed
    ? ['Skill or mode', 'Args or base', 'Output or edit limit']
    : review
      ? ['Mode', 'Base branch', 'Edit limit']
      : ['Skill', 'Arguments', 'Expected output'];
  return (
    <div className="autopilot-step-col-headers" aria-hidden="true">
      <span>#</span>
      <span>Type</span>
      <span>{review && !mixed ? 'Editor' : 'Harness'}</span>
      {labels.map((label) => (
        <span key={label}>{label}</span>
      ))}
      <span />
    </div>
  );
}

function CatalogNotice({
  catalog,
  loading,
  steps,
}: {
  catalog: AutopilotCatalogResult | null;
  loading: boolean;
  steps: StepDraft[];
}) {
  if (!steps.some((s) => s.stepType === 'skill')) return null;
  if (loading)
    return (
      <div className="skill-loading" role="status">
        <Loader2 size={14} className="spin" /> Loading project skills and harnesses…
      </div>
    );
  if (!catalog?.ok)
    return (
      <div className="skill-warn" role="alert">
        {catalog?.error}
      </div>
    );
  if (catalog.skills.length) return null;
  return (
    <div className="skill-warn" role="status">
      No skills found under <code>.agents/skills/</code> in the root checkout.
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

  const addStep = (stepType: AutopilotStep['type'] = 'skill') => {
    setSteps((prev) => [
      ...prev,
      makeStepDraft(lastWorkHarness(steps, saved?.harness), '', '', '', stepType),
    ]);
  };

  const saveRelayEnvIfDirty = async (): Promise<boolean> => {
    if (!envDirty || !envCanEdit) return true;
    setEnvSaving(true);
    const result = await persistRelayEnv(projectId, envRows);
    setEnvSaving(false);
    if (!dialog.current?.open) return false;
    if (!result.ok) {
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
    const formErr = validateFlowForm(name, steps);
    if (formErr) {
      setError(formErr);
      return;
    }
    setError(null);
    setConflict(false);
    if (!(await saveRelayEnvIfDirty())) return;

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
    const res = await rememberAutopilotChoice(
      choiceKey,
      {
        harness: lastWorkHarness(steps, saved?.harness),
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
    setConflict(res.code === 'conflict');
  };

  const flowSteps = steps.map(draftToStep);
  return (
    <dialog
      ref={dialog}
      className="skill-picker autopilot-dialog"
      aria-labelledby={id}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <header className="skill-picker-head">
          <div>
            <h2 id={id}>{initialFlow ? 'Edit Autopilot flow' : 'New Autopilot flow'}</h2>
            <p>
              Steps run in order. The evaluator checks skill outputs. Benri coordinates code review
              using the project's Code Rules.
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
            disabled={busy}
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
          <CatalogNotice catalog={catalog} loading={catalogLoading} steps={steps} />
          <StepHeaders steps={steps} />

          <div className="autopilot-steps-list">
            {steps.map((step, index) => (
              <StepRowEditor
                key={step.key}
                step={step}
                index={index}
                flowSteps={flowSteps}
                catalog={catalog}
                disabled={busy}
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
              disabled={busy || steps.length >= 50}
              onClick={() => addStep('skill')}
            >
              <Plus size={13} /> Add skill step
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || steps.length >= 50}
              onClick={() => addStep('code_review')}
            >
              <Plus size={13} /> Add code review
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || steps.length >= 50}
              onClick={() => addStep('depend_on')}
            >
              <Link2 size={13} /> Add depend on
            </button>
          </div>
        </div>

        {steps.some((s) => s.stepType === 'code_review') && (
          <div className="autopilot-chain-sub">
            Code review sends matching files and rules to TypeSafe Jev using the server’s API key.
            Start with a clean branch. Automatic fixes are committed locally.
          </div>
        )}
        {steps.some((s) => s.stepType === 'skill') && (
          <EvaluatorField
            id={id}
            saving={busy}
            projectEvalHarness={existingConfig?.evaluator.harness}
            evaluatorChoice={evaluatorChoice}
            onChoiceChange={setEvaluatorChoice}
          />
        )}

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
            setError(null);
          }}
        />

        <SaveTargetField
          configSnap={configSnap}
          saveTarget={saveTarget}
          saving={busy}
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
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !configSnap}>
            {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
            {busy ? 'Saving…' : 'Save flow'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
