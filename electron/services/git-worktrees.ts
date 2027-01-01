import { posix as path } from 'node:path';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  ProjectInput,
  WorkflowConfig,
  WorkspaceInfo,
  WorkspaceRemoveResult,
} from '../../src/shared/types';
import { taskWorkspaceNames } from '../../src/shared/workflow';
import { type ExecResult, execRemote, shellQuote } from './ssh';

const GIT_WORKTREE_REMOVED_MARKER = '___BENRI_WORKTREE_REMOVED___';
const GIT_BRANCH_OUTCOME_PREFIX = '___BENRI_BRANCH_OUTCOME___=';

export interface GitRepository {
  root: string;
  workspaces: WorkspaceInfo[];
}

// Never allow git to walk up from a mistyped path and operate on a different repository.
export function enterCheckout(root: string): string {
  if (!path.isAbsolute(root) || hasControlCharacters(root)) {
    throw new Error('Enter the absolute repository path on the project server.');
  }
  return `set -eu
export GIT_TERMINAL_PROMPT=0
cd -P ${shellQuote(root)}
if [ ! -d .git ] && [ ! -f .git ]; then
  echo "Select the root of a Git checkout in Settings → Workspaces." >&2
  exit 1
fi`;
}

/** NUL-delimited porcelain preserves spaces, quotes, non-ASCII text and even newlines in paths. */
export function parseGitWorktrees(raw: string, root: string): WorkspaceInfo[] {
  if (!raw.endsWith('\0\0')) throw new Error('Git returned an incomplete worktree list.');
  const workspaces: WorkspaceInfo[] = [];
  for (const record of raw.slice(0, -2).split('\0\0')) {
    const [first, ...fields] = record.split('\0');
    if (!first.startsWith('worktree /')) throw new Error('Invalid path in the Git worktree list.');
    if (
      fields.some(
        (field) => field === 'bare' || field === 'prunable' || field.startsWith('prunable ')
      )
    )
      continue;
    const dir = first.slice('worktree '.length);
    const branch = fields
      .find((field) => field.startsWith('branch refs/heads/'))
      ?.slice('branch refs/heads/'.length);
    if (!branch && !fields.includes('detached'))
      throw new Error('Git returned an incomplete worktree record.');
    const normRoot = root.replace(/\/+$/, '');
    const normDir = dir.replace(/\/+$/, '');
    workspaces.push({
      id: `git:${dir}`,
      kind: 'git-worktree',
      repoId: null,
      repoName: path.basename(root),
      name: path.basename(dir),
      path: dir,
      branch: branch || null,
      host: null,
      workspaceStatus: null,
      comment: null,
      unread: false,
      prNumber: null,
      issueRef: null,
      isActive: false,
      isMainWorktree: normDir === normRoot,
      terminals: [],
      agents: [],
      ports: [],
      linkedContainerIds: [],
    });
  }
  return workspaces;
}

export async function inspectGitRepository(
  project: ProjectInput,
  root: string,
  signal?: AbortSignal
): Promise<GitRepository> {
  const script = `${enterCheckout(root)}
printf '%s\\0' "$(pwd -P)"
git worktree list --porcelain -z`;
  const result = await execRemote(project, script, 20000, signal);
  if (!result.ok)
    throw new Error(result.error || 'Could not list Git worktrees on the project server.');
  const first = result.stdout.indexOf('\0');
  const canonicalRoot = result.stdout.slice(0, first);
  if (first < 1 || !canonicalRoot.startsWith('/') || hasControlCharacters(canonicalRoot)) {
    throw new Error('Could not verify the Git checkout on the project server.');
  }
  return {
    root: canonicalRoot,
    workspaces: parseGitWorktrees(result.stdout.slice(first + 1), canonicalRoot),
  };
}

export interface NamedGitWorktreeOptions {
  name: string;
  branch: string;
  worktreeRoot: string;
  baseBranch?: string | null;
}

