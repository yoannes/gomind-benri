import { parseGitHubRepoUrl } from '../../src/shared/pull-request';
import type {
  ProjectConfig,
  WorkspaceCommitPage,
  WorkspaceGitSummary,
} from '../../src/shared/types';
import { enterCheckout } from './git-worktrees';
import { execRemote, shellQuote } from './ssh';

const maxCommits = 5;
const fileLimit = 40;
const hashPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isWorkspaceCommitPage(value: unknown): value is WorkspaceCommitPage {
  if (!value || typeof value !== 'object' || !('index' in value) || !('range' in value))
    return false;
  const { index, range } = value;
  if (typeof range !== 'string' || range.length > 130) return false;
  const hashes = range.split('..');
  return (
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index >= 0 &&
    index * maxCommits <= 0x7fffffff &&
    hashes.length === 2 &&
    hashes[0].length === hashes[1].length &&
    hashes.every((hash) => hashPattern.test(hash))
  );
}

type History = Pick<
  WorkspaceGitSummary,
  'commitScope' | 'commits' | 'commitPage' | 'hasMoreCommits'
>;

function history(raw: string, head: string, branch: string, page?: WorkspaceCommitPage): History {
  const emptyHistory = { commits: [], hasMoreCommits: false, commitPage: null };
  if (!raw && head === '(initial)') return { ...emptyHistory, commitScope: 'recent' };
  // A filtered log can be empty. Require a trailer with the exact revision
  // passed to git log even when there is no first commit to check.
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.pop() !== head || !hashPattern.test(head))
    throw new Error('Incomplete Git history or changed HEAD.');
  const start = fields.pop();
  const commitScope = fields.pop();
  if (branch === 'main' || branch === '(detached)') {
    if (
      commitScope !== 'recent' ||
      start !== '' ||
      !fields.length ||
      fields.length > maxCommits * 3
    )
      throw new Error('Invalid Git history scope.');
    return { ...emptyHistory, commitScope, commits: commits(fields, head) };
  }
  if (commitScope === 'missing-start' && start === '' && !fields.length)
    return { ...emptyHistory, commitScope };
  return branchHistory(fields, commitScope, start, head, page);
}

function branchHistory(
  fields: string[],
  commitScope: string | undefined,
  start: string | undefined,
  head: string,
  page?: WorkspaceCommitPage
): History {
  if (commitScope !== 'since-branch-start' && commitScope !== 'estimated-start')
    throw new Error('Invalid Git history scope.');
  if (!start || !hashPattern.test(start) || start.length !== head.length)
    throw new Error('Invalid Git starting commit.');
  const range = `${start}..${head}`;
  const index = page?.range === range ? page.index : 0;
  if ((start === head) !== (fields.length === 0) || (index > 0 && !fields.length))
    throw new Error('Invalid Git history page.');
  const entries = commits(fields, index === 0 ? head : undefined);
  return {
    commitScope,
    commitPage: { index, range },
    hasMoreCommits: entries.length > maxCommits,
    commits: entries.slice(0, maxCommits),
  };
}

function commits(fields: string[], head?: string): WorkspaceGitSummary['commits'] {
  if (fields.length > (maxCommits + 1) * 3 || (head && fields.length && fields[0] !== head))
    throw new Error('Invalid Git history.');
  const result = [];
  for (let i = 0; i < fields.length; i += 3) {
    const hash = fields[i];
    const timestamp = fields[i + 1];
    const subject = fields[i + 2];
    if (!hashPattern.test(hash) || !/^\d{1,12}$/.test(timestamp) || subject === undefined)
      throw new Error('Invalid Git commit.');
    result.push({
      hash,
      committedAt: new Date(Number(timestamp) * 1000).toISOString(),
      subject: subject.slice(0, 500),
    });
  }
  return result;
}

// Porcelain v2 uses a different number of fixed fields before the pathname for
// ordinary entries, renames/copies and conflicts. A rename has a second NUL field.
function fileChange(record: string): WorkspaceGitSummary['files'][number] {
  if (record.startsWith('? ') && record.length > 2)
    return { path: record.slice(2), status: '?', stage: null };
  const match = /^([12u]) ([.MTADRCU]{2}) /.exec(record);
  if (!match) throw new Error('Unknown Git status record.');
  const [, kind, xy] = match;
  const columns = kind === '1' ? 8 : kind === '2' ? 9 : 10;
  let start = 0;
  for (let i = 0; i < columns; i++) {
    start = record.indexOf(' ', start) + 1;
    if (!start) throw new Error('Incomplete Git status record.');
  }
  const path = record.slice(start);
  if (!path) throw new Error('Missing Git path.');
  if (kind === 'u') return { path, status: 'U', stage: null };
  const [index, tree] = xy;
  const status = changeCode(index === '.' ? tree : index);
  const stage = index === '.' ? null : tree === '.' ? 'staged' : 'partial';
  return { path, status, stage };
}

function changeCode(status: string) {
  switch (status) {
    case 'M':
    case 'A':
    case 'D':
    case 'R':
    case 'C':
    case 'T':
      return status;
    default:
      throw new Error('Invalid working tree change.');
  }
}

function changes(records: string[]) {
  const files: WorkspaceGitSummary['files'] = [];
  let changedFiles = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const file = fileChange(record);
    if (record.startsWith('2 ') && !records[++i]) throw new Error('Incomplete Git rename.');
    if (files.length < fileLimit) files.push(file);
    changedFiles++;
  }
  return { changedFiles, files };
}

