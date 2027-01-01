import type { ProviderKind } from './types';

// Validate saved settings and untrusted input. Only the harness supplies picker options.
const EFFORTS = {
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
} as const;

export type ReasoningEffort = (typeof EFFORTS)[ProviderKind][number];

/** An omitted field follows the CLI configuration of the account selected at launch. */
export interface AutopilotModelSettings {
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface ProviderModelChoice {
  model: string;
  resolvedModel?: string;
  efforts: ReasoningEffort[];
  isDefault?: boolean;
  defaultEffort?: ReasoningEffort;
}

export function providerEfforts(
  choices: readonly ProviderModelChoice[] | null | undefined,
  model?: string
) {
  if (!choices) return choices;
  const choice =
    model === undefined
      ? choices.find((item) => item.isDefault)
      : (choices.find((item) => item.model === model) ??
        choices.find((item) => item.resolvedModel === model));
  return choice?.efforts ?? null;
}

export function isReasoningEffort(
  provider: ProviderKind,
  value: unknown
): value is ReasoningEffort {
  return EFFORTS[provider].some((item) => item === value);
}

export function validModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+[\]-]{0,127}$/.test(value);
}

export function modelSettings({
  model,
  reasoningEffort,
}: AutopilotModelSettings): AutopilotModelSettings {
  return {
    ...(model && { model }),
    ...(reasoningEffort && { reasoningEffort }),
  };
}

export function hasModelSettings(settings: AutopilotModelSettings): boolean {
  return Boolean(settings.model || settings.reasoningEffort);
}