export async function createNamedGitWorktree(
  project: ProjectInput,
  root: string,
  options: NamedGitWorktreeOptions
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const { name, branch, worktreeRoot, baseBranch } = options;
  const invalid = (value: string) =>
    !value.trim() || value.startsWith('-') || hasControlCharacters(value);
  if (invalid(name) || /[/\\]/.test(name) || ['.', '..', '.git'].includes(name.toLowerCase())) {
    throw new Error('Use a single directory name for workspaceLink.namePattern in benri.yaml.');
  }
  if (invalid(branch) || (baseBranch && invalid(baseBranch))) {
    throw new Error('Check the workspace branch and base branch in benri.yaml.');
  }
  const target = path.resolve(root, worktreeRoot, name);
  if (target.split('/').some((part) => part.toLowerCase() === '.git')) {
    throw new Error('Choose a worktreeRoot outside the Git metadata directory.');
  }

  // Resolve the start point before writing. Never reset an existing branch or adopt an existing directory.
  const script = `${enterCheckout(root)}
target=${shellQuote(target)}
branch=${shellQuote(branch)}
if [ -e "$target" ] || [ -L "$target" ]; then
  echo "Workspace path already exists: $target" >&2
  exit 1
fi
if ! checked=$(git check-ref-format --branch "$branch") || [ "$checked" != "$branch" ]; then
  echo "Invalid Git branch name. Check workspaceLink.branchPattern." >&2
  exit 1
fi
base=$(git rev-parse --verify --end-of-options ${shellQuote(`${baseBranch || 'HEAD'}^{commit}`)})
git worktree add --no-track -b "$branch" -- "$target" "$base" >&2
cd -P "$target"
pwd -P`;
  const result = await execRemote(project, script, 120000);
  const createdPath = result.stdout.replace(/\n$/, '');
  if (!result.ok || !createdPath.startsWith('/') || hasControlCharacters(createdPath)) {
    return {
      ok: false,
      error:
        result.error || 'Could not confirm creation. Check the Git worktree list before retrying.',
    };
  }
  return { ok: true, path: createdPath };
}

export async function createGitWorktree(
  project: ProjectInput,
  root: string,
  taskId: string,
  config: WorkflowConfig
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const { name, branch } = taskWorkspaceNames(taskId, config);
  const { worktreeRoot, baseBranch } = config.workspaceCreate;
  return createNamedGitWorktree(project, root, {
    name,
    branch,
    worktreeRoot,
    baseBranch,
  });
}

export interface GitWorktreeRemoveOptions {
  force?: boolean;
  deleteBranch?: boolean;
  branch?: string | null;
}

// The primary checkout can lag behind its remote-tracking branch. When the latter
// contains the topic, point Git's own safe delete at that ref for this command only.
// A separate remote mapping avoids resolving the topic's old upstream to itself.
const branchCleanup = `
merged_upstream() {
  # An equals sign would end the config key in git -c.
  case "$branch" in *=*) return 1 ;; esac
  if ! base=$(git rev-parse --verify --symbolic-full-name '@{upstream}'); then
    primary=$(git branch --show-current) || return 1
    [ -n "$primary" ] || return 1
    base="refs/remotes/origin/$primary"
  fi
  case "$base" in refs/remotes/*) ;; *) return 1 ;; esac
  git merge-base --is-ancestor "refs/heads/$branch" "$base"
}
delete_merged_branch() {
  if merged_upstream; then
    set -- -c "branch.$branch.remote=benri-cleanup-$$" \\
           -c "branch.$branch.merge=refs/heads/$branch" \\
           -c "remote.benri-cleanup-$$.fetch=refs/heads/$branch:$base"
  fi
  git "$@" branch -d -- "$branch"
}
if ! git show-ref --verify --quiet "refs/heads/$branch"; then
  outcome=not-found
elif delete_merged_branch >/dev/null 2>&1; then
  outcome=deleted
else
  outcome=preserved
fi
printf '%s%s\\n' '${GIT_BRANCH_OUTCOME_PREFIX}' "$outcome"`;

