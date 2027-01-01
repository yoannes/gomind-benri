import type { ProviderKind } from './types';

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

export interface CodexModelChoice {
  model: string;
  efforts: ReasoningEffort[];
  isDefault?: boolean;
  defaultEffort?: ReasoningEffort;
}

export function providerEfforts(
  provider: ProviderKind,
  model?: string,
  choices?: readonly CodexModelChoice[] | null
): readonly ReasoningEffort[] {
  const levels: readonly ReasoningEffort[] = EFFORTS[provider];
  if (provider !== 'codex' || !choices?.length) return levels;
  if (model === undefined)
    return levels.filter((level) => choices.some((item) => item.efforts.includes(level)));
  return choices.find((item) => item.model === model)?.efforts ?? levels;
}

export function isReasoningEffort(
  provider: ProviderKind,
  value: unknown
): value is ReasoningEffort {
  return providerEfforts(provider).some((item) => item === value);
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
