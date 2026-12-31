import { ChevronDown, CircleAlert, Plus, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { AutopilotEvaluatorConfig, AutopilotStep } from '../../shared/autopilot';
import { agentLabel } from './autopilot-agent-label';
import { runsAgent, type StepDraft } from './autopilot-flow-draft';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  steps: StepDraft[];
  selected: string;
  invalid?: string;
  disabled: boolean;
  evaluator?: AutopilotEvaluatorConfig;
  envLoading: boolean;
  envFailed: boolean;
  envCount: number;
  onSelect: (key: string) => void;
  onAdd: (type: AutopilotStep['type']) => void;
}

function title(step: StepDraft) {
  if (step.stepType === 'depend_on') return step.label.trim() || 'Depend on workspace';
  if (step.stepType === 'code_review') return 'Code review';
  return step.skill || 'Choose a skill';
}

function subtitle(step: StepDraft) {
  if (step.stepType === 'depend_on') return step.workspace || 'GoMind dependencies';
  if (step.stepType === 'code_review' && !runsAgent(step)) return 'Review only · TypeSafe Jev';
  return agentLabel(step);
}

export function AutopilotFlowNav({
  steps,
  selected,
  invalid,
  disabled,
  evaluator,
  envLoading,
  envFailed,
  envCount,
  onSelect,
  onAdd,
}: Props) {
  const active = useRef<HTMLButtonElement>(null);
  const position = steps.findIndex((item) => item.key === selected);
  useEffect(() => {
    if (position >= 0) active.current?.scrollIntoView({ block: 'nearest' });
  }, [position]);
  return (
    <nav className="flow-nav" aria-label="Flow configuration">
      <div className="flow-nav-head">
        <h3>
          Steps <span>{steps.length}</span>
        </h3>
        <div className="flow-add">
          <Plus size={14} /> Add step <ChevronDown size={13} />
          <select
            aria-label="Add step"
            value=""
            disabled={disabled || steps.length >= 50}
            onChange={(event) => onAdd(event.target.value as AutopilotStep['type'])}
          >
            <option value="" disabled>
              Add step
            </option>
            <option value="skill">Skill</option>
            <option value="code_review">Code review</option>
            <option value="depend_on">Depend on</option>
          </select>
        </div>
      </div>
      <ol className="flow-order">
        {steps.map((step, index) => (
          <li key={step.key}>
            <button
              type="button"
              className="flow-nav-item"
              aria-current={selected === step.key ? 'step' : undefined}
              ref={selected === step.key ? active : undefined}
              onClick={() => onSelect(step.key)}
              title={`${title(step)} · ${subtitle(step)}`}
            >
              <span className="autopilot-step-num">{index + 1}</span>
              <span className="flow-nav-text">
                <strong>{title(step)}</strong>
                <span>
                  {runsAgent(step) && <ProviderIcon provider={step.harness} />}
                  {subtitle(step)}
                </span>
              </span>
              {invalid === step.key && (
                <CircleAlert className="flow-error" size={15} aria-label="Needs attention" />
              )}
            </button>
          </li>
        ))}
      </ol>
      <div className="flow-nav-settings">
        {evaluator && (
          <button
            type="button"
            className="flow-nav-item"
            aria-current={selected === 'evaluator' || undefined}
            title={
              evaluator.recoveryAttempts
                ? `${agentLabel(evaluator)} · Recovery ${evaluator.recoveryAttempts}×`
                : agentLabel(evaluator)
            }
            onClick={() => onSelect('evaluator')}
          >
            <ShieldCheck size={16} />
            <span className="flow-nav-text">
              <strong>Output evaluator</strong>
              <span>
                {agentLabel(evaluator)}
                {evaluator.recoveryAttempts ? ` · Recovery ${evaluator.recoveryAttempts}×` : ''}
              </span>
            </span>
          </button>
        )}
        <button
          type="button"
          className="flow-nav-item"
          aria-current={selected === 'env' || undefined}
          onClick={() => onSelect('env')}
        >
          {envFailed ? <CircleAlert size={16} /> : <SlidersHorizontal size={16} />} Environment{' '}
          <span className="flow-env-count">
            {envLoading ? 'Loading…' : envFailed ? 'Unavailable' : envCount}
          </span>
        </button>
      </div>
    </nav>
  );
}
