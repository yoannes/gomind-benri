import { Link2, Loader2, Play, RefreshCw, ShieldCheck, Workflow, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  type ActiveAutopilotStep,
  type AutopilotAgentConfig,
  type AutopilotConfigSnapshot,
  type AutopilotDependencyLookupResult,
  type AutopilotFlow,
  type AutopilotRunInfo,
  type AutopilotStep,
  autopilotProviders,
  effectiveEvaluator,
  expandAutopilotArguments,
  hasTaskPlaceholders,
  isReviewLoopBrokenBySkip,
  selectActiveAutopilotSteps,
} from '../../shared/autopilot';
import { unresolvedDependencyNote } from '../../shared/task-status';
import type {
  GomindTaskInfo,
  ProjectConfig,
  ProjectTasksSnapshot,
  ProviderKind,
  WorkspaceInfo,
} from '../../shared/types';
import { matchTaskToWorkspace } from '../../shared/workflow';
import { AutopilotAccountPicker } from './AutopilotAccountPicker';
import { agentLabel } from './autopilot-agent-label';
import { ProviderIcon } from './ProviderIcon';
import './autopilot.css';

interface Props {
  project: ProjectConfig;
  workspace: WorkspaceInfo;
  workspaces: WorkspaceInfo[];
  task?: GomindTaskInfo | null;
  tasksSnap?: ProjectTasksSnapshot | null;
  configSnap: AutopilotConfigSnapshot | null;
  relayConnected: boolean;
  onClose: () => void;
  onStarted: (run: AutopilotRunInfo) => void;
  onOpenExistingRun?: (run: AutopilotRunInfo) => void;
  onManageFlows: () => void;
}

function accountDisplay(project: ProjectConfig, harness: ProviderKind): string {
  const id = project[`${harness}AccountId`];
  if (!id) return project.sharedRelay ? 'Choose an account in AI providers' : 'Server default';
  return project[`${harness}AccountLabel`] || 'Benri account';
}

function workspaceLiveStatus(ws: WorkspaceInfo): string {
  if (ws.autopilot && !ws.autopilot.archived) {
    if (ws.autopilot.status === 'running') {
      return `Autopilot ${(ws.autopilot.currentStepIndex ?? 0) + 1}/${ws.autopilot.steps.length}`;
    }
    if (ws.autopilot.status === 'failed') return 'Autopilot failed';
  }
  const activeAgent = ws.agents.find((a) => !a.archived && a.state === 'working');
  if (activeAgent) return `${activeAgent.agentType ?? 'Agent'} working`;
  const blockedAgent = ws.agents.find(
    (a) => !a.archived && (a.state === 'waiting' || a.state === 'blocked')
  );
  if (blockedAgent) return `${blockedAgent.agentType ?? 'Agent'} needs input`;
  return 'Idle / done';
}

interface AutoDepResolution {
  workspaceIds: string[];
  notes: string[];
}

function matchDependencyWorkspace(
  depId: string,
  depTask: GomindTaskInfo | undefined,
  otherWorkspaces: WorkspaceInfo[],
  config: ProjectTasksSnapshot['config']
): WorkspaceInfo | undefined {
  if (config) {
    return otherWorkspaces.find((ws) =>
      matchTaskToWorkspace({ id: depTask?.id ?? depId }, ws, config)
    );
  }
  const needle = depId.toLowerCase();
  return otherWorkspaces.find(
    (ws) =>
      ws.name.toLowerCase().includes(needle) || (ws.branch?.toLowerCase().includes(needle) ?? false)
  );
}

function resolveAutoDependencies(
  task: GomindTaskInfo | null | undefined,
  workspaces: WorkspaceInfo[],
  tasksSnap: ProjectTasksSnapshot | null | undefined,
  selfWorkspaceId: string
): AutoDepResolution {
  const depIds = task?.dependsOn ?? [];
  if (depIds.length === 0) return { workspaceIds: [], notes: [] };
  const config = tasksSnap?.config ?? null;
  const tasks = tasksSnap?.tasks ?? [];
  const otherWorkspaces = workspaces.filter((ws) => ws.id !== selfWorkspaceId && Boolean(ws.path));
  const workspaceIds: string[] = [];
  const notes: string[] = [];

  for (const depId of depIds) {
    const depTask = tasks.find((t) => t.id.toLowerCase() === depId.toLowerCase());
    const matched = matchDependencyWorkspace(depId, depTask, otherWorkspaces, config);
    if (matched) {
      if (!workspaceIds.includes(matched.id)) workspaceIds.push(matched.id);
    } else {
      notes.push(unresolvedDependencyNote(depId, depTask, config));
    }
  }
  return { workspaceIds, notes };
}

