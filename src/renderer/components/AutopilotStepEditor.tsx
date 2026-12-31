import { ArrowDown, ArrowUp, Link2, Loader2, Trash2 } from 'lucide-react';
import { useId } from 'react';
import type { AutopilotCatalogResult, AutopilotStep } from '../../shared/autopilot';
import type { CodexModelChoice } from '../../shared/autopilot-model';
import { AutopilotAgentFields } from './AutopilotAgentFields';
import { type FlowIssue, runsAgent, type StepDraft } from './autopilot-flow-draft';
import { ReviewRoundField } from './ReviewRoundField';

interface Fields {
  step: StepDraft;
  index: number;
  disabled: boolean;
  issue?: FlowIssue;
  onChange: (patch: Partial<StepDraft>) => void;
}
interface Props extends Fields {
  flowSteps: AutopilotStep[];
  catalog: AutopilotCatalogResult | null;
  codexModels: CodexModelChoice[] | null | undefined;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

function SkillFields({
  step,
  index,
  catalog,
  disabled,
  issue,
  onChange,
}: Fields & Pick<Props, 'catalog'>) {
  const skills = catalog?.skills ?? [];
  const known = skills.some((item) => item.name === step.skill);
  const label = `Step ${index + 1}`;
  const id = useId();
  const validation = (field: string) =>
    issue?.field === field ? { 'aria-invalid': true, 'aria-describedby': id } : {};
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-skill`}>Skill</label>
        <select
          id={`${id}-skill`}
          aria-label={`${label} skill`}
          disabled={disabled}
          value={step.skill}
          onChange={(e) => onChange({ skill: e.target.value })}
          required
          {...validation('skill')}
        >
          <option value="" disabled>
            Choose skill…
          </option>
          {step.skill && !known && (
            <option value={step.skill}>
              {step.skill}
              {catalog?.ok ? ' (missing in root)' : ''}
            </option>
          )}
          {skills.map((item) => (
            <option key={item.name} value={item.name} title={item.summary || item.name}>
              {item.name}
            </option>
          ))}
        </select>
        {issue?.field === 'skill' && (
          <span className="flow-error" id={id} role="alert">
            {issue.message}
          </span>
        )}
      </div>
      {!catalog && (
        <div className="skill-loading flow-full" role="status">
          <Loader2 size={14} className="spin" /> Loading project skills…
        </div>
      )}
      {catalog && !catalog.ok && (
        <div className="skill-warn flow-full" role="alert">
          {catalog.error}
        </div>
      )}
      {catalog?.ok && !skills.length && (
        <div className="skill-warn flow-full" role="status">
          No skills found under <code>.agents/skills/</code> in the root checkout.
        </div>
      )}
      <div className="field flow-full">
        <label htmlFor={`${id}-args`}>
          Arguments <span>Optional</span>
        </label>
        <input
          id={`${id}-args`}
          type="text"
          className="mono"
          aria-label={`${label} arguments`}
          disabled={disabled}
          maxLength={4096}
          value={step.arguments}
          {...validation('arguments')}
          onChange={(e) => onChange({ arguments: e.target.value })}
          placeholder="Arguments for this skill"
        />
        {issue?.field === 'arguments' && (
          <span className="flow-error" id={id} role="alert">
            {issue.message}
          </span>
        )}
      </div>
      <div className="field flow-full">
        <label htmlFor={`${id}-output`}>
          Expected output <span>Optional</span>
        </label>
        <textarea
          id={`${id}-output`}
          aria-label={`${label} expected output`}
          rows={3}
          disabled={disabled}
          maxLength={1000}
          value={step.expectedOutput}
          {...validation('output')}
          onChange={(e) => onChange({ expectedOutput: e.target.value.replace(/[\r\n]+/g, ' ') })}
          placeholder="What should the evaluator check before continuing?"
        />
        {issue?.field === 'output' && (
          <span className="flow-error" id={id} role="alert">
            {issue.message}
          </span>
        )}
      </div>
    </>
  );
}

function ReviewFields({
  step,
  index,
  disabled,
  issue,
  onChange,
  flowSteps,
}: Fields & Pick<Props, 'flowSteps'>) {
  const id = useId();
  const label = `Step ${index + 1}`;
  const fixing = step.autoFix !== false;
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-mode`}>Review mode</label>
        <select
          id={`${id}-mode`}
          aria-label={`${label} review mode`}
          value={fixing ? 'fix' : 'check'}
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
      </div>
      <div className={fixing ? 'field' : 'field flow-full'}>
        <label htmlFor={`${id}-branch`}>Base branch</label>
        <input
          id={`${id}-branch`}
          type="text"
          aria-label={`${label} base branch`}
          aria-invalid={issue?.field === 'branch'}
          aria-describedby={issue?.field === 'branch' ? id : undefined}
          placeholder="Default branch"
          maxLength={120}
          disabled={disabled}
          value={step.baseBranch ?? ''}
          onChange={(e) => onChange({ baseBranch: e.target.value })}
        />
        {issue?.field === 'branch' && (
          <span className="flow-error" id={id} role="alert">
            {issue.message}
          </span>
        )}
      </div>
      {fixing && (
        <>
          <div className="field">
            <label htmlFor={`${id}-limit`}>Edit limit</label>
            <select
              id={`${id}-limit`}
              aria-label={`${label} edit limit`}
              value={step.maxIterations ?? 2}
              disabled={disabled}
              onChange={(e) => onChange({ maxIterations: Number(e.target.value) })}
            >
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n} edit{n === 1 ? '' : 's'} per file
                </option>
              ))}
            </select>
          </div>
          <ReviewRoundField
            steps={flowSteps}
            index={index}
            disabled={disabled}
            onChange={(maxRounds) => onChange({ maxRounds })}
          />
        </>
      )}
      <div className="field-hint flow-full">
        Start with a clean branch. TypeSafe Jev scores matching files against your Code Rules using
        the server’s API key.
        {fixing && ' The selected agent fixes violations. Benri commits the changes locally.'}
      </div>
    </>
  );
}

