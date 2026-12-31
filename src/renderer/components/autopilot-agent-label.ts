import type { AutopilotAgentConfig } from '../../shared/autopilot';
import type { AutopilotModelSettings, ReasoningEffort } from '../../shared/autopilot-model';
import { providerLabel } from '../../shared/types';

export function effortLabel(level: ReasoningEffort): string {
  if (level === 'xhigh') return 'Extra high';
  return level[0].toUpperCase() + level.slice(1);
}

export function modelSummary(settings: AutopilotModelSettings): string {
  const effort = settings.reasoningEffort;
  return [settings.model, effort && `${effortLabel(effort)} effort`].filter(Boolean).join(' · ');
}

export function agentLabel(agent: AutopilotAgentConfig): string {
  return [providerLabel(agent.harness), modelSummary(agent)].filter(Boolean).join(' · ');
}
