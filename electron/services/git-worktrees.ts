import { posix as path } from 'node:path';
import { hasControlCharacters } from '../../src/shared/control-characters';
import type {
  OrcaRepoInfo,
  OrcaWorkspaceInfo,
  ProjectInput,
  WorkflowConfig,
  WorkspaceRemoveResult,
} from '../../src/shared/types';
import { taskWorkspaceNames } from '../../src/shared/workflow';
import { type ExecResult, execRemote, shellQuote } from './ssh';

const GIT_WORKTREE_REMOVED_MARKER = '___BENRI_WORKTREE_REMOVED___';
const GIT_BRANCH_OUTCOME_PREFIX = '___BENRI_BRANCH_OUTCOME___=';

export interface GitRepository {
  root: string;
  hasOrcaConfig: boolean;
  workspaces: OrcaWorkspaceInfo[];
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
export function parseGitWorktrees(
  raw: string,
  root: string,
  repoId: string | null = null
): OrcaWorkspaceInfo[] {
  if (!raw.endsWith('\0\0')) throw new Error('Git returned an incomplete worktree list.');
  const workspaces: OrcaWorkspaceInfo[] = [];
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
      id: repoId ? `${repoId}::${dir}` : `git:${dir}`,
      kind: 'git-worktree',
      repoId,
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
  repoId?: string,
  signal?: AbortSignal
): Promise<GitRepository> {
  const script = `${enterCheckout(root)}
provider=git
if [ -e orca.yaml ] || [ -L orca.yaml ]; then provider=orca; fi
printf '%s\\0%s\\0' "$(pwd -P)" "$provider"
git worktree list --porcelain -z`;
  const result = await execRemote(project, script, 20000, signal);
  if (!result.ok)
    throw new Error(result.error || 'Could not list Git worktrees on the project server.');
  const first = result.stdout.indexOf('\0');
  const second = result.stdout.indexOf('\0', first + 1);
  const canonicalRoot = result.stdout.slice(0, first);
  const provider = result.stdout.slice(first + 1, second);
  if (
    first < 1 ||
    second < 0 ||
    !canonicalRoot.startsWith('/') ||
    (provider !== 'git' && provider !== 'orca')
  ) {
    throw new Error('Could not check the repository for orca.yaml on the project server.');
  }
  return {
    root: canonicalRoot,
    hasOrcaConfig: provider === 'orca',
    workspaces: parseGitWorktrees(result.stdout.slice(second + 1), canonicalRoot, repoId),
  };
}

/** Orca can hide external checkouts. Supplement its list in a single SSH call across registered roots. */
export async function externalGitWorktrees(project: ProjectInput, repos: OrcaRepoInfo[]) {
  const roots = repos.filter((repo) => repo.kind === 'git' && path.isAbsolute(repo.path));
  if (!roots.length) return [];
  const script = `index=0
for root in ${roots.map((repo) => shellQuote(repo.path)).join(' ')}; do
  if [ -d "$root/.git" ] || [ -f "$root/.git" ]; then
    printf '\\0BENRI_REPO_%s\\0' "$index"
    git -C "$root" worktree list --porcelain -z 2>/dev/null || true
  fi
  index=$((index + 1))
done`;
  const result = await execRemote(project, script, 15000);
  if (!result.ok) return [];
  // A marker is its own NUL-separated field, so even a newline in a path can't start a section.
  const sections = result.stdout.split(/\0BENRI_REPO_(\d+)\0/);
  const worktrees: OrcaWorkspaceInfo[] = [];
  for (let i = 1; i < sections.length; i += 2) {
    const repo = roots[Number(sections[i])];
    if (!repo || !sections[i + 1]) continue;
    try {
      worktrees.push(...parseGitWorktrees(sections[i + 1], repo.path, repo.id));
    } catch {
      // An inaccessible root must not hide other repositories or Orca's own workspaces.
    }
  }
  return worktrees;
}

export interface NamedGitWorktreeOptions {
  name: string;
  branch: string;
  worktreeRoot: string;
  baseBranch?: string | null;
  provider: WorkflowConfig['workspaceCreate']['provider'];
}

export async function createNamedGitWorktree(
  project: ProjectInput,
  root: string,
  options: NamedGitWorktreeOptions
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const { name, branch, worktreeRoot, baseBranch, provider } = options;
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
if [ ${shellQuote(provider)} = auto ] && { [ -e orca.yaml ] || [ -L orca.yaml ]; }; then
  echo "orca.yaml appeared during creation. Try again to use Orca." >&2
  exit 1
fi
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
  const { worktreeRoot, baseBranch, provider } = config.workspaceCreate;
  return createNamedGitWorktree(project, root, {
    name,
    branch,
    worktreeRoot,
    baseBranch,
    provider,
  });
}

export interface GitWorktreeRemoveOptions {
  force?: boolean;
  deleteBranch?: boolean;
  branch?: string | null;
}

export function buildRemoveGitWorktreeScript(
  root: string,
  targetPath: string,
  options: GitWorktreeRemoveOptions = {}
): string {
  if (!path.isAbsolute(targetPath) || hasControlCharacters(targetPath)) {
    throw new Error('Invalid worktree path.');
  }
  const branch = options.branch?.trim() || null;
  if (options.deleteBranch && branch && (branch.startsWith('-') || hasControlCharacters(branch))) {
    throw new Error('Invalid Git branch name.');
  }
  const branchCleanup =
    options.deleteBranch && branch
      ? `
branch=${shellQuote(branch)}
if checked=$(git check-ref-format --branch "$branch" 2>/dev/null) && [ "$checked" = "$branch" ]; then
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    if git branch -d -- "$branch" >/dev/null 2>&1; then
      printf '%sdeleted\\n' '${GIT_BRANCH_OUTCOME_PREFIX}'
    else
      printf '%spreserved\\n' '${GIT_BRANCH_OUTCOME_PREFIX}'
    fi
  else
    printf '%snot-found\\n' '${GIT_BRANCH_OUTCOME_PREFIX}'
  fi
else
  printf '%sskipped\\n' '${GIT_BRANCH_OUTCOME_PREFIX}'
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
fi
git worktree remove ${options.force ? '--force ' : ''}-- "$target_real" >&2
printf '%s\\n' '${GIT_WORKTREE_REMOVED_MARKER}'${branchCleanup}`;
}

function parseGitRemoveSuccess(
  lines: string[],
  options: GitWorktreeRemoveOptions
): WorkspaceRemoveResult {
  const outcomeLine = lines.find((line) => line.startsWith(GIT_BRANCH_OUTCOME_PREFIX));
  const outcome = outcomeLine ? outcomeLine.slice(GIT_BRANCH_OUTCOME_PREFIX.length) : null;
  const branch = options.branch?.trim();
  const warning =
    outcome === 'preserved' && branch
      ? `Workspace removed, but branch "${branch}" was kept because Git could not confirm it is merged.`
      : undefined;
  return {
    ok: true,
    ...(outcome ? { branchDeleted: outcome === 'deleted', branchDeleteOutcome: outcome } : {}),
    ...(warning ? { warning } : {}),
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
    return parseGitRemoveSuccess(lines, options);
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
