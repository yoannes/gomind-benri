import {
  AlertTriangle,
  Archive,
  Ban,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FastForward,
  GitCommitHorizontal,
  Link2,
  Loader2,
  MessagesSquare,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Square,
  Workflow,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useState } from 'react';
import type {
  AutopilotResumeRequest,
  AutopilotRunInfo,
  AutopilotStepRun,
} from '../../shared/autopilot';
import {
  type AgentInfo,
  type ProviderKind,
  providerLabel,
  type WorkspaceInfo,
} from '../../shared/types';
import { formatTime } from '../format-time';
import { AgentEfforts } from '../use-agent-efforts';
import type { AutopilotRow } from '../workspace-sessions';
import { agentLabel, modelSummary } from './autopilot-agent-label';
import { JobList } from './JobList';
import { ProviderIcon } from './ProviderIcon';
import { RetryVerificationButton } from './RetryVerificationButton';
import { ReviewDetails } from './ReviewDetails';
import { ReviewRepairActions } from './ReviewRepairActions';
import { StepProgress } from './StepProgress';
import {
  followupReplyPreview,
  hasActiveFollowup,
  resolveStepFollowup,
  type StepFollowupState,
  workingReviewSessions,
} from './step-followup';
import {
  COMMIT_AND_PUSH_PROMPT,
  COMMIT_AND_PUSH_TITLE,
  type DirtyReviewState,
  findDirtyReviewStep,
  findStaleReviewStep,
  useDirtyReviewState,
} from './use-dirty-review';
import './autopilot.css';

interface Props {
  row: AutopilotRow;
  projectId: string;
  active?: boolean;
  workspaceAgents: AgentInfo[];
  projectWorkspaces: WorkspaceInfo[];
  accountForHarness?: (harness: ProviderKind) => string | undefined;
  onOpenAgent: (agent: AgentInfo, workspaceName: string, workspaceId: string | null) => void;
  onSelectWorkspace?: (workspaceId: string) => void;
  onArchived: () => void;
}

function stepStateIcon(state: AutopilotStepRun['state'], needsInput: boolean) {
  switch (state) {
    case 'waiting':
      return (
        <Clock size={15} style={{ color: needsInput ? 'var(--amber)' : 'var(--accent-hover)' }} />
      );
    case 'running':
    case 'evaluating':
    case 'recovering':
      return <Loader2 size={15} className="spin" style={{ color: 'var(--accent-hover)' }} />;
    case 'passed':
    case 'bypassed':
      return <CheckCircle2 size={15} style={{ color: 'var(--green)' }} />;
    case 'failed':
      return <XCircle size={15} style={{ color: 'var(--red)' }} />;
    case 'cancelled':
      return <Ban size={15} style={{ color: 'var(--amber)' }} />;
    case 'skipped':
      return <SkipForward size={15} style={{ color: 'var(--text-muted)' }} />;
    default:
      return <Circle size={15} style={{ color: 'var(--text-muted)' }} />;
  }
}

function stepStateLabel(step: AutopilotStepRun): string {
  switch (step.state) {
    case 'waiting':
      return step.needsInput ? 'Upstream needs input' : 'Waiting on dependency…';
    case 'running':
      return step.stepType === 'code_review' ? 'Reviewing…' : 'Running skill…';
    case 'evaluating':
      return 'Evaluating output…';
    case 'recovering':
      return 'Recovering…';
    case 'passed':
      return 'Passed';
    case 'bypassed':
      return 'Bypassed manually';
    case 'failed':
      return step.needsInput ? 'Needs input' : 'Failed';
    case 'cancelled':
      return 'Stopped';
    case 'skipped':
      return 'Skipped';
    default:
      return 'Pending';
  }
}

function runStatusBadge(status: AutopilotRunInfo['status']) {
  switch (status) {
    case 'running':
      return (
        <span className="badge badge-blue">
          <Loader2 size={11} className="spin" /> Running
        </span>
      );
    case 'succeeded':
      return <span className="badge badge-green">Succeeded</span>;
    case 'failed':
      return <span className="badge badge-red">Failed</span>;
    case 'cancelled':
      return <span className="badge badge-gray">Stopped</span>;
  }
}

function makeAgentSessionRef(
  sessionId: string,
  title: string,
  harness: string,
  run: AutopilotRunInfo,
  workspaceAgents: AgentInfo[]
): AgentInfo {
  const existing = workspaceAgents.find((agent) => agent.sessionId === sessionId);
  if (existing) return existing;
  return {
    sessionId,
    source: 'benri',
    readOnly: run.readOnly,
    kind: 'chat',
    agentType: harness,
    state: run.status === 'running' ? 'working' : 'done',
    title,
    worktreeId: run.worktreeId ?? null,
    worktreePath: run.worktreePath,
    terminalHandle: null,
    paneKey: null,
    lastPrompt: null,
    lastReply: null,
  };
}