export function buildRemoveGitWorktreeScript(
  root: string,
  targetPath: string,
  options: GitWorktreeRemoveOptions = {}
): string {
  if (!path.isAbsolute(targetPath) || hasControlCharacters(targetPath)) {
    throw new Error('Invalid worktree path.');
  }
  const branch = options.deleteBranch ? options.branch?.trim() : null;
  if (branch && (branch.startsWith('-') || hasControlCharacters(branch))) {
    throw new Error('Invalid Git branch name.');
  }
  const verifyBranch = branch
    ? `
branch=${shellQuote(branch)}
if ! checked=$(git check-ref-format --branch "$branch" 2>/dev/null) || [ "$checked" != "$branch" ] ||
   [ "$(git -C "$target_real" symbolic-ref --quiet HEAD)" != "refs/heads/$branch" ]; then
  echo "Workspace branch changed. Refresh and try again." >&2
  exit 1
fi`
    : '';

  return `${enterCheckout(root)}
root_real="$(pwd -P)"
target=${shellQuote(targetPath)}
if [ ! -e "$target" ] && [ ! -L "$target" ]; then
  echo "Worktree directory not found." >&2
  exit 2
fi
if [ -d "$target" ]; then
  target_real="$(cd -P -- "$target" && pwd -P)"
else
  target_real="$target"
fi
if [ "$target_real" = "$root_real" ]; then
  echo "The main repository checkout cannot be removed." >&2
  exit 3
fi${verifyBranch}
git worktree remove ${options.force ? '--force ' : ''}-- "$target_real" >&2
printf '%s\\n' '${GIT_WORKTREE_REMOVED_MARKER}'${branch ? branchCleanup : ''}`;
}

function parseGitRemoveSuccess(lines: string[]): WorkspaceRemoveResult {
  const outcomeLine = lines.find((line) => line.startsWith(GIT_BRANCH_OUTCOME_PREFIX));
  const outcome = outcomeLine ? outcomeLine.slice(GIT_BRANCH_OUTCOME_PREFIX.length) : null;
  return {
    ok: true,
    ...(outcome ? { branchDeleted: outcome === 'deleted', branchDeleteOutcome: outcome } : {}),
  };
}

function parseGitRemoveFailure(
  result: Pick<ExecResult, 'exitCode' | 'stderr' | 'error'>,
  options: GitWorktreeRemoveOptions
): WorkspaceRemoveResult {
  const detail = result.stderr.trim() || result.error || 'Could not remove Git worktree.';
  if (result.exitCode === 3 || /is a main working tree/i.test(detail)) {
    return {
      ok: false,
      code: 'root_protected',
      error: 'The main repository checkout cannot be removed.',
    };
  }
  if (result.exitCode === 2) {
    return { ok: false, code: 'not_found', error: detail };
  }
  if (!options.force && /contains modified or untracked files|is dirty|use --force/i.test(detail)) {
    return { ok: false, code: 'uncommitted_changes', error: detail };
  }
  if (result.exitCode === null) {
    return {
      ok: false,
      code: 'unconfirmed',
      error: detail || 'Git worktree removal was not confirmed. Check the worktree list.',
    };
  }
  return { ok: false, code: 'failed', error: detail };
}

export function parseRemoveGitWorktreeResult(
  result: Pick<ExecResult, 'ok' | 'exitCode' | 'stdout' | 'stderr' | 'error'>,
  options: GitWorktreeRemoveOptions = {}
): WorkspaceRemoveResult {
  const lines = result.stdout.split('\n').map((line) => line.trim());
  if (lines.includes(GIT_WORKTREE_REMOVED_MARKER)) {
    return parseGitRemoveSuccess(lines);
  }
  return parseGitRemoveFailure(result, options);
}

export async function removeGitWorktree(
  project: ProjectInput,
  root: string,
  targetPath: string,
  options: GitWorktreeRemoveOptions = {}
): Promise<WorkspaceRemoveResult> {
  let script: string;
  try {
    script = buildRemoveGitWorktreeScript(root, targetPath, options);
  } catch (err) {
    return {
      ok: false,
      code: 'invalid_request',
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const result = await execRemote(project, script, 120000);
  return parseRemoveGitWorktreeResult(result, options);
}
