import { useEffect, useRef, useState } from 'react';
import type { AutopilotRunInfo, AutopilotStepRun } from '../../shared/autopilot';
import type { AgentInfo } from '../../shared/types';

export const COMMIT_AND_PUSH_TITLE = '[Code review] Commit & push changes';

export const COMMIT_AND_PUSH_PROMPT =
  'Inspect the uncommitted changes in this workspace (`git status` and `git diff`), create logical commits for the valid changes on the current branch, and push changes to the remote branch. If the uncommitted changes are code-review fixes (left behind by an interrupted or partial Code review step), prefix each commit subject with `fix(pr-review): ` so downstream verification steps recognize them as review commits rather than uncovered feature changes. Do not commit secrets, environment files, or unrelated scratch files. Do not rewrite history, force-push, or push to main/master. If pushing fails because the remote branch diverged from a local rebase, do NOT merge the old remote branch back in — leave the clean local commits and report the status. Report the created commit SHAs and confirm `git status` is clean so Code review can be retried.';

export function isDirtyReviewFailure(step: AutopilotStepRun): boolean {
  const text = `${step.verdictReason ?? ''} ${step.error ?? ''}`;
  if (text.includes('Code review requires a clean checkout')) return true;
  if (step.stepType !== 'code_review') return false;
  return (
    text.includes('Unstaged edits remain in') ||
    text.includes('Review found staged or unassigned edits') ||
    text.includes('Could not commit the review fix')
  );
}

export function isStaleReviewHeadFailure(
  step: AutopilotStepRun,
  previousStep: AutopilotStepRun | null
): boolean {
  if (previousStep?.stepType !== 'code_review') return false;
  const text = `${step.verdictReason ?? ''} ${step.error ?? ''}`;
  return (
    text.includes('The workspace, branch or HEAD changed during review') ||
    text.includes('HEAD changed after Code review') ||
    text.includes('Branch changed during review') ||
    text.includes('Review evidence changed or is incomplete')
  );
}

export function findStaleReviewStep(
  run: AutopilotRunInfo,
  step: AutopilotStepRun,
  canRecover: boolean
): AutopilotStepRun | null {
  if (!canRecover || step.index <= 0) return null;
  const previous = run.steps[step.index - 1] ?? null;
  return isStaleReviewHeadFailure(step, previous) ? previous : null;
}

export function findDirtyReviewStep(run: AutopilotRunInfo): AutopilotStepRun | null {
  if (run.readOnly || (run.status !== 'failed' && run.status !== 'cancelled')) return null;
  return (
    run.steps.find(
      (step) =>
        (step.state === 'failed' || step.state === 'cancelled') && isDirtyReviewFailure(step)
    ) ?? null
  );
}

export function findReviewCommitAgent(
  workspaceAgents: AgentInfo[],
  step: AutopilotStepRun
): AgentInfo | null {
  const since = step.finishedAt ? step.finishedAt - 5 : 0;
  let latest: AgentInfo | null = null;
  for (const agent of workspaceAgents) {
    if (
      agent.kind !== 'chat' ||
      agent.archived ||
      agent.readOnly ||
      !agent.sessionId ||
      agent.title !== COMMIT_AND_PUSH_TITLE
    ) {
      continue;
    }
    const created = agent.createdAt ?? agent.updatedAt ?? 0;
    if (since > 0 && created > 0 && created < since) continue;
    if (!latest || created >= (latest.createdAt ?? latest.updatedAt ?? 0)) {
      latest = agent;
    }
  }
  return latest;
}

export type DirtyReviewState =
  | { kind: 'running'; commitAgent: AgentInfo }
  | { kind: 'clean'; commitAgent: AgentInfo | null }
  | { kind: 'dirty'; changedFiles: number | null; commitAgent: AgentInfo | null };

export function resolveDirtyReviewState(
  changedFiles: number | null,
  commitAgent: AgentInfo | null
): DirtyReviewState {
  if (commitAgent?.state === 'working') {
    return { kind: 'running', commitAgent };
  }
  if (changedFiles === 0) {
    return { kind: 'clean', commitAgent };
  }
  return { kind: 'dirty', changedFiles, commitAgent };
}

export function useDirtyReviewState({
  projectId,
  workspaceId,
  active,
  step,
  workspaceAgents,
}: {
  projectId: string;
  workspaceId: string | null;
  active: boolean;
  step: AutopilotStepRun | null;
  workspaceAgents: AgentInfo[];
}): DirtyReviewState | null {
  const commitAgent = step ? findReviewCommitAgent(workspaceAgents, step) : null;
  const [gitState, setGitState] = useState<{
    scopeKey: string;
    fetchKey: string;
    changedFiles: number | null;
  } | null>(null);
  const requestId = useRef(0);

  const scopeKey =
    step && workspaceId
      ? `${projectId}:${workspaceId}:${step.index}:${step.attempts.length}:${step.finishedAt ?? ''}`
      : '';
  const agentKey = commitAgent ? `${commitAgent.sessionId}:${commitAgent.state}` : '';
  const fetchKey = scopeKey ? `${scopeKey}:${agentKey}` : '';

  useEffect(() => {
    if (!active || !workspaceId || !scopeKey) return;
    if (!window.benri?.getWorkspaceGit) return;
    const id = ++requestId.current;
    void window.benri
      .getWorkspaceGit(projectId, workspaceId)
      .then((summary) => {
        if (requestId.current !== id) return;
        setGitState({ scopeKey, fetchKey, changedFiles: summary?.changedFiles ?? null });
      })
      .catch(() => {
        if (requestId.current !== id) return;
        setGitState({ scopeKey, fetchKey, changedFiles: null });
      });
  }, [active, projectId, workspaceId, scopeKey, fetchKey]);

  if (!step) return null;
  const changedFiles = gitState?.scopeKey === scopeKey ? gitState.changedFiles : null;
  return resolveDirtyReviewState(changedFiles, commitAgent);
}