interface StepCardProps {
  projectId: string;
  step: AutopilotStepRun;
  run: AutopilotRunInfo;
  busy: boolean;
  dirtyReview: DirtyReviewState | null;
  workspaceName: string;
  workspaceAgents: AgentInfo[];
  projectWorkspaces: WorkspaceInfo[];
  onOpenAgent: Props['onOpenAgent'];
  onSelectWorkspace?: (workspaceId: string) => void;
  onResume: (mode: AutopilotResumeRequest['mode'], step: AutopilotStepRun) => void;
  onCommitAndPush?: (step: AutopilotStepRun) => void;
}

function evaluatorLabel(step: AutopilotStepRun) {
  return agentLabel({ harness: step.evaluatorHarness, ...step.evaluatorSettings });
}

function passVerdictHeading(step: AutopilotStepRun): string {
  if (step.stepType === 'code_review')
    return step.state === 'bypassed' ? 'Review bypassed' : 'Review complete';
  if (step.stepType === 'depend_on') {
    return step.state === 'bypassed' ? 'Wait skipped' : 'Dependency satisfied';
  }
  if (step.state === 'bypassed') return 'Step bypassed';
  if (!step.evaluatorSessionId || step.recoveryAttempts === 2) return 'SUCCESS';
  return `Judge (${evaluatorLabel(step)}): PASS`;
}

function failVerdictHeading(step: AutopilotStepRun): string {
  if (step.stepType === 'code_review') return 'Code review stopped';
  if (step.stepType === 'depend_on') return 'Dependency failed';
  if (step.evaluatorSessionId && step.verdictReason) {
    return `Judge (${evaluatorLabel(step)}): ${step.needsInput ? 'NEEDS INPUT' : 'FAIL'}`;
  }
  if (step.needsInput) return 'Needs input';
  const exitNote = step.exitCode !== null && step.exitCode !== 0 ? ` (exit ${step.exitCode})` : '';
  return `Step failed${exitNote}`;
}

function FailingReviewActions({
  step,
  workingSessions,
  onOpenReviewEditor,
}: {
  step: AutopilotStepRun;
  workingSessions?: ReadonlySet<string>;
  onOpenReviewEditor?: (sessionId: string, path: string) => void;
}) {
  if (step.stepType !== 'code_review' || !step.review || !onOpenReviewEditor) return null;
  const failingEditors = step.review.files.filter(
    (file) => (file.status === 'failed' || file.status === 'blocked') && file.sessions.length > 0
  );
  if (failingEditors.length === 0) return null;
  return (
    <div className="autopilot-verdict-actions">
      {failingEditors.slice(0, 2).map((file) => {
        const sessionId =
          file.sessions.find((id) => workingSessions?.has(id)) ??
          file.sessions[file.sessions.length - 1];
        const working = workingSessions?.has(sessionId) ?? false;
        const name = file.path.split('/').pop() || file.path;
        return (
          <button
            type="button"
            key={file.path}
            className="btn btn-sm"
            title={file.path}
            onClick={() => onOpenReviewEditor(sessionId, file.path)}
          >
            {working ? <Loader2 size={12} className="spin" /> : <MessagesSquare size={12} />}
            Open editor · {name}
            {working ? ' (Working…)' : ''}
          </button>
        );
      })}
    </div>
  );
}

function RecoverySummaryNote({ step }: { step: AutopilotStepRun }) {
  if (!step.recoverySummary) return null;
  const shown = step.verdictReason || step.error || '';
  if (shown === step.recoverySummary) return null;
  return <span className="autopilot-chain-sub">Recovery: {step.recoverySummary}</span>;
}

function evaluationMessage(step: AutopilotStepRun) {
  return step.evaluatorSessionId
    ? `Judge (${evaluatorLabel(step)}) is analyzing the step output…`
    : 'Checking the latest results…';
}

function StepVerdictBox({
  step,
  workingSessions,
  onOpenReviewEditor,
}: {
  step: AutopilotStepRun;
  workingSessions?: ReadonlySet<string>;
  onOpenReviewEditor?: (sessionId: string, path: string) => void;
}) {
  if (step.state === 'recovering') {
    return (
      <div role="status" className="autopilot-verdict-box info">
        <strong>Error recovery</strong>
        <span>
          {step.waitSummary || 'Analyzing failure and checking linked ticket before escalating…'}
        </span>
      </div>
    );
  }
  if (step.state === 'running' && step.waitSummary) {
    return (
      <div role="status" className="autopilot-verdict-box info">
        {step.waitSummary}
      </div>
    );
  }
  if (step.state === 'waiting') {
    return (
      <div className={`autopilot-verdict-box ${step.needsInput ? 'warn' : 'info'}`}>
        {step.needsInput && <strong>Upstream workspace needs your input</strong>}
        <span>{step.waitSummary || 'Waiting for upstream workspace(s) to finish…'}</span>
      </div>
    );
  }
  if (step.state === 'evaluating') {
    return (
      <div className="autopilot-verdict-box info">
        <span>{evaluationMessage(step)}</span>
      </div>
    );
  }
  if ((step.state === 'passed' || step.state === 'bypassed') && step.verdictReason) {
    return (
      <div className="autopilot-verdict-box pass">
        <strong>{passVerdictHeading(step)}</strong>
        <span>{step.verdictReason}</span>
        <RecoverySummaryNote step={step} />
      </div>
    );
  }
  if (step.state === 'failed') {
    return (
      <div className="autopilot-verdict-box fail" role="alert">
        <strong>{failVerdictHeading(step)}</strong>
        <span>{step.verdictReason || step.error || 'Step failed without details.'}</span>
        <RecoverySummaryNote step={step} />
        <FailingReviewActions
          step={step}
          workingSessions={workingSessions}
          onOpenReviewEditor={onOpenReviewEditor}
        />
      </div>
    );
  }
  return null;
}

