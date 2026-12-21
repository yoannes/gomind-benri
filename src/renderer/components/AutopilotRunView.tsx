import {
  AlertTriangle,
  Archive,
  Ban,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FastForward,
  Link2,
  Loader2,
  MessagesSquare,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Square,
  Workflow,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  AutopilotResumeRequest,
  AutopilotRunInfo,
  AutopilotStepRun,
} from '../../shared/autopilot';
import { type OrcaAgentInfo, type OrcaWorkspaceInfo, providerLabel } from '../../shared/types';
import { formatTime } from '../format-time';
import type { AutopilotRow } from '../workspace-sessions';
import { JobList } from './JobList';
import { ProviderIcon } from './ProviderIcon';
import { ReviewDetails } from './ReviewDetails';
import { StepProgress } from './StepProgress';
import './autopilot.css';

interface Props {
  row: AutopilotRow;
  projectId: string;
  workspaceAgents: OrcaAgentInfo[];
  projectWorkspaces: OrcaWorkspaceInfo[];
  onOpenAgent: (agent: OrcaAgentInfo, workspaceName: string, workspaceId: string | null) => void;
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
  workspaceAgents: OrcaAgentInfo[]
): OrcaAgentInfo {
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
  workspaceName: string;
  workspaceAgents: OrcaAgentInfo[];
  projectWorkspaces: OrcaWorkspaceInfo[];
  onOpenAgent: Props['onOpenAgent'];
  onSelectWorkspace?: (workspaceId: string) => void;
  onResume: (mode: AutopilotResumeRequest['mode'], step: AutopilotStepRun) => void;
}

function passVerdictHeading(step: AutopilotStepRun): string {
  if (step.stepType === 'code_review')
    return step.state === 'bypassed' ? 'Review bypassed' : 'Review complete';
  if (step.stepType === 'depend_on') {
    return step.state === 'bypassed' ? 'Wait skipped' : 'Dependency satisfied';
  }
  return `Judge (${providerLabel(step.evaluatorHarness)}): PASS`;
}

function failVerdictHeading(step: AutopilotStepRun): string {
  if (step.stepType === 'code_review') return 'Code review stopped';
  if (step.stepType === 'depend_on') return 'Dependency failed';
  if (step.evaluatorSessionId) {
    return `Judge (${providerLabel(step.evaluatorHarness)}): ${step.needsInput ? 'NEEDS INPUT' : 'FAIL'}`;
  }
  const exitNote = step.exitCode !== null && step.exitCode !== 0 ? ` (exit ${step.exitCode})` : '';
  return `Step failed${exitNote}`;
}

function StepVerdictBox({ step }: { step: AutopilotStepRun }) {
  if (step.stepType === 'code_review' && step.state === 'running' && step.waitSummary) {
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
        <span>Judge ({providerLabel(step.evaluatorHarness)}) is analyzing the step output…</span>
      </div>
    );
  }
  if ((step.state === 'passed' || step.state === 'bypassed') && step.verdictReason) {
    return (
      <div className="autopilot-verdict-box pass">
        <strong>{passVerdictHeading(step)}</strong>
        <span>{step.verdictReason}</span>
      </div>
    );
  }
  if (step.state === 'failed') {
    return (
      <div className="autopilot-verdict-box fail" role="alert">
        <strong>{failVerdictHeading(step)}</strong>
        <span>{step.verdictReason || step.error || 'Step failed without details.'}</span>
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
  projectWorkspaces: OrcaWorkspaceInfo[];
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
          </div>
        ))}
      </div>
    </details>
  );
}

function StepRecovery({
  step,
  hasNextStep,
  busy,
  onResume,
}: {
  step: AutopilotStepRun;
  hasNextStep: boolean;
  busy: boolean;
  onResume: StepCardProps['onResume'];
}) {
  const recheck = step.recheckAvailable === true;
  return (
    <div className="autopilot-recovery-bar">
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
      <button
        type="button"
        className={`btn btn-sm${recheck ? '' : ' btn-primary'}`}
        disabled={busy}
        onClick={() => onResume('retry', step)}
      >
        <RotateCcw size={12} /> Retry Step {step.index + 1}
      </button>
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
            Round {step.reviewRound.number} of {step.reviewRound.limit}
          </span>
        )}
        <span>{step.arguments}</span>
      </>
    );
  return (
    <>
      <ProviderIcon provider={step.harness} />
      <span>{providerLabel(step.harness)}</span>
      <span className="mono">{step.skill}</span>
      {step.arguments && <span className="badge badge-gray mono">{step.arguments}</span>}
    </>
  );
}

function StepCard({
  projectId,
  step,
  run,
  busy,
  workspaceName,
  workspaceAgents,
  projectWorkspaces,
  onOpenAgent,
  onSelectWorkspace,
  onResume,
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

  const openChat = (sessionId: string, label: string, harness: string) => {
    const ref = makeAgentSessionRef(sessionId, label, harness, run, workspaceAgents);
    onOpenAgent(ref, workspaceName, run.worktreeId ?? null);
  };

  return (
    <article className={`autopilot-step-card state-${step.state}`}>
      <div className="autopilot-step-card-head">
        <div className="autopilot-step-card-id">
          {stepStateIcon(step.state, step.needsInput)}
          <strong>Step {step.index + 1}</strong>
          <StepTitle step={step} />
          <span className="badge badge-gray">{stepStateLabel(step)}</span>
        </div>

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
          {step.stepSessionId && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                openChat(
                  step.stepSessionId ?? '',
                  `[Autopilot] ${run.flowName} · ${step.skill}`,
                  step.harness
                )
              }
            >
              <MessagesSquare size={12} /> Open Agent Chat
            </button>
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
        </div>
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
      <StepVerdictBox step={step} />
      {step.review && (
        <ReviewDetails
          report={step.review}
          onOpen={(id, path) => openChat(id, `[Code review] ${path}`, step.harness)}
        />
      )}

      {canRecover && (
        <StepRecovery step={step} hasNextStep={hasNextStep} busy={busy} onResume={onResume} />
      )}

      <StepAttemptsDetails step={step} onOpenChat={openChat} />
    </article>
  );
}

export function AutopilotRunView({
  row,
  projectId,
  workspaceAgents,
  projectWorkspaces,
  onOpenAgent,
  onSelectWorkspace,
  onArchived,
}: Props) {
  const [liveRun, setLiveRun] = useState<AutopilotRunInfo | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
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
    const target = { projectId, runId, stepIndex: step.index };
    const request: AutopilotResumeRequest =
      mode === 'recheck'
        ? { ...target, mode, expectedAttempt: step.attempts.length + 1 }
        : { ...target, mode };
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

  return (
    <div className="autopilot-run-page">
      <header className="autopilot-run-header">
        <div>
          <div className="autopilot-run-title-row">
            <Workflow size={18} style={{ color: 'var(--accent-hover)' }} />
            <h2>{run.flowName}</h2>
            {runStatusBadge(run.status)}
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
              {run.steps.some((step) => step.jobs?.some((job) => job.status === 'running'))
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
            workspaceName={row.workspaceName}
            workspaceAgents={workspaceAgents}
            projectWorkspaces={projectWorkspaces}
            onOpenAgent={onOpenAgent}
            onSelectWorkspace={onSelectWorkspace}
            onResume={(mode, step) => void handleResume(mode, step)}
          />
        ))}
      </div>
    </div>
  );
}
