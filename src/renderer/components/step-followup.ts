import type { AutopilotRunInfo, AutopilotStepRun } from '../../shared/autopilot';
import type { AgentInfo } from '../../shared/types';

export type StepFollowupState =
  | { kind: 'working'; agent: AgentInfo; filePath?: string }
  | { kind: 'ready'; agent: AgentInfo; updatedAt: number; filePath?: string }
  | { kind: 'error'; agent: AgentInfo; filePath?: string };

interface ReviewEditorCandidate {
  agent: AgentInfo;
  filePath?: string;
}

const REVIEW_TITLE_PREFIX = '[Code review] ';

function reviewPathFromTitle(title: string | null | undefined): string | undefined {
  if (!title?.startsWith(REVIEW_TITLE_PREFIX)) return undefined;
  const path = title.slice(REVIEW_TITLE_PREFIX.length).trim();
  return path || undefined;
}

function candidatesFromReviewReport(
  files: NonNullable<AutopilotStepRun['review']>['files'],
  workspaceAgents: AgentInfo[]
): ReviewEditorCandidate[] {
  const byId = new Map<string, AgentInfo>();
  for (const agent of workspaceAgents) {
    if (!agent.archived && agent.sessionId) byId.set(agent.sessionId, agent);
  }
  const seen = new Set<string>();
  const candidates: ReviewEditorCandidate[] = [];
  for (const file of files) {
    for (const sessionId of file.sessions) {
      if (seen.has(sessionId)) continue;
      const agent = byId.get(sessionId);
      if (!agent) continue;
      seen.add(sessionId);
      candidates.push({ agent, filePath: file.path });
    }
  }
  return candidates;
}

function matchesReviewTag(
  agent: AgentInfo,
  step: AutopilotStepRun,
  runId: string,
  attempt: number
): boolean {
  const tag = agent.autopilot;
  return (
    !agent.archived &&
    Boolean(agent.sessionId) &&
    tag?.runId === runId &&
    tag.stepIndex === step.index &&
    tag.role === 'step' &&
    tag.attempt === attempt
  );
}

function collectReviewEditorCandidates(
  step: AutopilotStepRun,
  workspaceAgents: AgentInfo[],
  runId?: string
): ReviewEditorCandidate[] {
  if (step.review) {
    return candidatesFromReviewReport(step.review.files, workspaceAgents);
  }
  if (!runId) return [];
  const attempt = step.attempts.length + 1;
  return workspaceAgents
    .filter((agent) => matchesReviewTag(agent, step, runId, attempt))
    .map((agent) => ({ agent, filePath: reviewPathFromTitle(agent.title) }));
}

function latestCandidate(candidates: ReviewEditorCandidate[]): ReviewEditorCandidate | null {
  let latest: ReviewEditorCandidate | null = null;
  for (const item of candidates) {
    if (!latest || (item.agent.updatedAt ?? 0) >= (latest.agent.updatedAt ?? 0)) {
      latest = item;
    }
  }
  return latest;
}

function resolveReviewFollowup(
  step: AutopilotStepRun,
  workspaceAgents: AgentInfo[],
  runId?: string
): StepFollowupState | null {
  if (step.state !== 'failed' && step.state !== 'cancelled') return null;
  const candidates = collectReviewEditorCandidates(step, workspaceAgents, runId);
  const working = latestCandidate(candidates.filter((item) => item.agent.state === 'working'));
  if (working) {
    return { kind: 'working', agent: working.agent, filePath: working.filePath };
  }
  const finishedAt = step.finishedAt;
  if (finishedAt === null) return null;
  const replied = latestCandidate(
    candidates.filter((item) => (item.agent.updatedAt ?? 0) > finishedAt + 2)
  );
  if (!replied) return null;
  if (replied.agent.state === 'exited' || replied.agent.state === 'blocked') {
    return { kind: 'error', agent: replied.agent, filePath: replied.filePath };
  }
  return {
    kind: 'ready',
    agent: replied.agent,
    updatedAt: replied.agent.updatedAt ?? 0,
    filePath: replied.filePath,
  };
}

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

export function resolveStepFollowup(
  step: AutopilotStepRun,
  workspaceAgents: AgentInfo[],
  runId?: string
): StepFollowupState | null {
  if (step.stepType === 'code_review') {
    return resolveReviewFollowup(step, workspaceAgents, runId);
  }
  return resolveStepFollowupState(step, findStepAgent(step, workspaceAgents));
}

export function workingReviewSessions(
  step: AutopilotStepRun,
  workspaceAgents: AgentInfo[]
): Set<string> {
  const active = new Set<string>();
  if (step.stepType !== 'code_review' || !step.review) return active;
  const workingIds = new Set(
    workspaceAgents
      .filter((agent) => !agent.archived && agent.state === 'working' && agent.sessionId)
      .map((agent) => agent.sessionId as string)
  );
  if (workingIds.size === 0) return active;
  for (const file of step.review.files) {
    for (const id of file.sessions) {
      if (workingIds.has(id)) active.add(id);
    }
  }
  return active;
}

export function hasActiveFollowup(run: AutopilotRunInfo, workspaceAgents: AgentInfo[]): boolean {
  if (run.readOnly || (run.status !== 'failed' && run.status !== 'cancelled')) return false;
  return run.steps.some(
    (step) => resolveStepFollowup(step, workspaceAgents, run.runId)?.kind === 'working'
  );
}

export function followupReplyPreview(agent: AgentInfo, maxChars = 180): string | null {
  const raw = agent.lastReply?.trim();
  if (!raw) return null;
  const singleLine = raw.replace(/\s+/g, ' ');
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface StepAutoRecheckContext {
  canAutoRecheck: boolean;
  rechecking: boolean;
}

export function resolveAgentAutoRecheck(
  agent: AgentInfo,
  runs: AutopilotRunInfo[] | undefined
): StepAutoRecheckContext {
  if (
    agent.source !== 'benri' ||
    agent.archived ||
    agent.readOnly ||
    !agent.sessionId ||
    agent.autopilot?.role !== 'step' ||
    !runs?.length
  ) {
    return { canAutoRecheck: false, rechecking: false };
  }
  const tag = agent.autopilot;
  const run = runs.find((item) => item.runId === tag.runId && !item.archived && !item.readOnly);
  if (!run || run.flowId !== tag.flowId || run.currentStepIndex !== tag.stepIndex) {
    return { canAutoRecheck: false, rechecking: false };
  }
  const step = run.steps[tag.stepIndex];
  if (!step || step.index !== tag.stepIndex || step.stepType !== 'skill') {
    return { canAutoRecheck: false, rechecking: false };
  }
  if (step.stepSessionId !== agent.sessionId || step.harness !== agent.agentType) {
    return { canAutoRecheck: false, rechecking: false };
  }
  return {
    canAutoRecheck: run.status === 'failed' && step.state === 'failed',
    rechecking: run.status === 'running' && step.state === 'evaluating',
  };
}