function DependencyTargetChips({
  step,
  projectWorkspaces,
  onSelectWorkspace,
}: {
  step: AutopilotStepRun;
  projectWorkspaces: WorkspaceInfo[];
  onSelectWorkspace?: (workspaceId: string) => void;
}) {
  if (step.stepType !== 'depend_on' || step.dependsOn.length === 0) return null;
  const norm = (raw: string) => raw.trim().replace(/\/+$/, '');
  return (
    <div className="autopilot-dep-chips">
      {step.dependsOn.map((dep) => {
        const matched = projectWorkspaces.find(
          (ws) => ws.path && norm(ws.path) === norm(dep.worktreePath)
        );
        return (
          <span key={dep.worktreePath} className="autopilot-dep-chip">
            <Link2 size={11} style={{ color: 'var(--amber)' }} />
            <strong>{dep.workspaceName}</strong>
            {dep.branch && <span className="mono">{dep.branch}</span>}
            {dep.taskId && <span className="badge badge-gray mono">{dep.taskId}</span>}
            {matched && onSelectWorkspace && (
              <button
                type="button"
                title={`Open ${dep.workspaceName}`}
                aria-label={`Open ${dep.workspaceName}`}
                onClick={() => onSelectWorkspace(matched.id)}
              >
                <ExternalLink size={11} />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

function StepAttemptsDetails({
  step,
  onOpenChat,
}: {
  step: AutopilotStepRun;
  onOpenChat: (sessionId: string, label: string, harness: string) => void;
}) {
  if (step.attempts.length === 0) return null;
  return (
    <details style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
      <summary style={{ cursor: 'pointer' }}>Previous attempts ({step.attempts.length})</summary>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
        {step.attempts.map((att) => (
          <div
            key={att.attempt}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              padding: '6px 8px',
              borderRadius: 6,
              background: 'var(--bg-input)',
            }}
          >
            <span className="badge badge-gray">Attempt {att.attempt}</span>
            <span>{att.outcome}</span>
            {att.reason && <span style={{ color: 'var(--text-primary)' }}>{att.reason}</span>}
            {att.stepSessionId && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  onOpenChat(
                    att.stepSessionId ?? '',
                    `[Autopilot #${att.attempt}] ${step.skill}`,
                    step.harness
                  )
                }
              >
                Agent Chat
              </button>
            )}
            {att.evaluatorSessionId && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  onOpenChat(
                    att.evaluatorSessionId ?? '',
                    `[Autopilot Judge #${att.attempt}] ${step.skill}`,
                    step.evaluatorHarness
                  )
                }
              >
                Judge
              </button>
            )}
            {att.recoverySessionId && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  onOpenChat(
                    att.recoverySessionId ?? '',
                    `[Autopilot Recovery #${att.attempt}] ${step.skill}`,
                    step.evaluatorHarness || step.harness
                  )
                }
              >
                Recovery
              </button>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

function DirtyReviewNotice({
  step,
  dirtyReview,
}: {
  step: AutopilotStepRun;
  dirtyReview: DirtyReviewState | null;
}) {
  if (!dirtyReview) return null;
  if (dirtyReview.kind === 'running') {
    return (
      <div role="status" className="autopilot-verdict-box info">
        <span>
          {providerLabel(step.harness)} is committing and pushing changes… Retry Step{' '}
          {step.index + 1} once it finishes.
        </span>
      </div>
    );
  }
  if (dirtyReview.kind === 'clean') {
    const prefix = dirtyReview.commitAgent
      ? 'Changes committed — checkout is clean.'
      : 'Checkout is now clean.';
    return (
      <div role="status" className="autopilot-verdict-box pass">
        <strong>Ready to retry</strong>
        <span>
          {prefix} Click Retry Step {step.index + 1} to continue Code review.
        </span>
      </div>
    );
  }
  if (dirtyReview.commitAgent && dirtyReview.changedFiles && dirtyReview.changedFiles > 0) {
    const count = dirtyReview.changedFiles;
    return (
      <div role="status" className="autopilot-verdict-box warn">
        <span>
          Commit agent finished, but {count} uncommitted{' '}
          {count === 1 ? 'file remains' : 'files remain'}. Inspect its chat or commit the remaining
          changes before retrying.
        </span>
      </div>
    );
  }
  return null;
}

function DirtyReviewAction({
  step,
  busy,
  dirtyReview,
  onCommitAndPush,
  onOpenCommitChat,
}: {
  step: AutopilotStepRun;
  busy: boolean;
  dirtyReview: DirtyReviewState | null;
  onCommitAndPush?: StepCardProps['onCommitAndPush'];
  onOpenCommitChat?: (agent: AgentInfo) => void;
}) {
  if (!dirtyReview) return null;
  if (dirtyReview.kind === 'running') {
    if (!onOpenCommitChat) return null;
    return (
      <button
        type="button"
        className="btn btn-sm btn-primary"
        onClick={() => onOpenCommitChat(dirtyReview.commitAgent)}
      >
        <Loader2 size={12} className="spin" /> View commit chat (Running…)
      </button>
    );
  }
  if (dirtyReview.kind === 'clean') {
    const commitAgent = dirtyReview.commitAgent;
    if (!commitAgent || !onOpenCommitChat) return null;
    return (
      <button type="button" className="btn btn-sm" onClick={() => onOpenCommitChat(commitAgent)}>
        <MessagesSquare size={12} /> View commit chat
      </button>
    );
  }
  if (!onCommitAndPush) return null;
  const count = dirtyReview.changedFiles;
  const commitAgent = dirtyReview.commitAgent;
  const label =
    count && count > 0
      ? `Commit & push ${count} ${count === 1 ? 'file' : 'files'} with ${providerLabel(step.harness)}`
      : `Commit & push with ${providerLabel(step.harness)}`;
  return (
    <>
      <button
        type="button"
        className="btn btn-sm btn-primary"
        disabled={busy}
        title="Launch an agent in this workspace to create logical commits and push changes"
        onClick={() => onCommitAndPush(step)}
      >
        <GitCommitHorizontal size={12} /> {label}
      </button>
      {commitAgent && onOpenCommitChat && (
        <button type="button" className="btn btn-sm" onClick={() => onOpenCommitChat(commitAgent)}>
          <MessagesSquare size={12} /> View commit chat
        </button>
      )}
    </>
  );
}

function followupTargetLabel(step: AutopilotStepRun, filePath?: string): string {
  if (step.stepType !== 'code_review') return 'the step chat';
  const name = filePath?.split('/').pop();
  return name ? `the editor chat (${name})` : 'the editor chat';
}

function workingFollowupHint(step: AutopilotStepRun, hasNextStep: boolean, armed: boolean): string {
  if (step.stepType === 'code_review') {
    return `Retry Step ${step.index + 1} will be available once it finishes.`;
  }
  if (!armed) return 'Recheck will be available once it finishes.';
  return hasNextStep
    ? 'Autopilot will automatically re-evaluate and continue once it finishes.'
    : 'Autopilot will automatically re-evaluate this step once it finishes.';
}

function StepFollowupNotice({
  step,
  hasNextStep,
  followup,
}: {
  step: AutopilotStepRun;
  hasNextStep: boolean;
  followup: StepFollowupState | null;
}) {
  if (!followup) return null;
  const isReview = step.stepType === 'code_review';
  const target = followupTargetLabel(step, followup.filePath);
  if (followup.kind === 'working') {
    const preview = followupReplyPreview(followup.agent);
    const armed = !isReview && followup.agent.autoRecheck === true;
    const nextHint = workingFollowupHint(step, hasNextStep, armed);
    return (
      <div role="status" className="autopilot-verdict-box info">
        <strong>
          {armed ? 'Follow-up in progress · Auto-recheck armed' : 'Follow-up in progress'}
        </strong>
        <span>
          {providerLabel(step.harness)} is working on your follow-up in {target}. {nextHint}
        </span>
        {preview && <span className="autopilot-chain-sub">Latest: {preview}</span>}
      </div>
    );
  }
  if (followup.kind === 'ready') {
    const stamp = formatTime(new Date(followup.updatedAt * 1000).toISOString());
    const action = isReview
      ? `Review any edits or commits and click Retry Step ${step.index + 1} to re-run Code review.`
      : `Click ${hasNextStep ? 'Recheck & continue' : `Recheck Step ${step.index + 1}`} to let the judge re-evaluate.`;
    return (
      <div role="status" className="autopilot-verdict-box pass">
        <strong>Follow-up reply ready</strong>
        <span>
          {providerLabel(step.harness)} finished replying in {target} ({stamp}). {action}
        </span>
      </div>
    );
  }
  const inspectTarget = isReview ? 'editor chat' : 'agent chat';
  return (
    <div role="status" className="autopilot-verdict-box warn">
      <strong>Follow-up ended with an error</strong>
      <span>
        The follow-up turn in {target} stopped with an error. Inspect the {inspectTarget} or retry
        Step {step.index + 1}.
      </span>
    </div>
  );
}

function StaleReviewNotice({
  step,
  reviewStep,
}: {
  step: AutopilotStepRun;
  reviewStep: AutopilotStepRun | null;
}) {
  if (!reviewStep) return null;
  return (
    <div role="status" className="autopilot-verdict-box warn">
      <strong>New commits need Code review first</strong>
      <span>
        The branch HEAD changed after Step {reviewStep.index + 1} (Code review) completed, so
        rechecking or retrying Step {step.index + 1} alone will keep failing. Re-run from Step{' '}
        {reviewStep.index + 1} to review the updated commit.
      </span>
    </div>
  );
}

function retryDisabledTitle(
  step: AutopilotStepRun,
  followupWorking: boolean,
  commitRunning: boolean
): string | undefined {
  if (followupWorking) {
    const chat = step.stepType === 'code_review' ? 'editor chat' : 'step chat';
    return `Wait for the follow-up turn in the ${chat} to finish before retrying`;
  }
  if (commitRunning) {
    return 'Wait for the commit agent to finish before retrying';
  }
  return undefined;
}

function followupChatButtonLabel(step: AutopilotStepRun, followup: StepFollowupState | null) {
  if (step.stepType !== 'code_review') return 'Open Agent Chat (Working…)';
  const name = followup?.filePath?.split('/').pop();
  return name ? `Open editor · ${name} (Working…)` : 'Open editor chat (Working…)';
}

function showRepairActions(
  step: AutopilotStepRun,
  staleReviewStep: AutopilotStepRun | null,
  dirtyReview: DirtyReviewState | null,
  followup: StepFollowupState | null
) {
  return step.repairReviewAvailable && !staleReviewStep && !dirtyReview && !followup;
}

function StepRecovery({
  step,
  run,
  workspaceAgents,
  hasNextStep,
  busy,
  dirtyReview,
  staleReviewStep,
  followup,
  onResume,
  onCommitAndPush,
  onOpenCommitChat,
  onOpenStepChat,
}: {
  step: AutopilotStepRun;
  run: AutopilotRunInfo;
  workspaceAgents: AgentInfo[];
  hasNextStep: boolean;
  busy: boolean;
  dirtyReview: DirtyReviewState | null;
  staleReviewStep: AutopilotStepRun | null;
  followup: StepFollowupState | null;
  onResume: StepCardProps['onResume'];
  onCommitAndPush?: StepCardProps['onCommitAndPush'];
  onOpenCommitChat?: (agent: AgentInfo) => void;
  onOpenStepChat?: () => void;
}) {
  if (showRepairActions(step, staleReviewStep, dirtyReview, followup)) {
    return (
      <ReviewRepairActions
        verificationStep={step.index + 1}
        hasNextStep={hasNextStep}
        busy={busy}
        onResume={(mode) => onResume(mode, step)}
      />
    );
  }
  const recheck = step.recheckAvailable === true && !staleReviewStep;
  const needsCommit = dirtyReview?.kind === 'dirty' && Boolean(onCommitAndPush);
  const commitRunning = dirtyReview?.kind === 'running';
  const followupWorking = followup?.kind === 'working';
  const retryBlocked = commitRunning || followupWorking;
  const retryDisabled = busy || retryBlocked;
  const retryPrimary = !recheck && !staleReviewStep && !needsCommit && !retryBlocked;
  const retryTitle = retryDisabledTitle(step, followupWorking, commitRunning);
  return (
    <div className="autopilot-recovery-bar">
      {followupWorking && onOpenStepChat && (
        <button type="button" className="btn btn-sm btn-primary" onClick={onOpenStepChat}>
          <Loader2 size={12} className="spin" /> {followupChatButtonLabel(step, followup)}
        </button>
      )}
      {staleReviewStep && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={retryDisabled}
          title="Re-run Code review on the updated branch HEAD before running verification again"
          onClick={() => onResume('retry', staleReviewStep)}
        >
          <RotateCcw size={12} /> Retry from Step {staleReviewStep.index + 1} (Code review)
        </button>
      )}
      {recheck && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={busy}
          title="Ask the judge to review the latest agent chat"
          onClick={() => onResume('recheck', step)}
        >
          <ShieldCheck size={12} />
          {hasNextStep ? 'Recheck & continue' : `Recheck Step ${step.index + 1}`}
        </button>
      )}
      {dirtyReview?.kind !== 'clean' && (
        <DirtyReviewAction
          step={step}
          busy={busy}
          dirtyReview={dirtyReview}
          onCommitAndPush={onCommitAndPush}
          onOpenCommitChat={onOpenCommitChat}
        />
      )}
      <button
        type="button"
        className={`btn btn-sm${retryPrimary ? ' btn-primary' : ''}`}
        disabled={retryDisabled}
        title={retryTitle}
        onClick={() => onResume('retry', step)}
      >
        <RotateCcw size={12} /> Retry Step {step.index + 1}
      </button>
      <RetryVerificationButton
        run={run}
        step={step}
        workspaceAgents={workspaceAgents}
        disabled={retryDisabled}
        onRetry={(target) => onResume('retry', target)}
      />
      {dirtyReview?.kind === 'clean' && (
        <DirtyReviewAction
          step={step}
          busy={busy}
          dirtyReview={dirtyReview}
          onOpenCommitChat={onOpenCommitChat}
        />
      )}
      {hasNextStep && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          title="Bypass this step's verdict and start the next step"
          onClick={() => onResume('continue', step)}
        >
          <FastForward size={12} /> Continue from Step {step.index + 2}
        </button>
      )}
    </div>
  );
}

function StepTitle({ step }: { step: AutopilotStepRun }) {
  if (step.stepType === 'depend_on')
    return (
      <>
        <Link2 size={14} style={{ color: 'var(--amber)' }} />
        <span>{step.skill || 'Depend on workspace'}</span>
      </>
    );
  if (step.stepType === 'code_review')
    return (
      <>
        <span>Code review</span>
        <span className="badge badge-gray">TypeSafe Jev</span>
        {step.reviewRound && (
          <span className="badge badge-blue">
            {step.reviewRound.manualAttempt
              ? `Manual retry ${step.reviewRound.manualAttempt}`
              : `Round ${step.reviewRound.number} of ${step.reviewRound.limit}`}
          </span>
        )}
        <span>{[step.arguments, modelSummary(step)].filter(Boolean).join(' · ')}</span>
      </>
    );
  return (
    <>
      <ProviderIcon provider={step.harness} />
      <span>{agentLabel(step)}</span>
      <span className="mono">{step.skill}</span>
      {step.arguments && <span className="badge badge-gray mono">{step.arguments}</span>}
    </>
  );
}

function StepChatButton({ working, onClick }: { working: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn-sm" onClick={onClick}>
      {working ? (
        <>
          <Loader2 size={12} className="spin" /> Agent Chat · Working…
        </>
      ) : (
        <>
          <MessagesSquare size={12} /> Open Agent Chat
        </>
      )}
    </button>
  );
}

function ReviewWorkingChatButton({
  filePath,
  onClick,
}: {
  filePath?: string;
  onClick: () => void;
}) {
  const name = filePath?.split('/').pop();
  return (
    <button type="button" className="btn btn-sm" onClick={onClick}>
      <Loader2 size={12} className="spin" />
      {name ? `Editor · ${name} · Working…` : 'Editor · Working…'}
    </button>
  );
}

function resolveFollowupChatOpener(
  step: AutopilotStepRun,
  run: AutopilotRunInfo,
  followup: StepFollowupState | null,
  openStepChat: (() => void) | undefined,
  openChat: (sessionId: string, label: string, harness: string) => void
): (() => void) | undefined {
  if (openStepChat) return openStepChat;
  const sessionId = followup?.agent.sessionId;
  if (!sessionId) return undefined;
  const label = followup.filePath
    ? `[Code review] ${followup.filePath}`
    : `[Autopilot] ${run.flowName} · ${step.skill}`;
  return () => openChat(sessionId, label, step.harness);
}

function StepHeaderActions({
  step,
  run,
  busy,
  canSkipWait,
  followup,
  openStepChat,
  openFollowupChat,
  onResume,
  openChat,
}: {
  step: AutopilotStepRun;
  run: AutopilotRunInfo;
  busy: boolean;
  canSkipWait: boolean;
  followup: StepFollowupState | null;
  openStepChat?: () => void;
  openFollowupChat?: () => void;
  onResume: StepCardProps['onResume'];
  openChat: (sessionId: string, label: string, harness: string) => void;
}) {
  return (
    <div className="autopilot-step-card-actions">
      {canSkipWait && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => onResume('skip_wait', step)}
        >
          <FastForward size={12} /> Skip wait &amp; continue
        </button>
      )}
      {openStepChat && (
        <StepChatButton working={followup?.kind === 'working'} onClick={openStepChat} />
      )}
      {!openStepChat && followup?.kind === 'working' && openFollowupChat && (
        <ReviewWorkingChatButton filePath={followup.filePath} onClick={openFollowupChat} />
      )}
      {step.evaluatorSessionId && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() =>
            openChat(
              step.evaluatorSessionId ?? '',
              `[Autopilot Judge] ${run.flowName} · ${step.skill}`,
              step.evaluatorHarness
            )
          }
        >
          <ShieldCheck size={12} /> Inspect Judge
        </button>
      )}
      {step.recoverySessionId && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() =>
            openChat(
              step.recoverySessionId ?? '',
              `[Autopilot Recovery] ${run.flowName} · ${step.skill}`,
              step.evaluatorHarness || step.harness
            )
          }
        >
          <Wrench size={12} /> Inspect Recovery
        </button>
      )}
    </div>
  );
}