function DependencyFields({ step, index, disabled, onChange, issue }: Fields) {
  const id = useId();
  const label = `Step ${index + 1}`;
  return (
    <>
      <div className="field">
        {step.workspace ? (
          <>
            <label htmlFor={`${id}-mode`}>Dependency</label>
            <select
              id={`${id}-mode`}
              aria-label={`${label} dependency mode`}
              disabled={disabled}
              value={step.workspace}
              onChange={(e) => onChange({ workspace: e.target.value })}
            >
              <option value="">Auto (from GoMind dependsOn)</option>
              <option value={step.workspace}>{step.workspace} (YAML override)</option>
            </select>
          </>
        ) : (
          <>
            <span className="field-label">Dependency</span>
            <span className="flow-dependency">
              <Link2 size={14} /> Auto from GoMind dependsOn
            </span>
          </>
        )}
      </div>
      <div className="field flow-full">
        <label htmlFor={`${id}-label`}>
          Label <span>Optional</span>
        </label>
        <input
          id={`${id}-label`}
          type="text"
          aria-label={`${label} dependency label`}
          disabled={disabled}
          maxLength={120}
          value={step.label}
          aria-invalid={Boolean(issue)}
          aria-describedby={issue ? id : undefined}
          onChange={(e) => onChange({ label: e.target.value })}
          placeholder="e.g. Base PR"
        />
        {issue && (
          <span className="flow-error" id={id} role="alert">
            {issue.message}
          </span>
        )}
        <span className="field-hint">
          Wait for the selected workspaces to finish before moving to the next step.
        </span>
      </div>
    </>
  );
}

export function AutopilotStepEditor(props: Props) {
  const {
    step,
    index,
    flowSteps,
    catalog,
    codexModels,
    disabled,
    issue,
    onChange,
    onMove,
    onRemove,
  } = props;
  const id = useId();
  const label = `Step ${index + 1}`;
  return (
    <>
      <div className="flow-step-head">
        <h3>
          {label} <span>of {flowSteps.length}</span>
        </h3>
        <div className="flow-step-actions">
          <button
            type="button"
            className="btn btn-icon"
            aria-label={`Move step ${index + 1} up`}
            title="Move up"
            disabled={disabled || index === 0}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={15} />
          </button>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={`Move step ${index + 1} down`}
            title="Move down"
            disabled={disabled || index === flowSteps.length - 1}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={15} />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-danger"
            aria-label={`Remove step ${index + 1}`}
            title="Remove step"
            disabled={disabled || flowSteps.length <= 1}
            onClick={onRemove}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      <div className="flow-fields flow-step-fields">
        <div className="field">
          <label htmlFor={id}>Step type</label>
          <select
            id={id}
            aria-label={`${label} type`}
            disabled={disabled}
            value={step.stepType}
            onChange={(e) => onChange({ stepType: e.target.value as AutopilotStep['type'] })}
          >
            <option value="skill">Skill</option>
            <option value="code_review">Code review</option>
            <option value="depend_on">Depend on</option>
          </select>
        </div>
        {step.stepType === 'depend_on' ? (
          <DependencyFields {...props} />
        ) : step.stepType === 'code_review' ? (
          <ReviewFields {...props} />
        ) : (
          <SkillFields {...props} />
        )}
      </div>
      {runsAgent(step) && (
        <section className="flow-agent">
          <h4>{step.stepType === 'code_review' ? 'Fix agent' : 'Step agent'}</h4>
          <AutopilotAgentFields
            label={label}
            agent={step}
            catalog={catalog}
            codexModels={codexModels}
            disabled={disabled}
            onChange={onChange}
            error={issue?.field === 'model' ? issue.message : undefined}
          />
        </section>
      )}
    </>
  );
}
