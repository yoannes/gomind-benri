import {
  type AutopilotAgentConfig,
  type AutopilotConfig,
  type AutopilotEvaluatorConfig,
  type AutopilotFlow,
  type AutopilotStep,
  reviewRoundError,
  slugifyFlowId,
  validExpectedOutput,
  validFlowName,
  validReviewBaseBranch,
} from '../../shared/autopilot';
import { hasModelSettings, modelSettings, validModelId } from '../../shared/autopilot-model';
import { isSkillName, validSkillArguments } from '../../shared/skills';
import type { ProviderKind } from '../../shared/types';

export interface StepDraft extends AutopilotAgentConfig {
  key: string;
  stepType: AutopilotStep['type'];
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

export function makeStepDraft(
  harness: ProviderKind = 'claude',
  stepType: AutopilotStep['type'] = 'skill'
): StepDraft {
  return {
    key: crypto.randomUUID(),
    stepType,
    harness,
    skill: '',
    arguments: '',
    expectedOutput: '',
    workspace: '',
    label: '',
  };
}

export function initialSteps(flow: AutopilotFlow | null, harness?: ProviderKind): StepDraft[] {
  if (!flow?.steps.length) return [makeStepDraft(harness)];
  return flow.steps.map(({ type, ...fields }) => ({
    ...makeStepDraft(harness, type),
    ...fields,
  }));
}

export function lastWorkHarness(steps: StepDraft[], fallback?: ProviderKind): ProviderKind {
  return (
    [...steps].reverse().find((s) => s.stepType !== 'depend_on')?.harness ?? fallback ?? 'claude'
  );
}

export function runsAgent(step: StepDraft): boolean {
  return step.stepType === 'skill' || (step.stepType === 'code_review' && step.autoFix !== false);
}

export function draftToStep(step: StepDraft): AutopilotStep {
  if (step.stepType === 'depend_on') {
    const workspace = step.workspace.trim();
    const label = step.label.trim();
    return {
      type: 'depend_on',
      ...(workspace && { workspace }),
      ...(label && { label }),
    };
  }
  if (step.stepType === 'code_review') {
    const baseBranch = step.baseBranch?.trim();
    return {
      type: 'code_review',
      harness: step.harness,
      ...(runsAgent(step) && modelSettings(step)),
      ...(step.autoFix !== undefined && { autoFix: step.autoFix }),
      ...(step.maxIterations !== undefined && { maxIterations: step.maxIterations }),
      ...(step.maxRounds !== undefined && { maxRounds: step.maxRounds }),
      ...(baseBranch && { baseBranch }),
    };
  }
  return {
    type: 'skill',
    harness: step.harness,
    ...modelSettings(step),
    skill: step.skill.trim(),
    ...(step.arguments.trim() && { arguments: step.arguments.trim() }),
    ...(step.expectedOutput.trim() && { expectedOutput: step.expectedOutput.trim() }),
  };
}

export function buildNextAutopilotConfig(params: {
  name: string;
  steps: AutopilotStep[];
  initialFlow: AutopilotFlow | null;
  existingConfig: AutopilotConfig | null;
  evaluator?: AutopilotEvaluatorConfig;
}): AutopilotConfig {
  const prevFlows = params.existingConfig?.flows ?? [];
  const flowId =
    params.initialFlow?.id ??
    slugifyFlowId(
      params.name,
      prevFlows.map((f) => f.id)
    );
  const evaluator = params.evaluator;
  // The first flow establishes the project harness. Explicit model and recovery choices stay local to the flow.
  const projectEvaluator = params.existingConfig?.evaluator ?? {
    harness: evaluator?.harness ?? 'claude',
  };
  const hasExplicitEvaluator = Boolean(
    evaluator &&
      (params.existingConfig ||
        hasModelSettings(evaluator) ||
        evaluator.recoveryAttempts !== undefined)
  );
  const nextFlow: AutopilotFlow = {
    id: flowId,
    name: params.name.trim(),
    ...(hasExplicitEvaluator &&
      evaluator && {
        evaluator: {
          harness: evaluator.harness,
          ...modelSettings(evaluator),
          ...(evaluator.recoveryAttempts !== undefined && {
            recoveryAttempts: evaluator.recoveryAttempts,
          }),
        },
      }),
    steps: params.steps,
  };
  return {
    ...params.existingConfig,
    evaluator: projectEvaluator,
    flows: params.initialFlow
      ? prevFlows.map((item) => (item.id === flowId ? nextFlow : item))
      : [...prevFlows, nextFlow],
  };
}

export interface FlowIssue {
  target: string;
  field: string;
  message: string;
}

function modelIssue(target: string, agent: AutopilotAgentConfig): FlowIssue | null {
  if (agent.model === undefined || validModelId(agent.model)) return null;
  return {
    target,
    field: 'model',
    message:
      'Enter a model ID starting with a letter or number, without spaces, or choose Provider default.',
  };
}

function stepIssue(step: StepDraft, steps: AutopilotStep[], index: number): FlowIssue | null {
  const invalid = (field: string, message: string) => ({ target: step.key, field, message });
  if (step.stepType === 'depend_on') {
    return step.label.trim() && !validFlowName(step.label)
      ? invalid('label', 'Enter a single-line label of up to 120 characters.')
      : null;
  }
  if (step.stepType === 'skill') {
    if (!isSkillName(step.skill.trim())) return invalid('skill', 'Select a skill.');
    if (!validSkillArguments(step.arguments))
      return invalid('arguments', 'Use one line of up to 4096 characters.');
    if (!validExpectedOutput(step.expectedOutput))
      return invalid('output', 'Use up to 1000 characters without control characters.');
  }
  const base = step.baseBranch?.trim();
  if (step.stepType === 'code_review' && base && !validReviewBaseBranch(base))
    return invalid('branch', 'Enter a valid base branch or leave the field blank.');
  const error = reviewRoundError(steps, index);
  if (error) return invalid('rounds', error);
  return runsAgent(step) ? modelIssue(step.key, step) : null;
}

export function validateFlowForm(
  name: string,
  drafts: StepDraft[],
  steps: AutopilotStep[],
  evaluator?: AutopilotEvaluatorConfig
): FlowIssue | null {
  if (!validFlowName(name))
    return {
      target: 'name',
      field: 'name',
      message: 'Enter a single-line flow name of up to 120 characters.',
    };
  for (const [index, step] of drafts.entries()) {
    const error = stepIssue(step, steps, index);
    if (error) return error;
  }
  return evaluator && drafts.some(runsAgent) ? modelIssue('evaluator', evaluator) : null;
}
