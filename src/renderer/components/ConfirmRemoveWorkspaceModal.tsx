import { AlertCircle, AlertTriangle, FolderGit2, Trash2, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { ContainerInfo, WorkspaceInfo, WorkspaceRemoveErrorCode } from '../../shared/types';
import { type RemovalChoice, readRemovalChoice } from '../workspace-preferences';
import type { PendingRemoveWorkspace, RemovalReview } from './use-workspace-removal';
import './remove-workspace-modal.css';

interface Props {
  target: PendingRemoveWorkspace;
  choiceKey: string;
  hasArchiveScript?: boolean;
  review?: RemovalReview;
  onCancel: () => void;
  onConfirm: (choice: RemovalChoice) => void;
}

function isContainerActive(c: ContainerInfo): boolean {
  return (
    c.state === 'running' ||
    c.health === 'healthy' ||
    c.health === 'running' ||
    c.health === 'starting' ||
    c.health === 'restarting' ||
    c.health === 'unhealthy'
  );
}

function summarizeWorkspace(target: PendingRemoveWorkspace) {
  const { workspace, linkedContainers } = target;
  const runningContainers = linkedContainers.filter(isContainerActive).length;
  const runningTerminals = workspace.terminals.filter((t) => t.status === 'running').length;
  const activeAgents = workspace.agents.filter(
    (a) => a.state === 'working' || a.state === 'waiting' || a.state === 'blocked'
  ).length;
  const hasReadOnlyAgent = workspace.agents.some((a) => a.readOnly);
  return {
    totalContainers: linkedContainers.length,
    runningContainers,
    runningTerminals,
    activeAgents,
    hasReadOnlyAgent,
  };
}

function activeSessionSummary(runningTerminals: number, activeAgents: number): string | null {
  const parts: string[] = [];
  if (runningTerminals > 0) {
    parts.push(`${runningTerminals} running terminal${runningTerminals === 1 ? '' : 's'}`);
  }
  if (activeAgents > 0) {
    parts.push(`${activeAgents} active agent${activeAgents === 1 ? '' : 's'}`);
  }
  return parts.length > 0 ? parts.join(' and ') : null;
}

function containerSummaryLabel(total: number, running: number): string {
  const count = running > 0 ? running : total;
  const state = running > 0 ? 'running' : 'linked';
  return `${count} ${state} container${count === 1 ? '' : 's'}`;
}

function submitLabel(force: boolean): string {
  return force ? 'Force remove workspace' : 'Remove workspace';
}

function workspaceLabel(workspace: WorkspaceInfo): string {
  if (workspace.repoName && workspace.branch) {
    return `${workspace.repoName} / ${workspace.branch}`;
  }
  return workspace.branch || workspace.name;
}

const FALLBACK_FOCUS_SELECTORS = [
  '.overview-header button',
  '.terminal-bar button',
  '.workspace-card button',
  '.section-header button',
  '.sidebar-workspace',
  '.sidebar button',
];

function isFocusable(el: HTMLElement | null): el is HTMLElement {
  return Boolean(el?.isConnected && !el.closest('[hidden]') && !el.matches(':disabled'));
}

function focusFallbackControl() {
  for (const selector of FALLBACK_FOCUS_SELECTORS) {
    for (const candidate of document.querySelectorAll<HTMLElement>(selector)) {
      if (isFocusable(candidate)) {
        candidate.focus();
        return;
      }
    }
  }
}

function OptionCheckbox({
  checked,
  highlight,
  title,
  hint,
  onChange,
}: {
  checked: boolean;
  highlight?: boolean;
  title: ReactNode;
  hint: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className={`remove-workspace-option${highlight ? ' highlight' : ''}`}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="remove-workspace-option-body">
        <span className="remove-workspace-option-title">{title}</span>
        <span className="remove-workspace-option-hint">{hint}</span>
      </span>
    </label>
  );
}

function ImpactNotices({
  summary,
  hasArchiveScript,
}: {
  summary: ReturnType<typeof summarizeWorkspace>;
  hasArchiveScript?: boolean;
}) {
  const sessionText = activeSessionSummary(summary.runningTerminals, summary.activeAgents);
  const containerLabel = containerSummaryLabel(summary.totalContainers, summary.runningContainers);

  return (
    <>
      {summary.totalContainers > 0 && (
        <div className="skill-warn remove-workspace-warn">
          <AlertTriangle size={14} />
          <span>
            <strong>{containerLabel}</strong> attached to this workspace.{' '}
            {hasArchiveScript
              ? 'Benri will run workspaceCreate.archive from benri.yaml before removing the worktree.'
              : 'Removing the worktree won’t stop or delete containers.'}
          </span>
        </div>
      )}

      {sessionText && (
        <div className="skill-warn remove-workspace-warn">
          <AlertTriangle size={14} />
          <span>
            This workspace has <strong>{sessionText}</strong>. Benri stops your running sessions and
            keeps their logs in History.
          </span>
        </div>
      )}

      {summary.hasReadOnlyAgent && (
        <div className="skill-warn remove-workspace-warn">
          <AlertTriangle size={14} />
          <span>
            Another user&apos;s private Benri agent session exists in this workspace and will be
            left untouched on the relay.
          </span>
        </div>
      )}
    </>
  );
}

interface OptionsPanelProps {
  workspace: WorkspaceInfo;
  deleteBranch: boolean;
  force: boolean;
  hasArchiveScript?: boolean;
  failureCode: WorkspaceRemoveErrorCode | null;
  onToggleDeleteBranch: (next: boolean) => void;
  onToggleForce: (next: boolean) => void;
}

function RemoveOptionsPanel({
  workspace,
  deleteBranch,
  force,
  hasArchiveScript,
  failureCode,
  onToggleDeleteBranch,
  onToggleForce,
}: OptionsPanelProps) {
  return (
    <div className="remove-workspace-options">
      {workspace.branch && (
        <OptionCheckbox
          checked={deleteBranch}
          title={
            <>
              Delete local branch <span className="mono">{workspace.branch}</span> if merged
            </>
          }
          hint="Safe delete only — unmerged local branches are preserved."
          onChange={onToggleDeleteBranch}
        />
      )}

      <OptionCheckbox
        checked={force}
        highlight={
          force || failureCode === 'uncommitted_changes' || failureCode === 'archive_failed'
        }
        title="Force remove"
        hint={
          hasArchiveScript || failureCode === 'archive_failed'
            ? 'Discard uncommitted files and continue even if workspaceCreate.archive fails.'
            : 'Discard uncommitted or untracked files in this worktree.'
        }
        onChange={onToggleForce}
      />
    </div>
  );
}

export function ConfirmRemoveWorkspaceModal({
  target,
  choiceKey,
  hasArchiveScript,
  review,
  onCancel,
  onConfirm,
}: Props) {
  const { workspace, task } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();

  const [choice, setChoice] = useState(() => review?.choice ?? readRemovalChoice(choiceKey));
  const { deleteBranch, force } = choice;

  const summary = summarizeWorkspace(target);
  const label = workspaceLabel(workspace);

  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    cancelBtn.current?.focus();
    return () => {
      if (el.open) el.close();
      if (isFocusable(trigger)) trigger.focus();
      else focusFallbackControl();
    };
  }, []);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    onConfirm(choice);
  };

  return (
    <dialog
      ref={dialog}
      className="skill-picker remove-workspace-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={onCancel}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <form onSubmit={handleSubmit}>
        <header className="skill-picker-head">
          <div>
            <h2 id={titleId}>Remove workspace?</h2>
            <p>
              {task && <span className="skill-key mono">{task.id}</span>}
              {task?.title || workspace.name}
            </p>
          </div>
          <button type="button" className="btn btn-icon" aria-label="Cancel" onClick={onCancel}>
            <X size={16} />
          </button>
        </header>

        <div className="skill-target">
          <FolderGit2 size={14} />
          <span className="mono" title={label}>
            {label}
          </span>
        </div>

        {workspace.path && <div className="remove-workspace-path mono">{workspace.path}</div>}

        <p id={descId} className="remove-workspace-summary">
          {hasArchiveScript
            ? 'This runs workspaceCreate.archive from benri.yaml and removes the Git worktree from the project host. The main checkout stays in place.'
            : 'This removes the Git worktree from the project host. The main checkout stays in place.'}
        </p>

        <ImpactNotices summary={summary} hasArchiveScript={hasArchiveScript} />

        <RemoveOptionsPanel
          workspace={workspace}
          deleteBranch={deleteBranch}
          force={force}
          hasArchiveScript={hasArchiveScript}
          failureCode={review?.failure.code ?? null}
          onToggleDeleteBranch={(next) => setChoice({ ...choice, deleteBranch: next })}
          onToggleForce={(next) => setChoice({ ...choice, force: next })}
        />

        {review && (
          <div className="banner banner-error remove-workspace-error" role="alert">
            <AlertCircle size={15} />
            <div className="banner-detail">{review.failure.error}</div>
          </div>
        )}

        <footer className="skill-picker-foot">
          <button ref={cancelBtn} type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-danger">
            <Trash2 size={13} />
            {submitLabel(force)}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