function StepCard({
  projectId,
  step,
  run,
  busy,
  dirtyReview,
  workspaceName,
  workspaceAgents,
  projectWorkspaces,
  onOpenAgent,
  onSelectWorkspace,
  onResume,
  onCommitAndPush,
}: StepCardProps) {
  const canRecover =
    !run.readOnly &&
    (run.status === 'failed' || run.status === 'cancelled') &&
    (step.state === 'failed' || step.state === 'cancelled');
  const canSkipWait =
    !run.readOnly &&
    run.status === 'running' &&
    step.stepType === 'depend_on' &&
    step.state === 'waiting';
  const hasNextStep = step.index + 1 < run.steps.length;
  const staleReviewStep = findStaleReviewStep(run, step, canRecover);
  const followup = canRecover ? resolveStepFollowup(step, workspaceAgents, run.runId) : null;
  const workingSessions = workingReviewSessions(step, workspaceAgents);

  const openChat = (sessionId: string, label: string, harness: string) => {
    const ref = makeAgentSessionRef(sessionId, label, harness, run, workspaceAgents);
    onOpenAgent(ref, workspaceName, run.worktreeId ?? null);
  };
  const openStepChat = step.stepSessionId
    ? () =>
        openChat(
          step.stepSessionId ?? '',
          `[Autopilot] ${run.flowName} · ${step.skill}`,
          step.harness
        )
    : undefined;
  const openFollowupChat = resolveFollowupChatOpener(step, run, followup, openStepChat, openChat);

  return (
    <article className={`autopilot-step-card state-${step.state}`}>
      <div className="autopilot-step-card-head">
        <div className="autopilot-step-card-id">
          {stepStateIcon(step.state, step.needsInput)}
          <strong>Step {step.index + 1}</strong>
          <StepTitle step={step} />
          <span className="badge badge-gray">{stepStateLabel(step)}</span>
        </div>

        <StepHeaderActions
          step={step}
          run={run}
          busy={busy}
          canSkipWait={canSkipWait}
          followup={followup}
          openStepChat={openStepChat}
          openFollowupChat={openFollowupChat}
          onResume={onResume}
          openChat={openChat}
        />
      </div>

      <DependencyTargetChips
        step={step}
        projectWorkspaces={projectWorkspaces}
        onSelectWorkspace={onSelectWorkspace}
      />

      {step.expectedOutput && (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          Expected outcome: {step.expectedOutput}
        </div>
      )}

      <StepProgress updates={step.progress} attempt={step.attempts.length + 1} />
      <JobList
        projectId={projectId}
        jobs={step.jobs}
        readOnly={busy || run.readOnly || step.state !== 'running'}
      />
      <StepVerdictBox
        step={step}
        workingSessions={workingSessions}
        onOpenReviewEditor={(id, path) => openChat(id, `[Code review] ${path}`, step.harness)}
      />
      <StaleReviewNotice step={step} reviewStep={staleReviewStep} />
      {canRecover && (
        <StepFollowupNotice step={step} hasNextStep={hasNextStep} followup={followup} />
      )}
      {canRecover && <DirtyReviewNotice step={step} dirtyReview={dirtyReview} />}
      {step.review && (
        <ReviewDetails
          report={step.review}
          workingSessions={workingSessions}
          onOpen={(id, path) => openChat(id, `[Code review] ${path}`, step.harness)}
        />
      )}

      {canRecover && (
        <StepRecovery
          step={step}
          run={run}
          workspaceAgents={workspaceAgents}
          hasNextStep={hasNextStep}
          busy={busy}
          dirtyReview={dirtyReview}
          staleReviewStep={staleReviewStep}
          followup={followup}
          onResume={onResume}
          onCommitAndPush={onCommitAndPush}
          onOpenCommitChat={(agent) => onOpenAgent(agent, workspaceName, run.worktreeId ?? null)}
          onOpenStepChat={openFollowupChat}
        />
      )}

      <StepAttemptsDetails step={step} onOpenChat={openChat} />
    </article>
  );
}

