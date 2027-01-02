import { RotateCcw } from 'lucide-react';
import type { AutopilotRunInfo, AutopilotStepRun } from '../../shared/autopilot';
import type { AgentInfo } from '../../shared/types';
import { findStepAgent } from './step-followup';

interface Props {
  run: AutopilotRunInfo;
  step: AutopilotStepRun;
  workspaceAgents: AgentInfo[];
  disabled: boolean;
  onRetry: (verification: AutopilotStepRun) => void;
}

export function RetryVerificationButton({ run, step, workspaceAgents, disabled, onRetry }: Props) {
  // The saved review round identifies verification even for older runs.
  // Never replay an intervening skill or infer the target from failure text.
  if (run.archived || step.stepType !== 'skill') return null;
  const review = run.steps[step.index - 2];
  const verification = run.steps[step.index - 1];
  if (
    review?.stepType !== 'code_review' ||
    !review.reviewRound ||
    review.state !== 'passed' ||
    verification?.stepType !== 'skill' ||
    verification.index !== step.index - 1 ||
    verification.state !== 'passed'
  ) {
    return null;
  }
  const working = findStepAgent(verification, workspaceAgents)?.state === 'working';
  return (
    <button
      type="button"
      className="btn btn-sm"
      disabled={disabled || working}
      title={
        working
          ? 'Wait for the verification agent to finish'
          : 'Rerun verification on the reviewed commit, then continue this run'
      }
      onClick={() => onRetry(verification)}
    >
      <RotateCcw size={12} /> Retry from Step {verification.index + 1} (verification)
    </button>
  );
}
