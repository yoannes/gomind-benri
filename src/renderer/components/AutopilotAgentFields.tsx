import { useEffect, useId, useRef, useState } from 'react';
import type { AutopilotAgentConfig, AutopilotCatalogResult } from '../../shared/autopilot';
import {
  isReasoningEffort,
  type ProviderModelChoice,
  providerEfforts,
} from '../../shared/autopilot-model';
import { PROVIDER_KINDS, type ProviderKind, providerLabel } from '../../shared/types';
import { effortLabel } from './autopilot-agent-label';
import { ProviderIcon } from './ProviderIcon';

interface Props {
  label: string;
  agent: AutopilotAgentConfig;
  projectDefault?: ProviderKind;
  inherited?: boolean;
  catalog: AutopilotCatalogResult | null;
  models: ProviderModelChoice[] | null | undefined;
  disabled: boolean;
  error?: string;
  onChange: (agent: AutopilotAgentConfig) => void;
  onInherit?: () => void;
}

function modelOptions(provider: ProviderKind, models: Props['models']): string[] {
  if (provider === 'antigravity') return [];
  if (provider === 'claude' && !models?.length) return ['sonnet', 'opus', 'haiku', 'fable'];
  return models?.map((choice) => choice.model).filter((id) => id !== 'default') ?? [];
}

function codexHint(
  { model, reasoningEffort }: AutopilotAgentConfig,
  codex: Props['models']
): string | undefined {
  const choice = codex?.find((item) =>
    model === undefined ? item.isDefault : item.model === model
  );
  if (!choice) return;
  const effort = !reasoningEffort && choice.defaultEffort ? effortLabel(choice.defaultEffort) : '';
  if (model === undefined) {
    const name = effort ? `${choice.model} with ${effort} effort` : choice.model;
    return `Codex lists ${name} as the default. Account or project settings can override it.`;
  }
  if (effort)
    return `Codex lists ${effort} effort for this model. Account or project settings can override it.`;
}

function modelHint(agent: AutopilotAgentConfig, models: Props['models']): string {
  if (models === undefined) return 'Loading effort levels…';
  const levels = providerEfforts(models, agent.model);
  if (!levels) return 'Effort levels unavailable. Use the provider default or check the model ID.';
  if (!levels.length) return 'This model has no adjustable effort.';
  if (agent.harness === 'antigravity')
    return 'Use the default or enter an ID from agy models on the project server.';
  const hint = agent.harness === 'codex' ? codexHint(agent, models) : undefined;
  return (
    hint ??
    (agent.model && agent.reasoningEffort ? '' : 'Defaults follow the account selected at launch.')
  );
}

function ProviderField({
  label,
  harness,
  catalog,
  projectDefault,
  inherited,
  disabled,
  onChange,
  onInherit,
}: Pick<
  Props,
  'label' | 'catalog' | 'projectDefault' | 'inherited' | 'disabled' | 'onChange' | 'onInherit'
> & { harness: ProviderKind }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={`${id}-agent`}>
        <ProviderIcon provider={harness} /> Provider
      </label>
      <select
        id={`${id}-agent`}
        aria-label={label === 'Evaluator' ? 'Output evaluator agent' : `${label} harness`}
        value={inherited && projectDefault ? 'default' : harness}
        disabled={disabled}
        onChange={(event) => {
          const provider = PROVIDER_KINDS.find((kind) => kind === event.target.value);
          if (!provider) onInherit?.();
          else if (provider !== harness || inherited)
            onChange({ harness: provider, model: undefined, reasoningEffort: undefined });
        }}
      >
        {projectDefault && (
          <option value="default">Project default ({providerLabel(projectDefault)})</option>
        )}
        {PROVIDER_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {providerLabel(kind)}
            {catalog?.ok && !catalog.harnesses.includes(kind) ? ' (not installed)' : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

export function AutopilotAgentFields({
  label,
  agent,
  projectDefault,
  inherited,
  catalog,
  models,
  disabled,
  error,
  onChange,
  onInherit,
}: Props) {
  const id = useId();
  const { harness, model, reasoningEffort } = agent;
  const [manual, setManual] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const options = modelOptions(harness, models);
  const custom = manual || (model !== undefined && !options.includes(model));
  const levels = providerEfforts(models, model);
  const unavailable = reasoningEffort && !levels?.includes(reasoningEffort);

  useEffect(() => {
    if (manual) input.current?.focus();
  }, [manual]);

  function selectModel(value: string) {
    const next = value === ':manual' ? '' : value || undefined;
    const supported = providerEfforts(models, next);
    setManual(value === ':manual');
    onChange({
      harness,
      model: next,
      reasoningEffort:
        reasoningEffort && !supported?.includes(reasoningEffort) ? undefined : reasoningEffort,
    });
  }

  return (
    <div className="flow-agent-fields">
      <div className="flow-fields">
        <ProviderField
          label={label}
          harness={harness}
          catalog={catalog}
          projectDefault={projectDefault}
          inherited={inherited}
          disabled={disabled}
          onChange={(agent) => {
            setManual(false);
            onChange(agent);
          }}
          onInherit={() => {
            setManual(false);
            onInherit?.();
          }}
        />
        <div className="field">
          <label htmlFor={`${id}-model`}>Model</label>
          <select
            id={`${id}-model`}
            aria-label={`${label} model`}
            value={custom ? ':manual' : (model ?? '')}
            disabled={disabled}
            onChange={(event) => selectModel(event.target.value)}
          >
            <option value="">Provider default</option>
            {options.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
            <option value=":manual">Custom ID…</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-effort`}>Reasoning effort</label>
          <select
            id={`${id}-effort`}
            aria-label={`${label} reasoning effort`}
            value={reasoningEffort ?? ''}
            disabled={disabled || levels === undefined || (!levels?.length && !reasoningEffort)}
            onChange={(event) => {
              const level = event.target.value;
              onChange({
                harness,
                model,
                reasoningEffort:
                  isReasoningEffort(harness, level) && levels?.includes(level) ? level : undefined,
              });
            }}
          >
            <option value="">{levels === undefined ? 'Loading…' : 'Provider default'}</option>
            {unavailable && (
              <option disabled value={reasoningEffort}>
                {effortLabel(reasoningEffort)}
                {levels !== undefined && ' (unlisted)'}
              </option>
            )}
            {levels?.map((level) => (
              <option key={level} value={level}>
                {effortLabel(level)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {custom && (
        <div className="field">
          <label htmlFor={`${id}-custom`}>Model ID</label>
          <input
            type="text"
            ref={input}
            className="mono"
            maxLength={128}
            disabled={disabled}
            id={`${id}-custom`}
            aria-label={`${label} model ID`}
            value={model ?? ''}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${id}-error` : undefined}
            spellCheck={false}
            autoComplete="off"
            placeholder="Enter an exact model ID"
            onChange={(event) => {
              setManual(true);
              onChange({ harness, model: event.target.value, reasoningEffort: undefined });
            }}
          />
          {error && (
            <span id={`${id}-error`} className="flow-error" role="alert">
              {error}
            </span>
          )}
        </div>
      )}
      <span className="field-hint" role="status">
        {modelHint(agent, models)}
      </span>
    </div>
  );
}