function resumeRequest(
  projectId: string,
  runId: string,
  mode: AutopilotResumeRequest['mode'],
  step: AutopilotStepRun
): AutopilotResumeRequest {
  const target = { projectId, runId, stepIndex: step.index };
  return mode === 'recheck' || mode === 'repair_review'
    ? { ...target, mode, expectedAttempt: step.attempts.length + 1 }
    : { ...target, mode };
}

export function AutopilotRunView({
  row,
  projectId,
  active = true,
  workspaceAgents,
  projectWorkspaces,
  accountForHarness,
  onOpenAgent,
  onSelectWorkspace,
  onArchived,
}: Props) {
  const [liveRun, setLiveRun] = useState<AutopilotRunInfo | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const efforts = useContext(AgentEfforts);
  const [actionError, setActionError] = useState<string | null>(null);

  const {
    workspaceId,
    run: { runId },
  } = row;
  const applyRunSnapshot = useCallback(
    (next: AutopilotRunInfo) => {
      if (next.runId !== runId) return;
      setLiveRun((previous) => {
        if (previous?.runId === runId && (previous.updatedAt ?? 0) > (next.updatedAt ?? 0)) {
          return previous;
        }
        return { ...next, worktreeId: workspaceId };
      });
    },
    [runId, workspaceId]
  );

  useEffect(() => {
    const subId = crypto.randomUUID();
    let active = true;
    setLiveRun(null);
    setStreamError(null);
    const unsubscribe = window.benri.onInspectorStream((event) => {
      if (!active || event.kind !== 'autopilot' || event.subId !== subId) return;
      if (event.error) setStreamError(event.error);
      else if (event.autopilotRun?.runId === runId) {
        setStreamError(null);
        applyRunSnapshot(event.autopilotRun);
      }
    });
    void window.benri
      .subscribeInspector({ kind: 'autopilot', projectId, runId, subId })
      .catch(() => {
        if (active) setStreamError('Could not connect to the live Autopilot run.');
      });
    return () => {
      active = false;
      unsubscribe();
      void window.benri.unsubscribeInspector(subId);
    };
  }, [projectId, runId, applyRunSnapshot]);

  const run = liveRun && liveRun.runId === runId ? liveRun : row.run;
  const dirtyReviewStep = findDirtyReviewStep(run);
  const dirtyReview = useDirtyReviewState({
    projectId,
    workspaceId,
    active,
    step: dirtyReviewStep,
    workspaceAgents,
  });

  const handleStop = async () => {
    if (actionBusy || run.readOnly) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await window.benri.stopAutopilot(projectId, run.runId);
      if (!res.ok) setActionError(res.error);
      else if (res.run) applyRunSnapshot(res.run);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleResume = async (mode: AutopilotResumeRequest['mode'], step: AutopilotStepRun) => {
    if (actionBusy || run.readOnly) return;
    const request = resumeRequest(projectId, runId, mode, step);
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await window.benri.resumeAutopilot(request);
      if (!res.ok) setActionError(res.error);
      else if (res.run) applyRunSnapshot(res.run);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleCommitAndPush = async (step: AutopilotStepRun) => {
    if (actionBusy || run.readOnly || !workspaceId) return;
    const accountId =
      accountForHarness?.(step.harness) ||
      workspaceAgents.find((agent) => agent.agentType === step.harness && agent.accountId)
        ?.accountId ||
      undefined;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await window.benri.createWorkspaceAgent({
        projectId,
        workspaceId,
        runtime: 'benri',
        agent: step.harness,
        reasoningEffort: efforts[step.harness],
        title: COMMIT_AND_PUSH_TITLE,
        prompt: COMMIT_AND_PUSH_PROMPT,
        accountId,
      });
      if (!res.ok) setActionError(res.error);
      else if (res.surface === 'chat') onOpenAgent(res.agent, row.workspaceName, workspaceId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleArchive = async () => {
    if (actionBusy || run.readOnly || run.status === 'running') return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await window.benri.archiveAutopilotRun(projectId, run.runId);
      if (!res.ok) setActionError(res.error);
      else onArchived();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const activeFollowup = hasActiveFollowup(run, workspaceAgents);

  return (
    <div className="autopilot-run-page">
      <header className="autopilot-run-header">
        <div>
          <div className="autopilot-run-title-row">
            <Workflow size={18} style={{ color: 'var(--accent-hover)' }} />
            <h2>{run.flowName}</h2>
            {runStatusBadge(run.status)}
            {activeFollowup && (
              <span className="badge badge-blue">
                <Loader2 size={11} className="spin" /> Follow-up working
              </span>
            )}
            {run.readOnly && <span className="badge badge-gray">Read-only</span>}
          </div>
          <div className="autopilot-run-sub">
            <span>{row.workspaceName}</span>
            <span className="mono">{run.runId}</span>
            {run.updatedAt && (
              <span>Updated {formatTime(new Date(run.updatedAt * 1000).toISOString())}</span>
            )}
          </div>
        </div>

        <div className="autopilot-run-actions">
          {run.status === 'running' && !run.readOnly && (
            <button
              type="button"
              className="btn autopilot-stop-btn"
              disabled={actionBusy}
              onClick={() => void handleStop()}
            >
              {actionBusy ? <Loader2 size={14} className="spin" /> : <Square size={13} />}
              {run.steps.some((step) =>
                step.jobs?.some((job) => job.status === 'running' || job.status === 'queued')
              )
                ? 'Stop agents and jobs'
                : 'Stop & Kill Agents'}
            </button>
          )}
          {run.status !== 'running' && !run.readOnly && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={actionBusy}
              onClick={() => void handleArchive()}
            >
              <Archive size={13} /> Dismiss run
            </button>
          )}
        </div>
      </header>

      {(actionError || streamError) && (
        <div className="banner banner-error" role="alert">
          <div className="banner-body">
            <AlertTriangle size={15} />
            <div className="banner-detail">{actionError || streamError}</div>
          </div>
        </div>
      )}

      {run.status === 'failed' && run.error && (
        <div className="banner banner-error" role="alert">
          <div className="banner-body">
            <XCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <div className="banner-title">Autopilot halted due to an error</div>
              <div className="banner-detail">{run.error}</div>
            </div>
          </div>
        </div>
      )}

      {run.context && (
        <div className="autopilot-run-context">
          <strong>Workspace context</strong>
          <div style={{ whiteSpace: 'pre-wrap' }}>{run.context}</div>
        </div>
      )}

      <div className="autopilot-timeline">
        {run.steps.map((step) => (
          <StepCard
            key={`${run.runId}-${step.index}-${step.attempts.length}`}
            projectId={projectId}
            step={step}
            run={run}
            busy={actionBusy}
            dirtyReview={dirtyReviewStep?.index === step.index ? dirtyReview : null}
            workspaceName={row.workspaceName}
            workspaceAgents={workspaceAgents}
            projectWorkspaces={projectWorkspaces}
            onOpenAgent={onOpenAgent}
            onSelectWorkspace={onSelectWorkspace}
            onResume={(mode, step) => void handleResume(mode, step)}
            onCommitAndPush={workspaceId ? (s) => void handleCommitAndPush(s) : undefined}
          />
        ))}
      </div>
    </div>
  );
}
