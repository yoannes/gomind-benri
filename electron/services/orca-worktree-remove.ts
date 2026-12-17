import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  OrcaWorkspaceInfo,
  ProjectConfig,
  WorkspaceRemoveErrorCode,
  WorkspaceRemoveResult,
} from '../../src/shared/types';
import { orcaWorktreeSelector, runOrcaCommand } from './orca';
import { type AnyRecord, asArray, asRecord, asString, parseOrcaEnvelope } from './orca-values';

export interface OrcaWorktreeRemoveOptions {
  force?: boolean;
  deleteBranch?: boolean;
  runHooks?: boolean;
  allowFailedArchiveHook?: boolean;
}

const AMBIGUOUS_SELECTORS = new Set(['active', 'current']);

export function buildOrcaRemoveWorktreeArgs(
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'kind' | 'path'>,
  options: OrcaWorktreeRemoveOptions = {}
): string[] {
  if (options.allowFailedArchiveHook && !options.runHooks) {
    throw new Error('Allowing a failed archive hook requires running archive hooks.');
  }
  const selector = orcaWorktreeSelector(workspace).trim();
  const valueStart = selector.indexOf(':');
  const selectorValue = valueStart >= 0 ? selector.slice(valueStart + 1).trim() : '';
  if (
    !selectorValue ||
    hasControlCharacters(selector) ||
    AMBIGUOUS_SELECTORS.has(selector.toLowerCase()) ||
    AMBIGUOUS_SELECTORS.has(selectorValue.toLowerCase())
  ) {
    throw new Error('Could not build an explicit Orca workspace selector.');
  }
  const args = ['rm', '--worktree', selector];
  if (options.force) args.push('--force');
  if (options.deleteBranch && workspace.kind !== 'folder') args.push('--delete-branch');
  if (options.runHooks) {
    args.push('--run-hooks');
    if (options.allowFailedArchiveHook) args.push('--allow-failed-archive-hook');
  }
  return args;
}

function classifyOrcaRemoveError(
  errorCode: string | null,
  errorMessage: string,
  options: OrcaWorktreeRemoveOptions
): WorkspaceRemoveErrorCode {
  if (errorCode === 'worktree_archive_hook_failed') return 'archive_hook_failed';
  if (errorCode === 'worktree_root_protected' || errorCode === 'cannot_remove_main_worktree') {
    return 'root_protected';
  }
  if (errorCode === 'worktree_not_found' || errorCode === 'not_found') return 'not_found';
  if (
    !options.force &&
    (errorCode === 'worktree_dirty' ||
      errorCode === 'uncommitted_changes' ||
      /uncommitted|untracked|modified files|dirty worktree|use --force/i.test(errorMessage))
  ) {
    return 'uncommitted_changes';
  }
  return 'failed';
}

function collectOrcaWarnings(result: AnyRecord, options: OrcaWorktreeRemoveOptions): string | null {
  const warnings = asArray(result.warnings)
    .map(asString)
    .filter((item): item is string => Boolean(item));
  const single = asString(result.warning);
  if (single && !warnings.includes(single)) warnings.push(single);

  const outcome = asString(result.branchDeleteOutcome);
  if (options.deleteBranch && warnings.length === 0) {
    if (outcome === 'preserved') {
      warnings.push(
        'Workspace removed, but the local branch was kept because Orca could not confirm it is merged.'
      );
    } else if (outcome === 'checked-out') {
      warnings.push(
        'Workspace removed, but the local branch is still checked out in another worktree.'
      );
    }
  }
  return warnings.length > 0 ? warnings.join(' ') : null;
}

function buildOrcaRemoveSuccess(
  result: AnyRecord,
  options: OrcaWorktreeRemoveOptions
): WorkspaceRemoveResult {
  if (result.removing === true && result.removed !== true && result.stopsCaller === true) {
    return {
      ok: false,
      code: 'unconfirmed',
      error: 'Orca started removing the workspace. Check the workspace list to confirm.',
    };
  }
  const branchDeleted =
    typeof result.branchDeleted === 'boolean' ? result.branchDeleted : undefined;
  const branchDeleteOutcome = asString(result.branchDeleteOutcome);
  const warning = collectOrcaWarnings(result, options);
  const success: Extract<WorkspaceRemoveResult, { ok: true }> = { ok: true };
  if (branchDeleted !== undefined) success.branchDeleted = branchDeleted;
  if (branchDeleteOutcome) success.branchDeleteOutcome = branchDeleteOutcome;
  if (result.archiveHookOverride) success.archiveHookOverride = true;
  if (warning) success.warning = warning;
  return success;
}

export function parseOrcaRemoveWorktreeOutput(
  raw: string,
  responseOk: boolean,
  responseError: string | null,
  options: OrcaWorktreeRemoveOptions = {}
): WorkspaceRemoveResult {
  const envelope = parseOrcaEnvelope(raw, true);
  if (responseOk && envelope.ok) {
    return buildOrcaRemoveSuccess(asRecord(envelope.result) ?? {}, options);
  }
  if (!envelope.error && !envelope.errorCode) {
    return {
      ok: false,
      code: 'unconfirmed',
      error: responseError || 'Workspace removal was not confirmed. Check Orca before retrying.',
    };
  }
  const error = envelope.error || responseError || 'Could not remove workspace in Orca.';
  return {
    ok: false,
    code: classifyOrcaRemoveError(envelope.errorCode, error, options),
    error,
  };
}

export async function removeOrcaWorktree(
  project: ProjectConfig,
  workspace: Pick<OrcaWorkspaceInfo, 'id' | 'kind' | 'path'>,
  options: OrcaWorktreeRemoveOptions = {}
): Promise<WorkspaceRemoveResult> {
  let args: string[];
  try {
    args = buildOrcaRemoveWorktreeArgs(workspace, options);
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_request',
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const response = await runOrcaCommand(project, 'worktree', args, 180000);
  return parseOrcaRemoveWorktreeOutput(
    response.stdout || response.stderr,
    response.ok,
    response.error,
    options
  );
}
