import { AlertCircle, AlertTriangle, Box, FolderGit2, Loader2, Trash2, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type {
  ContainerInfo,
  GomindTaskInfo,
  OrcaWorkspaceInfo,
  WorkspaceRemoveErrorCode,
  WorkspaceRemoveRequest,
  WorkspaceRemoveResult,
} from '../../shared/types';
import { readRemovalChoice, rememberRemovalChoice } from '../workspace-preferences';
import './remove-workspace-modal.css';

export interface PendingRemoveWorkspace {
  projectId: string;
  workspace: OrcaWorkspaceInfo;
  task: GomindTaskInfo | null;
  linkedContainers: ContainerInfo[];
  supportsArchiveHooks: boolean;
  isStaleStack: boolean;
}

type RemoveOptions = Pick<
  WorkspaceRemoveRequest,
  'force' | 'deleteBranch' | 'runHooks' | 'allowFailedArchiveHook'
>;

interface Props {
  target: PendingRemoveWorkspace;
  choiceKey: string;
  onCancel: () => void;
  onConfirm: (options: RemoveOptions) => Promise<WorkspaceRemoveResult>;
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
  const isFolder = workspace.kind === 'folder';
  const isOrca = workspace.kind !== 'git-worktree';
  return {
    totalContainers: linkedContainers.length,
    runningContainers,
    runningTerminals,
    activeAgents,
    hasReadOnlyAgent,
    isFolder,
    isOrca,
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

function submitLabel(
  busy: boolean,
  willRunHooks: boolean,
  isFolder: boolean,
  force: boolean
): string {
  if (busy) return willRunHooks ? 'Running hooks & removing…' : 'Removing…';
  if (isFolder) return 'Remove folder workspace';
  return force ? 'Force remove workspace' : 'Remove workspace';
}

function workspaceLabel(workspace: OrcaWorkspaceInfo): string {
  if (workspace.repoName && workspace.branch) {
    return `${workspace.repoName} / ${workspace.branch}`;
  }
  return workspace.branch || workspace.name;
}

function focusFallbackControl() {
  const next = document.querySelector<HTMLElement>(
    '.workspace-card button, .section-header button, main'
  );
  next?.focus();
}

function OptionCheckbox({
  checked,
  disabled,
  highlight,
  title,
  hint,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  highlight?: boolean;
  title: ReactNode;
  hint: string;
  onChange: (next: boolean) => void;
}) {
  const className = [
    'remove-workspace-option',
    highlight ? 'highlight' : '',
    disabled ? 'disabled' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <label className={className}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="remove-workspace-option-body">
        <span className="remove-workspace-option-title">{title}</span>
        <span className="remove-workspace-option-hint">{hint}</span>
      </span>
    </label>
  );
}

function ImpactNotices({
  summary,
  supportsArchiveHooks,
  runHooks,
}: {
  summary: ReturnType<typeof summarizeWorkspace>;
  supportsArchiveHooks: boolean;
  runHooks: boolean;
}) {
  const sessionText = activeSessionSummary(summary.runningTerminals, summary.activeAgents);
  const containerLabel = containerSummaryLabel(summary.totalContainers, summary.runningContainers);
  const hooksWillRun = supportsArchiveHooks && runHooks;

  return (
    <>
      {summary.totalContainers > 0 &&
        (hooksWillRun ? (
          <div className="remove-workspace-info">
            <Box size={14} />
            <span>
              <strong>{containerLabel}</strong> — Orca will run the repository&apos;s{' '}
              <span className="mono">orca.yaml</span> archive hook before removing this workspace.
            </span>
          </div>
        ) : (
          <div className="skill-warn remove-workspace-warn">
            <AlertTriangle size={14} />
            <span>
              <strong>{containerLabel}</strong> attached to this workspace. Without archive hooks,
              containers will not be stopped automatically.
            </span>
          </div>
        ))}

      {sessionText && (
        <div className="skill-warn remove-workspace-warn">
          <AlertTriangle size={14} />
          <span>
            This workspace has <strong>{sessionText}</strong>.{' '}
            {summary.isFolder
              ? 'Sessions in Orca will be stopped.'
              : 'Running terminals and agents will be stopped (Benri logs stay in History).'}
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
  workspace: OrcaWorkspaceInfo;
  supportsArchiveHooks: boolean;
  isOrca: boolean;
  runHooks: boolean;
  deleteBranch: boolean;
  force: boolean;
  allowFailedArchiveHook: boolean;
  failureCode: WorkspaceRemoveErrorCode | null;
  busy: boolean;
  onToggleRunHooks: (next: boolean) => void;
  onToggleDeleteBranch: (next: boolean) => void;
  onToggleForce: (next: boolean) => void;
  onToggleAllowFailedHook: (next: boolean) => void;
}

function RemoveOptionsPanel({
  workspace,
  supportsArchiveHooks,
  isOrca,
  runHooks,
  deleteBranch,
  force,
  allowFailedArchiveHook,
  failureCode,
  busy,
  onToggleRunHooks,
  onToggleDeleteBranch,
  onToggleForce,
  onToggleAllowFailedHook,
}: OptionsPanelProps) {
  const isFolder = workspace.kind === 'folder';
  const showBranchOption = !isFolder && Boolean(workspace.branch);
  const showFailedHookOption =
    supportsArchiveHooks &&
    runHooks &&
    (failureCode === 'archive_hook_failed' || allowFailedArchiveHook);

  return (
    <div className="remove-workspace-options">
      {supportsArchiveHooks && (
        <OptionCheckbox
          checked={runHooks}
          disabled={busy}
          title={
            <>
              Run archive hooks (<span className="mono">orca.yaml</span>)
            </>
          }
          hint="Runs the repository's archive script first (such as stopping Docker Compose stacks)."
          onChange={onToggleRunHooks}
        />
      )}

      {showFailedHookOption && (
        <OptionCheckbox
          checked={allowFailedArchiveHook}
          disabled={busy}
          highlight={failureCode === 'archive_hook_failed' && !allowFailedArchiveHook}
          title="Remove anyway if archive hook fails"
          hint="Continues removing the workspace even if the archive hook exits with an error."
          onChange={onToggleAllowFailedHook}
        />
      )}

      {showBranchOption && (
        <OptionCheckbox
          checked={deleteBranch}
          disabled={busy}
          title={
            <>
              Delete local branch <span className="mono">{workspace.branch}</span> if merged
            </>
          }
          hint="Safe delete only — unmerged local branches are preserved."
          onChange={onToggleDeleteBranch}
        />
      )}

      {!isFolder && (
        <OptionCheckbox
          checked={force}
          disabled={busy}
          highlight={force || failureCode === 'uncommitted_changes'}
          title="Force remove"
          hint={
            isOrca
              ? 'Discard uncommitted or untracked files and skip terminal-stop proof.'
              : 'Discard uncommitted or untracked files in this worktree.'
          }
          onChange={onToggleForce}
        />
      )}
    </div>
  );
}

export function ConfirmRemoveWorkspaceModal({ target, choiceKey, onCancel, onConfirm }: Props) {
  const { workspace, task, supportsArchiveHooks } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();

  const [choice, setChoice] = useState(() => readRemovalChoice(choiceKey));
  const { runHooks, deleteBranch, force } = choice;
  const [allowFailedArchiveHook, setAllowFailedArchiveHook] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ code: WorkspaceRemoveErrorCode; error: string } | null>(
    null
  );

  const summary = summarizeWorkspace(target);
  const label = workspaceLabel(workspace);
  const willRunHooks = supportsArchiveHooks && runHooks;

  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    cancelBtn.current?.focus();
    return () => {
      if (el.open) el.close();
      if (trigger?.isConnected) trigger.focus();
      else focusFallbackControl();
    };
  }, []);

  const handleToggleRunHooks = (next: boolean) => {
    setChoice({ ...choice, runHooks: next });
    if (!next) setAllowFailedArchiveHook(false);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    // Keep hidden preferences for the next worktree, but never send them for this one.
    const options: RemoveOptions = {
      force: !summary.isFolder && force,
      deleteBranch: !summary.isFolder && Boolean(workspace.branch) && deleteBranch,
      runHooks: willRunHooks,
      allowFailedArchiveHook: willRunHooks && allowFailedArchiveHook,
    };
    try {
      const res = await rememberRemovalChoice(choiceKey, choice, onConfirm(options));
      if (!res.ok) setFailure({ code: res.code, error: res.error });
    } catch (err) {
      setFailure({
        code: 'failed',
        error: err instanceof Error ? err.message : 'Could not remove this workspace.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="skill-picker remove-workspace-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onCancel();
      }}
      onMouseDown={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <header className="skill-picker-head">
          <div>
            <h2 id={titleId}>
              {summary.isFolder ? 'Remove folder workspace?' : 'Remove workspace?'}
            </h2>
            <p>
              {task && <span className="skill-key mono">{task.id}</span>}
              {task?.title || workspace.name}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Cancel"
            disabled={busy}
            onClick={onCancel}
          >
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
          {summary.isFolder
            ? 'This removes the folder workspace entry from Orca and stops its sessions. Files on disk are kept.'
            : 'This removes the Git worktree checkout from the project host. The main repository checkout is not affected.'}
        </p>

        <ImpactNotices
          summary={summary}
          supportsArchiveHooks={supportsArchiveHooks}
          runHooks={runHooks}
        />

        <RemoveOptionsPanel
          workspace={workspace}
          supportsArchiveHooks={supportsArchiveHooks}
          isOrca={summary.isOrca}
          runHooks={runHooks}
          deleteBranch={deleteBranch}
          force={force}
          allowFailedArchiveHook={allowFailedArchiveHook}
          failureCode={failure?.code ?? null}
          busy={busy}
          onToggleRunHooks={handleToggleRunHooks}
          onToggleDeleteBranch={(next) => setChoice({ ...choice, deleteBranch: next })}
          onToggleForce={(next) => setChoice({ ...choice, force: next })}
          onToggleAllowFailedHook={setAllowFailedArchiveHook}
        />

        {failure && (
          <div className="banner banner-error remove-workspace-error" role="alert">
            <AlertCircle size={15} />
            <div className="banner-detail">{failure.error}</div>
          </div>
        )}

        <footer className="skill-picker-foot">
          <button ref={cancelBtn} type="button" className="btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-danger" disabled={busy}>
            {busy ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
            {submitLabel(busy, willRunHooks, summary.isFolder, force)}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