export function parseWorkspaceGit(raw: string, page?: WorkspaceCommitPage): WorkspaceGitSummary {
  const separator = raw.indexOf('\0\0');
  if (separator < 0) throw new Error('Incomplete Git summary.');
  const records = raw.slice(0, separator).split('\0');
  // Only the leading records are headers. The old name of a renamed file
  // can itself look like a branch header.
  const headers: string[] = [];
  while (records[headers.length]?.startsWith('# ')) headers.push(records[headers.length]);
  const field = (name: string) => {
    const prefix = `# branch.${name} `;
    return headers.find((row) => row.startsWith(prefix))?.slice(prefix.length);
  };
  const head = field('oid');
  const branch = field('head');
  if (!head || !branch) throw new Error('Missing Git branch information.');
  const originHeader = headers
    .find((row) => row.startsWith('# benri.origin '))
    ?.slice('# benri.origin '.length);
  const counts = /^\+(\d{1,12}) -(\d{1,12})$/.exec(field('ab') ?? '');
  return {
    branch: branch === '(detached)' ? null : branch,
    githubRepo: originHeader ? parseGitHubRepoUrl(originHeader) : null,
    upstream: field('upstream') ?? null,
    tracking: counts ? { ahead: Number(counts[1]), behind: Number(counts[2]) } : null,
    ...changes(records.slice(headers.length)),
    ...history(raw.slice(separator + 2), head, branch, page),
  };
}

// A local checkout of an existing remote branch can start at a much later
// commit. Use the estimated split for those checkouts.
const branchStart = `branch_start() {
  entry=$(git log -g -1 --no-show-signature --no-notes --no-patch \\
    --grep-reflog='^branch: Created from ' --format='%H %gs' "refs/heads/$branch" --) || return 1
  [ -n "$entry" ] || return 1
  source_ref=\${entry#* branch: Created from }
  case "$source_ref" in
    refs/remotes/*"/$branch"|"origin/$branch") return 1 ;;
    *"/$branch") if git show-ref --verify --quiet "refs/remotes/$source_ref"; then return 1; fi ;;
  esac
  created=\${entry%% *}
  git merge-base --is-ancestor "$created" "$head" || return 1
  printf '%s' "$created"
}`;

// A merge can move the merge base forward. If the local creation entry expired,
// estimate the original split by following only first parents on both sides.
// The actual log below walks every parent, including work brought in by merges.
const estimateStart = `estimate_branch_start() {
  set --
  for ref in refs/heads/main refs/remotes/origin/main; do
    if tip=$(git rev-parse --verify --quiet --end-of-options "$ref^{commit}"); then
      set -- "$@" "^$tip"
    fi
  done
  [ "$#" -gt 0 ] || return 1
  distance=$(git rev-list --first-parent --exclude-first-parent-only --count "$head" "$@" --) || return 1
  git rev-parse --verify --quiet --end-of-options "$head~$distance"
}`;

export async function readWorkspaceGit(
  project: ProjectConfig,
  root: string,
  path: string,
  signal?: AbortSignal,
  page?: WorkspaceCommitPage
) {
  const script = `${enterCheckout(root)}
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1
common=$(git rev-parse --path-format=absolute --git-common-dir)
${enterCheckout(path)}
here=$(git rev-parse --path-format=absolute --git-common-dir)
[ "$common" = "$here" ] && [ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ] || exit 1
origin=$(git config --get remote.origin.url 2>/dev/null || true)
if [ -z "$origin" ]; then
  branch_now=$(git branch --show-current 2>/dev/null || true)
  if [ -n "$branch_now" ]; then
    remote_name=$(git config --get "branch.$branch_now.remote" 2>/dev/null || true)
    if [ -n "$remote_name" ] && [ "$remote_name" != . ]; then
      origin=$(git config --get "remote.$remote_name.url" 2>/dev/null || true)
    fi
  fi
fi
if [ -n "$origin" ]; then
  printf '# benri.origin %s\\0' "$origin"
fi
git -c core.fsmonitor=false status --porcelain=v2 --branch -z --untracked-files=all
printf '\\0'
if head=$(git rev-parse --verify --quiet HEAD); then
  set --
  branch=$(git branch --show-current)
  start=
  skip=0
  limit=${maxCommits}
  scope=recent
  if [ -n "$branch" ] && [ "$branch" != main ]; then
    ${branchStart}
    ${estimateStart}
    if start=$(branch_start); then
      scope=since-branch-start
    elif start=$(estimate_branch_start); then
      scope=estimated-start
    else
      scope=missing-start
      start=
    fi
    if [ -n "$start" ]; then
      set -- "^$start"
      limit=${maxCommits + 1}
      if [ "$start..$head" = ${shellQuote(page?.range ?? '')} ]; then
        skip=${shellQuote(String((page?.index ?? 0) * maxCommits))}
      fi
    fi
  fi
  if [ "$scope" != missing-start ]; then
    git log -z -n "$limit" --skip="$skip" --no-show-signature --no-notes --no-patch --format='%H%x00%ct%x00%s' "$head" "$@" --
  fi
  printf '%s\\0%s\\0%s\\0' "$scope" "$start" "$head"
fi`;
  const result = await execRemote(project, script, 15000, signal);
  if (!result.ok) return null;
  return parseWorkspaceGit(result.stdout, page);
}
