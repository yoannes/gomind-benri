import type { AutopilotRunInfo, AutopilotStepRun } from '../../shared/autopilot';
import type { AgentInfo } from '../../shared/types';

export type StepFollowupState =
  | { kind: 'working'; agent: AgentInfo }
  | { kind: 'ready'; agent: AgentInfo; updatedAt: number }
  | { kind: 'error'; agent: AgentInfo };

export function findStepAgent(
  step: AutopilotStepRun,
  workspaceAgents: AgentInfo[]
): AgentInfo | null {
  if (!step.stepSessionId) return null;
  return workspaceAgents.find((agent) => agent.sessionId === step.stepSessionId) ?? null;
}

export function resolveStepFollowupState(
  step: AutopilotStepRun,
  agent: AgentInfo | null
): StepFollowupState | null {
  if (step.stepType !== 'skill' || !agent) return null;
  if (step.state !== 'failed' && step.state !== 'cancelled') return null;
  if (agent.state === 'working') {
    return { kind: 'working', agent };
  }
  const updatedAt = agent.updatedAt ?? 0;
  const finishedAt = step.finishedAt;
  if (finishedAt === null || updatedAt <= finishedAt + 2) {
    return null;
  }
  if (agent.state === 'exited' || agent.state === 'blocked') {
    return { kind: 'error', agent };
  }
  if (step.recheckAvailable === true) {
    return { kind: 'ready', agent, updatedAt };
  }
  return null;
}

export function hasActiveFollowup(run: AutopilotRunInfo, workspaceAgents: AgentInfo[]): boolean {
  if (run.readOnly || (run.status !== 'failed' && run.status !== 'cancelled')) return false;
  return run.steps.some(
    (step) =>
      resolveStepFollowupState(step, findStepAgent(step, workspaceAgents))?.kind === 'working'
  );
}

export function followupReplyPreview(agent: AgentInfo, maxChars = 180): string | null {
  const raw = agent.lastReply?.trim();
  if (!raw) return null;
  const singleLine = raw.replace(/\s+/g, ' ');
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`;
}