function WorkspaceDependencyPicker({
  selectedIds,
  candidates,
  disabled,
  loading,
  notes,
  statusHint,
  placeholder,
  onChange,
}: {
  selectedIds: string[];
  candidates: WorkspaceInfo[];
  disabled: boolean;
  loading?: boolean;
  notes?: string[];
  statusHint?: string | null;
  placeholder: string;
  onChange: (nextIds: string[]) => void;
}) {
  const available = candidates.filter((ws) => !selectedIds.includes(ws.id));
  const selected = selectedIds
    .map((wsId) => candidates.find((ws) => ws.id === wsId))
    .filter((ws): ws is WorkspaceInfo => Boolean(ws));
  const hint = notes && notes.length > 0 ? notes.join(' · ') : statusHint;

  return (
    <div className="autopilot-dep-picker">
      {selected.length > 0 && (
        <div className="autopilot-dep-chips">
          {selected.map((ws) => (
            <span key={ws.id} className="autopilot-dep-chip">
              <Link2 size={11} style={{ color: 'var(--amber)' }} />
              <strong>{ws.name}</strong>
              {ws.branch && <span className="mono">{ws.branch}</span>}
              <span style={{ color: 'var(--text-secondary)' }}>· {workspaceLiveStatus(ws)}</span>
              <button
                type="button"
                aria-label={`Remove dependency ${ws.name}`}
                disabled={disabled}
                onClick={() => onChange(selectedIds.filter((item) => item !== ws.id))}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      <select
        value=""
        disabled={disabled || available.length === 0}
        onChange={(e) => {
          if (e.target.value) onChange([...selectedIds, e.target.value]);
        }}
      >
        <option value="">
          {available.length === 0 ? 'No other workspaces available' : placeholder}
        </option>
        {available.map((ws) => (
          <option key={ws.id} value={ws.id}>
            {ws.name}
            {ws.branch ? ` (${ws.branch})` : ''} — {workspaceLiveStatus(ws)}
          </option>
        ))}
      </select>
      {hint && (
        <div
          className="autopilot-dep-hint"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
        >
          {loading && <Loader2 size={11} className="spin" />}
          <span>{hint}</span>
        </div>
      )}
    </div>
  );
}

function matchPinnedWorkspace(target: string, candidates: WorkspaceInfo[]): string[] {
  const needle = target.trim().toLowerCase();
  if (!needle) return [];
  const exact = candidates.find(
    (ws) =>
      ws.id === target || ws.name.toLowerCase() === needle || ws.branch?.toLowerCase() === needle
  );
  return exact ? [exact.id] : [];
}

function initialStepDepsForFlow(
  flow: AutopilotFlow | null,
  autoWorkspaceIds: string[],
  candidates: WorkspaceInfo[]
): Record<number, string[]> {
  if (!flow) return {};
  const map: Record<number, string[]> = {};
  flow.steps.forEach((step, idx) => {
    if (step.type === 'depend_on') {
      map[idx] = step.workspace
        ? matchPinnedWorkspace(step.workspace, candidates)
        : [...autoWorkspaceIds];
    }
  });
  return map;
}

function stepToggleLabel(step: AutopilotStep, displayNumber: number): string {
  if (step.type === 'depend_on') {
    return `Include step ${displayNumber}: ${step.label || 'Depend on workspace'}`;
  }
  if (step.type === 'code_review') {
    return `Include step ${displayNumber}: Code review`;
  }
  return `Include step ${displayNumber}: ${step.skill}`;
}

function StepToggle({
  checked,
  disabled,
  displayNumber,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled: boolean;
  displayNumber: number;
  label: string;
  onToggle: () => void;
}) {
  return (
    <label className="autopilot-step-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={onToggle}
      />
      <span className="autopilot-step-num">{displayNumber}</span>
    </label>
  );
}

function DependOnLaunchItem({
  step,
  displayNumber,
  skipped,
  selectedDepIds,
  candidates,
  autoNotes,
  depLoading,
  depStatusHint,
  submitting,
  onToggleSkip,
  onRefreshDeps,
  onDepsChange,
}: {
  step: Extract<AutopilotStep, { type: 'depend_on' }>;
  displayNumber: number;
  skipped: boolean;
  selectedDepIds: string[];
  candidates: WorkspaceInfo[];
  autoNotes: string[];
  depLoading: boolean;
  depStatusHint: string | null;
  submitting: boolean;
  onToggleSkip: () => void;
  onRefreshDeps: () => void;
  onDepsChange: (ids: string[]) => void;
}) {
  const pinnedNote =
    step.workspace && selectedDepIds.length === 0
      ? [`Configured workspace "${step.workspace}" is not currently open.`]
      : [];
  const isAuto = !step.workspace;
  return (
    <div className={skipped ? 'autopilot-invoke-step is-skipped' : 'autopilot-invoke-step'}>
      <div className="autopilot-invoke-step-top">
        <StepToggle
          checked={!skipped}
          disabled={submitting}
          displayNumber={displayNumber}
          label={stepToggleLabel(step, displayNumber)}
          onToggle={onToggleSkip}
        />
        <Link2 size={13} style={{ color: 'var(--amber)' }} />
        <strong className="autopilot-step-title">Depend on workspace</strong>
        {step.label && <span className="badge badge-gray">{step.label}</span>}
        {skipped && <span className="badge badge-gray">Skipped</span>}
        {!skipped && isAuto && selectedDepIds.length > 0 && (
          <span className="badge badge-blue">Auto from GoMind</span>
        )}
        {!skipped && isAuto && (
          <button
            type="button"
            className="btn btn-icon btn-sm"
            style={{ marginLeft: 'auto' }}
            title="Re-check GoMind dependencies"
            aria-label="Re-check GoMind dependencies"
            disabled={submitting || depLoading}
            onClick={onRefreshDeps}
          >
            <RefreshCw size={11} className={depLoading ? 'spin' : ''} />
          </button>
        )}
      </div>
      {!skipped && (
        <WorkspaceDependencyPicker
          selectedIds={selectedDepIds}
          candidates={candidates}
          disabled={submitting}
          loading={isAuto && depLoading}
          notes={isAuto ? autoNotes : pinnedNote}
          statusHint={isAuto ? depStatusHint : null}
          placeholder="Add workspace to wait for…"
          onChange={onDepsChange}
        />
      )}
    </div>
  );
}

function CodeReviewLaunchItem({
  step,
  displayNumber,
  skipped,
  roundsDowngraded,
  accountLabel,
  submitting,
  onToggleSkip,
}: {
  step: Extract<AutopilotStep, { type: 'code_review' }>;
  displayNumber: number;
  skipped: boolean;
  roundsDowngraded: boolean;
  accountLabel: (provider: ProviderKind) => string;
  submitting: boolean;
  onToggleSkip: () => void;
}) {
  return (
    <div className={skipped ? 'autopilot-invoke-step is-skipped' : 'autopilot-invoke-step'}>
      <div className="autopilot-invoke-step-top">
        <StepToggle
          checked={!skipped}
          disabled={submitting}
          displayNumber={displayNumber}
          label={stepToggleLabel(step, displayNumber)}
          onToggle={onToggleSkip}
        />
        <strong className="autopilot-step-title">Code review</strong>
        <span className="badge badge-gray">
          {step.autoFix === false ? 'Review only' : 'Fix and commit locally'}
        </span>
        {skipped && <span className="badge badge-gray">Skipped</span>}
        {step.autoFix !== false && (
          <>
            <ProviderIcon provider={step.harness} />
            <span>{agentLabel(step)}</span>
            <span className="autopilot-account-pill">{accountLabel(step.harness)}</span>
          </>
        )}
      </div>
      {!skipped && (
        <div className="autopilot-chain-sub">
          Requires a clean branch. Sends matching source files and rules to TypeSafe Jev.
          {step.baseBranch && ` Base branch ${step.baseBranch}.`}
          {roundsDowngraded
            ? ' Multi-round loop disabled for this run because an adjacent skill is skipped (runs once).'
            : step.maxRounds && step.maxRounds > 1
              ? ` Up to ${step.maxRounds} rounds including the adjacent repair and verification skills. Stops on success.`
              : null}
        </div>
      )}
    </div>
  );
}

function LaunchStepItem({
  step,
  displayNumber,
  skipped,
  roundsDowngraded,
  accountLabel,
  taskId,
  depBranch,
  override,
  selectedDepIds,
  candidates,
  autoNotes,
  depLoading,
  depStatusHint,
  submitting,
  onToggleSkip,
  onRefreshDeps,
  onOverrideChange,
  onDepsChange,
}: {
  step: AutopilotStep;
  displayNumber: number;
  skipped: boolean;
  roundsDowngraded: boolean;
  accountLabel: (provider: ProviderKind) => string;
  taskId: string | null;
  depBranch: string | null;
  override: string | undefined;
  selectedDepIds: string[];
  candidates: WorkspaceInfo[];
  autoNotes: string[];
  depLoading: boolean;
  depStatusHint: string | null;
  submitting: boolean;
  onToggleSkip: () => void;
  onRefreshDeps: () => void;
  onOverrideChange: (value: string) => void;
  onDepsChange: (ids: string[]) => void;
}) {
  if (step.type === 'depend_on') {
    return (
      <DependOnLaunchItem
        step={step}
        displayNumber={displayNumber}
        skipped={skipped}
        selectedDepIds={selectedDepIds}
        candidates={candidates}
        autoNotes={autoNotes}
        depLoading={depLoading}
        depStatusHint={depStatusHint}
        submitting={submitting}
        onToggleSkip={onToggleSkip}
        onRefreshDeps={onRefreshDeps}
        onDepsChange={onDepsChange}
      />
    );
  }
  if (step.type === 'code_review') {
    return (
      <CodeReviewLaunchItem
        step={step}
        displayNumber={displayNumber}
        skipped={skipped}
        roundsDowngraded={roundsDowngraded}
        accountLabel={accountLabel}
        submitting={submitting}
        onToggleSkip={onToggleSkip}
      />
    );
  }
  const raw = override !== undefined ? override : (step.arguments ?? '');
  const expanded = expandAutopilotArguments(raw, taskId, depBranch);
  const needsOverride = !skipped && hasTaskPlaceholders(expanded);
  return (
    <div className={skipped ? 'autopilot-invoke-step is-skipped' : 'autopilot-invoke-step'}>
      <div className="autopilot-invoke-step-top">
        <StepToggle
          checked={!skipped}
          disabled={submitting}
          displayNumber={displayNumber}
          label={stepToggleLabel(step, displayNumber)}
          onToggle={onToggleSkip}
        />
        <ProviderIcon provider={step.harness} />
        <strong>{agentLabel(step)}</strong>
        <span className="mono autopilot-step-title">{step.skill}</span>
        {!needsOverride && expanded.trim() && (
          <span className="badge badge-gray mono">{expanded}</span>
        )}
        {skipped && <span className="badge badge-gray">Skipped</span>}
        <span className="autopilot-account-pill">{accountLabel(step.harness)}</span>
      </div>
      {!skipped && step.expectedOutput && (
        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
          Expected: {step.expectedOutput}
        </div>
      )}
      {needsOverride && (
        <input
          type="text"
          className="mono"
          placeholder={`Replace ${step.arguments} (workspace has no linked task)`}
          value={override ?? ''}
          disabled={submitting}
          onChange={(e) => onOverrideChange(e.target.value)}
        />
      )}
    </div>
  );
}

function firstBranchFor(ids: string[], candidates: WorkspaceInfo[]): string | null {
  for (const id of ids) {
    const branch = candidates.find((ws) => ws.id === id)?.branch;
    if (branch) return branch;
  }
  return null;
}

function LaunchGuardView({
  relayConnected,
  activeRun,
  projectName,
  onClose,
  onOpenExistingRun,
  onManageFlows,
}: {
  relayConnected: boolean;
  activeRun: AutopilotRunInfo | null;
  projectName: string;
  onClose: () => void;
  onOpenExistingRun?: (run: AutopilotRunInfo) => void;
  onManageFlows: () => void;
}) {
  if (!relayConnected) {
    return (
      <div style={{ padding: '14px 20px 18px', display: 'grid', gap: 12 }}>
        <p className="skill-warn" role="status">
          Autopilot runs exclusively on the server-side relay. Wait for Relay to connect before
          starting a flow.
        </p>
        <footer className="skill-picker-foot">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    );
  }
  if (activeRun) {
    return (
      <div style={{ padding: '14px 20px 18px', display: 'grid', gap: 12 }}>
        <p className="skill-warn" role="status">
          Autopilot "{activeRun.flowName}" is already running in this workspace. Only one Autopilot
          run can be active per workspace at a time.
        </p>
        <footer className="skill-picker-foot">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          {onOpenExistingRun && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onOpenExistingRun(activeRun)}
            >
              <Workflow size={13} /> Open running Autopilot
            </button>
          )}
        </footer>
      </div>
    );
  }
  return (
    <div style={{ padding: '14px 20px 18px', display: 'grid', gap: 12 }}>
      <p style={{ color: 'var(--text-secondary)' }}>
        No Autopilot flows are configured in <code>benri.yaml</code> for {projectName} yet.
      </p>
      <footer className="skill-picker-foot">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" onClick={onManageFlows}>
          <Workflow size={13} /> Create Autopilot flow
        </button>
      </footer>
    </div>
  );
}

function buildLaunchStartRequest(params: {
  projectId: string;
  workspaceId: string;
  flowId: string;
  serverDefaultProviders: ProviderKind[];
  context: string;
  overrides: Record<number, string>;
  hasExplicitDependOn: boolean;
  stepDeps: Record<number, string[]>;
  preWaitIds: string[];
  skippedSteps: number[];
}) {
  return {
    projectId: params.projectId,
    workspaceId: params.workspaceId,
    flowId: params.flowId,
    serverDefaultProviders: params.serverDefaultProviders,
    context: params.context.trim() || undefined,
    argumentOverrides: Object.keys(params.overrides).length > 0 ? params.overrides : undefined,
    stepDependencies: params.hasExplicitDependOn ? params.stepDeps : undefined,
    waitForWorkspaceIds:
      !params.hasExplicitDependOn && params.preWaitIds.length > 0 ? params.preWaitIds : undefined,
    skipStepIndices: params.skippedSteps.length > 0 ? params.skippedSteps : undefined,
  };
}

function AutoPreWaitRow({
  preWaitIds,
  autoMatched,
  depLoading,
  depStatusHint,
  candidates,
  autoNotes,
  submitting,
  onRefreshDeps,
  onChange,
  onRemove,
}: {
  preWaitIds: string[];
  autoMatched: boolean;
  depLoading: boolean;
  depStatusHint: string | null;
  candidates: WorkspaceInfo[];
  autoNotes: string[];
  submitting: boolean;
  onRefreshDeps: () => void;
  onChange: (ids: string[]) => void;
  onRemove: () => void;
}) {
  return (
    <div className="autopilot-invoke-step">
      <div className="autopilot-invoke-step-top">
        <span className="autopilot-step-num">1</span>
        <Link2 size={13} style={{ color: 'var(--amber)' }} />
        <strong>Depend on workspace</strong>
        {autoMatched && <span className="badge badge-blue">Auto from GoMind</span>}
        <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            title="Re-check GoMind dependencies"
            aria-label="Re-check GoMind dependencies"
            disabled={submitting || depLoading}
            onClick={onRefreshDeps}
          >
            <RefreshCw size={11} className={depLoading ? 'spin' : ''} />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            title="Remove wait step"
            aria-label="Remove wait step"
            disabled={submitting}
            onClick={onRemove}
          >
            <X size={12} />
          </button>
        </div>
      </div>
      <WorkspaceDependencyPicker
        selectedIds={preWaitIds}
        candidates={candidates}
        disabled={submitting}
        loading={depLoading}
        notes={autoNotes}
        statusHint={depStatusHint}
        placeholder="Add workspace to wait for…"
        onChange={onChange}
      />
    </div>
  );
}

function isAutoDependStepVisible(
  step: AutopilotStep,
  selectedDepIds: string[],
  manualDependOnOpen: boolean,
  autoNotes: string[]
): boolean {
  if (step.type !== 'depend_on') return true;
  if (step.workspace) return true;
  return selectedDepIds.length > 0 || manualDependOnOpen || autoNotes.length > 0;
}

function stepKeySignature(step: AutopilotStep): string {
  if (step.type === 'depend_on') {
    return `depend_on:${step.workspace ?? ''}:${step.label ?? ''}`;
  }
  return `${step.harness}:${step.type === 'skill' ? step.skill : step.type}`;
}

function toggleSkippedIndex(prev: number[], stepIdx: number): number[] {
  return prev.includes(stepIdx)
    ? prev.filter((item) => item !== stepIdx)
    : [...prev, stepIdx].sort((a, b) => a - b);
}

function startButtonLabel(
  submitting: boolean,
  enabledVisibleCount: number,
  visibleStepCount: number
): string {
  if (submitting) return 'Starting…';
  if (enabledVisibleCount < visibleStepCount) {
    return `Start Autopilot (${enabledVisibleCount} of ${visibleStepCount})`;
  }
  return 'Start Autopilot';
}

function LaunchSequenceList({
  selectedFlow,
  skippedSet,
  hasActiveSkills,
  accountLabel,
  taskId,
  showPreWaitRow,
  manualDependOnOpen,
  preWaitIds,
  autoMatched,
  depLoading,
  depStatusHint,
  overrides,
  stepDeps,
  candidates,
  autoNotes,
  submitting,
  hasWorkSteps,
  evaluator,
  onToggleSkip,
  onRefreshDeps,
  onPreWaitChange,
  onPreWaitRemove,
  onOverrideChange,
  onDepsChange,
}: {
  selectedFlow: AutopilotFlow;
  skippedSet: ReadonlySet<number>;
  hasActiveSkills: boolean;
  accountLabel: (provider: ProviderKind) => string;
  taskId: string | null;
  showPreWaitRow: boolean;
  manualDependOnOpen: boolean;
  preWaitIds: string[];
  autoMatched: boolean;
  depLoading: boolean;
  depStatusHint: string | null;
  overrides: Record<number, string>;
  stepDeps: Record<number, string[]>;
  candidates: WorkspaceInfo[];
  autoNotes: string[];
  submitting: boolean;
  hasWorkSteps: boolean;
  evaluator: AutopilotAgentConfig;
  onToggleSkip: (stepIdx: number) => void;
  onRefreshDeps: () => void;
  onPreWaitChange: (ids: string[]) => void;
  onPreWaitRemove: () => void;
  onOverrideChange: (stepIdx: number, value: string) => void;
  onDepsChange: (stepIdx: number, ids: string[]) => void;
}) {
  const seen = new Map<string, number>();
  let runningDepBranch = showPreWaitRow ? firstBranchFor(preWaitIds, candidates) : null;
  let visibleNum = showPreWaitRow ? 1 : 0;
  return (
    <div className="autopilot-invoke-steps">
      {showPreWaitRow && (
        <AutoPreWaitRow
          preWaitIds={preWaitIds}
          autoMatched={autoMatched}
          depLoading={depLoading}
          depStatusHint={depStatusHint}
          candidates={candidates}
          autoNotes={autoNotes}
          submitting={submitting}
          onRefreshDeps={onRefreshDeps}
          onChange={onPreWaitChange}
          onRemove={onPreWaitRemove}
        />
      )}
      {selectedFlow.steps.map((step, stepIdx) => {
        const sig = stepKeySignature(step);
        const count = (seen.get(sig) ?? 0) + 1;
        seen.set(sig, count);
        const chosen = stepDeps[stepIdx] ?? [];
        if (hasWorkSteps && !isAutoDependStepVisible(step, chosen, manualDependOnOpen, autoNotes)) {
          return null;
        }
        visibleNum += 1;
        const skipped = skippedSet.has(stepIdx);
        if (!skipped && step.type === 'depend_on') {
          runningDepBranch = firstBranchFor(chosen, candidates) ?? runningDepBranch;
        }
        return (
          <LaunchStepItem
            key={`${selectedFlow.id}:${sig}:${count}`}
            step={step}
            displayNumber={visibleNum}
            skipped={skipped}
            roundsDowngraded={
              !skipped && isReviewLoopBrokenBySkip(selectedFlow.steps, stepIdx, skippedSet)
            }
            accountLabel={accountLabel}
            taskId={taskId}
            depBranch={runningDepBranch}
            override={overrides[stepIdx]}
            selectedDepIds={chosen}
            candidates={candidates}
            autoNotes={autoNotes}
            depLoading={depLoading}
            depStatusHint={depStatusHint}
            submitting={submitting}
            onToggleSkip={() => onToggleSkip(stepIdx)}
            onRefreshDeps={onRefreshDeps}
            onOverrideChange={(value) => onOverrideChange(stepIdx, value)}
            onDepsChange={(ids) => onDepsChange(stepIdx, ids)}
          />
        );
      })}
      {hasActiveSkills && (
        <div className="autopilot-invoke-step">
          <div className="autopilot-invoke-step-top">
            <ShieldCheck size={14} style={{ color: 'var(--accent-hover)' }} />
            <strong>Judge after each skill step:</strong>
            <ProviderIcon provider={evaluator.harness} />
            <span>{agentLabel(evaluator)}</span>
            <span className="autopilot-account-pill">{accountLabel(evaluator.harness)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

interface LiveDepState {
  loading: boolean;
  workspaceIds: string[];
  notes: string[];
  statusHint: string | null;
  refresh: () => void;
}

function buildGomindStatusHint(
  res: AutopilotDependencyLookupResult | null,
  loading: boolean
): string | null {
  if (loading) return 'Checking GoMind for depends_on / blocked_by links…';
  if (!res) return null;
  if (!res.ok && res.error) return `GoMind lookup failed: ${res.error}`;
  if (!res.checkedGomind) return null;
  if (res.matchedWorkspaceIds.length > 0) return null;
  if (res.notes.length > 0) return null;
  const predLabel = res.predicates.length > 0 ? res.predicates.join(' / ') : 'depends_on';
  if (res.taskId) {
    return `Checked GoMind for ${res.taskId}: no ${predLabel} links found.`;
  }
  return 'Checked GoMind: workspace is not linked to a GoMind task.';
}

function useLiveAutopilotDependencies(
  projectId: string,
  workspaceId: string,
  cached: AutoDepResolution
): LiveDepState {
  const [live, setLive] = useState<AutopilotDependencyLookupResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void nonce;
    void window.benri
      .resolveAutopilotDependencies(projectId, workspaceId)
      .then((res) => {
        if (!cancelled) setLive(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLive({
            ok: false,
            checkedGomind: false,
            taskId: null,
            predicates: [],
            dependsOnTaskIds: [],
            matchedWorkspaceIds: [],
            notes: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, workspaceId, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const workspaceIds = live?.ok ? live.matchedWorkspaceIds : cached.workspaceIds;
  const notes = live?.ok ? live.notes : cached.notes;
  const statusHint = buildGomindStatusHint(live, loading);
  return { loading, workspaceIds, notes, statusHint, refresh };
}

function AddPreWaitBar({
  disabled,
  loading,
  notes,
  statusHint,
  onRefreshDeps,
  onAdd,
}: {
  disabled: boolean;
  loading: boolean;
  notes: string[];
  statusHint: string | null;
  onRefreshDeps: () => void;
  onAdd: () => void;
}) {
  const hint = notes.length > 0 ? notes.join(' · ') : statusHint;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="btn btn-sm" disabled={disabled} onClick={onAdd}>
        <Link2 size={12} /> Add depend on workspace
      </button>
      {hint && (
        <span
          className="autopilot-dep-hint"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
        >
          {loading && <Loader2 size={11} className="spin" />}
          {hint}
        </span>
      )}
      <button
        type="button"
        className="btn btn-icon btn-sm"
        title="Re-check GoMind dependencies"
        aria-label="Re-check GoMind dependencies"
        disabled={loading}
        onClick={onRefreshDeps}
      >
        <RefreshCw size={11} className={loading ? 'spin' : ''} />
      </button>
    </div>
  );
}

function hasAnyRunnableStep(params: {
  activeSteps: ActiveAutopilotStep[];
  hasExplicitDependOn: boolean;
  hasWorkSteps: boolean;
  preWaitOpen: boolean;
  preWaitIds: string[];
  stepDeps: Record<number, string[]>;
}): boolean {
  if (params.activeSteps.some((entry) => entry.step.type !== 'depend_on')) return true;
  if (!params.hasExplicitDependOn && params.preWaitOpen && params.preWaitIds.length > 0) {
    return true;
  }
  return params.activeSteps.some(
    (entry) =>
      entry.step.type === 'depend_on' &&
      (!params.hasWorkSteps || (params.stepDeps[entry.stepIndex]?.length ?? 0) > 0)
  );
}

function computeFlowLaunchFlags(params: {
  flow: AutopilotFlow;
  activeSteps: ActiveAutopilotStep[];
  skippedSet: ReadonlySet<number>;
  stepDeps: Record<number, string[]>;
  manualDependOnOpen: boolean;
  preWaitOpen: boolean;
  preWaitIds: string[];
  notes: string[];
  overrides: Record<number, string>;
  taskId: string | null;
}) {
  const { flow, activeSteps, skippedSet, stepDeps, manualDependOnOpen, preWaitOpen, preWaitIds } =
    params;
  const hasExplicitDependOn = flow.steps.some((step) => step.type === 'depend_on');
  const hasWorkSteps = flow.steps.some((step) => step.type !== 'depend_on');
  const hasHiddenAutoDependOn =
    hasWorkSteps &&
    flow.steps.some(
      (step, idx) =>
        step.type === 'depend_on' &&
        !isAutoDependStepVisible(step, stepDeps[idx] ?? [], manualDependOnOpen, params.notes)
    );
  const showAddDependBar =
    (!hasExplicitDependOn && !preWaitOpen) || (hasExplicitDependOn && hasHiddenAutoDependOn);
  const hasMissingTaskArgs = activeSteps.some(({ step, stepIndex }) => {
    if (step.type !== 'skill') return false;
    const raw =
      params.overrides[stepIndex] !== undefined
        ? params.overrides[stepIndex]
        : (step.arguments ?? '');
    return hasTaskPlaceholders(expandAutopilotArguments(raw, params.taskId));
  });
  let visibleStepCount = 0;
  let enabledVisibleCount = 0;
  flow.steps.forEach((step, idx) => {
    if (
      hasWorkSteps &&
      !isAutoDependStepVisible(step, stepDeps[idx] ?? [], manualDependOnOpen, params.notes)
    ) {
      return;
    }
    visibleStepCount += 1;
    if (!skippedSet.has(idx)) enabledVisibleCount += 1;
  });
  const hasRunnableSteps = hasAnyRunnableStep({
    activeSteps,
    hasExplicitDependOn,
    hasWorkSteps,
    preWaitOpen,
    preWaitIds,
    stepDeps,
  });
  return {
    hasExplicitDependOn,
    hasWorkSteps,
    showAddDependBar,
    hasMissingTaskArgs,
    visibleStepCount,
    enabledVisibleCount,
    hasRunnableSteps,
  };
}

export function AutopilotLaunchForm({
  project,
  workspace,
  workspaces,
  task,
  tasksSnap,
  configSnap,
  relayConnected,
  onClose,
  onStarted,
  onOpenExistingRun,
  onManageFlows,
}: Props) {
  const id = useId();
  const config = configSnap?.config ?? null;
  const flows = config?.flows ?? [];
  const candidates = useMemo(
    () => workspaces.filter((ws) => ws.id !== workspace.id && Boolean(ws.path)),
    [workspaces, workspace.id]
  );
  const cachedDeps = useMemo(
    () => resolveAutoDependencies(task, workspaces, tasksSnap, workspace.id),
    [task, workspaces, tasksSnap, workspace.id]
  );
  const liveDeps = useLiveAutopilotDependencies(project.id, workspace.id, cachedDeps);
  const userEditedDeps = useRef(false);

  const [flowId, setFlowId] = useState(flows[0]?.id ?? '');
  const [serverDefaults, setServerDefaults] = useState<ProviderKind[]>([]);
  const [context, setContext] = useState('');
  const [overrides, setOverrides] = useState<Record<number, string>>({});
  const [skippedSteps, setSkippedSteps] = useState<number[]>([]);
  const [stepDeps, setStepDeps] = useState<Record<number, string[]>>(() =>
    initialStepDepsForFlow(flows[0] ?? null, liveDeps.workspaceIds, candidates)
  );
  const [preWaitIds, setPreWaitIds] = useState<string[]>(() => liveDeps.workspaceIds);
  const [preWaitOpen, setPreWaitOpen] = useState(() => liveDeps.workspaceIds.length > 0);
  const [manualDependOnOpen, setManualDependOnOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedFlow = flows.find((item) => item.id === flowId) ?? flows[0] ?? null;
  const activeRun = workspace.autopilot?.status === 'running' ? workspace.autopilot : null;

  useEffect(() => {
    if (userEditedDeps.current) return;
    setStepDeps(initialStepDepsForFlow(selectedFlow, liveDeps.workspaceIds, candidates));
    setPreWaitIds(liveDeps.workspaceIds);
    if (liveDeps.workspaceIds.length > 0) setPreWaitOpen(true);
  }, [selectedFlow, liveDeps.workspaceIds, candidates]);

  if (!relayConnected || activeRun || !config || !selectedFlow) {
    return (
      <LaunchGuardView
        relayConnected={relayConnected}
        activeRun={activeRun}
        projectName={project.name}
        onClose={onClose}
        onOpenExistingRun={onOpenExistingRun}
        onManageFlows={onManageFlows}
      />
    );
  }

  const evaluator = effectiveEvaluator(config, selectedFlow);
  const skippedSet = new Set(skippedSteps);
  const activeSteps = selectActiveAutopilotSteps(selectedFlow.steps, skippedSet);
  const activeFlowSteps = activeSteps.map((entry) => entry.step);
  const accountChoices = autopilotProviders(
    { ...selectedFlow, steps: activeFlowSteps },
    evaluator.harness,
    evaluator.recoveryAttempts
  )
    .filter((provider) => !project.sharedRelay && project[`${provider}AccountId`])
    .map((provider) => ({ provider, label: accountDisplay(project, provider) }));
  const serverDefaultProviders = serverDefaults.filter((provider) =>
    accountChoices.some((choice) => choice.provider === provider)
  );
  const accountLabel = (provider: ProviderKind) =>
    serverDefaultProviders.includes(provider)
      ? 'Server default'
      : accountDisplay(project, provider);
  const taskId = task?.id ?? null;
  const {
    hasExplicitDependOn,
    hasWorkSteps,
    showAddDependBar,
    hasMissingTaskArgs,
    visibleStepCount,
    enabledVisibleCount,
    hasRunnableSteps,
  } = computeFlowLaunchFlags({
    flow: selectedFlow,
    activeSteps,
    skippedSet,
    stepDeps,
    manualDependOnOpen,
    preWaitOpen,
    preWaitIds,
    notes: liveDeps.notes,
    overrides,
    taskId,
  });

  const handleToggleSkip = (stepIdx: number) => {
    setSkippedSteps((prev) => toggleSkippedIndex(prev, stepIdx));
    setError(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || hasMissingTaskArgs || !hasRunnableSteps) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = buildLaunchStartRequest({
        projectId: project.id,
        workspaceId: workspace.id,
        flowId: selectedFlow.id,
        serverDefaultProviders,
        context,
        overrides,
        hasExplicitDependOn,
        stepDeps,
        preWaitIds: preWaitOpen ? preWaitIds : [],
        skippedSteps,
      });
      const res = await window.benri.startAutopilot(payload);
      if (!res.ok) setError(res.error);
      else onStarted(res.run);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const startLabel = startButtonLabel(submitting, enabledVisibleCount, visibleStepCount);

  return (
    <form onSubmit={(event) => void handleSubmit(event)}>
      <div className="field">
        <label htmlFor={`${id}-flow`}>Autopilot flow</label>
        <select
          id={`${id}-flow`}
          disabled={submitting}
          value={selectedFlow.id}
          onChange={(e) => {
            const nextFlow = flows.find((f) => f.id === e.target.value) ?? null;
            userEditedDeps.current = false;
            setManualDependOnOpen(false);
            setFlowId(e.target.value);
            setServerDefaults([]);
            setOverrides({});
            setSkippedSteps([]);
            setStepDeps(initialStepDepsForFlow(nextFlow, liveDeps.workspaceIds, candidates));
            setError(null);
          }}
        >
          {flows.map((flow) => (
            <option key={flow.id} value={flow.id}>
              {flow.name} ({flow.steps.length} step{flow.steps.length === 1 ? '' : 's'})
            </option>
          ))}
        </select>
      </div>

      <AutopilotAccountPicker
        choices={accountChoices}
        serverDefaults={serverDefaultProviders}
        disabled={submitting}
        onChange={(providers) => {
          setServerDefaults(providers);
          setError(null);
        }}
      />

      <div className="field">
        <span className="field-label">Execution sequence (server-side relay)</span>
        <LaunchSequenceList
          selectedFlow={selectedFlow}
          skippedSet={skippedSet}
          hasActiveSkills={activeFlowSteps.some((step) => step.type === 'skill')}
          accountLabel={accountLabel}
          taskId={taskId}
          showPreWaitRow={!hasExplicitDependOn && preWaitOpen}
          manualDependOnOpen={manualDependOnOpen}
          preWaitIds={preWaitIds}
          autoMatched={liveDeps.workspaceIds.length > 0}
          depLoading={liveDeps.loading}
          depStatusHint={liveDeps.statusHint}
          overrides={overrides}
          stepDeps={stepDeps}
          candidates={candidates}
          autoNotes={liveDeps.notes}
          submitting={submitting}
          hasWorkSteps={hasWorkSteps}
          evaluator={evaluator}
          onToggleSkip={handleToggleSkip}
          onRefreshDeps={() => {
            userEditedDeps.current = false;
            liveDeps.refresh();
          }}
          onPreWaitChange={(ids) => {
            userEditedDeps.current = true;
            setPreWaitIds(ids);
          }}
          onPreWaitRemove={() => {
            userEditedDeps.current = true;
            setPreWaitOpen(false);
            setPreWaitIds([]);
          }}
          onOverrideChange={(idx, value) => setOverrides((prev) => ({ ...prev, [idx]: value }))}
          onDepsChange={(idx, ids) => {
            userEditedDeps.current = true;
            setStepDeps((prev) => ({ ...prev, [idx]: ids }));
          }}
        />
        {showAddDependBar && (
          <AddPreWaitBar
            disabled={submitting || candidates.length === 0}
            loading={liveDeps.loading}
            notes={liveDeps.notes}
            statusHint={liveDeps.statusHint}
            onRefreshDeps={() => {
              userEditedDeps.current = false;
              liveDeps.refresh();
            }}
            onAdd={() => {
              userEditedDeps.current = true;
              if (hasExplicitDependOn) setManualDependOnOpen(true);
              else setPreWaitOpen(true);
            }}
          />
        )}
      </div>

      <div className="field">
        <label htmlFor={`${id}-context`}>Initial prompt / context (optional)</label>
        <textarea
          id={`${id}-context`}
          className="launcher-prompt"
          rows={3}
          maxLength={8192}
          disabled={submitting}
          value={context}
          onChange={(e) => setContext(e.target.value)}
          placeholder="Optional context for skill agents and code review editors…"
        />
      </div>

      {error && (
        <div className="skill-warn" role="alert">
          {error}
        </div>
      )}

      <footer className="skill-picker-foot">
        <button type="button" className="btn" onClick={onClose} disabled={submitting}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitting || hasMissingTaskArgs || !hasRunnableSteps}
          title={!hasRunnableSteps ? 'Select at least one step to run' : undefined}
        >
          {submitting ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
          {startLabel}
        </button>
      </footer>
    </form>
  );
}
