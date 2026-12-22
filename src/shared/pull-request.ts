import { hasControlCharacters } from './control-characters';
import { validGitHubRepository } from './github';

type PullRequestCheckState = 'passing' | 'failing' | 'pending' | 'skipped';

type PullRequestRollup = 'passing' | 'failing' | 'pending' | 'none';

interface PullRequestCheck {
  name: string;
  state: PullRequestCheckState;
  url: string | null;
}

export interface PullRequestStatus {
  url: string;
  number: number | null;
  title: string | null;
  repo: string | null;
  state: 'open' | 'merged' | 'closed' | 'draft';
  conflicts: boolean;
  rollup: PullRequestRollup;
  checks: PullRequestCheck[];
  error: string | null;
  fetchedAt: string;
  baseBranch?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
}

export interface BranchPullRequestsResult {
  repo: string;
  branch: string;
  pullRequests: PullRequestStatus[];
  error: string | null;
  fetchedAt: string;
}

const FAILING = new Set([
  'FAILURE',
  'CANCELLED',
  'TIMED_OUT',
  'STARTUP_FAILURE',
  'ACTION_REQUIRED',
  'ERROR',
]);
const SKIPPED = new Set(['SKIPPED', 'NEUTRAL', 'STALE']);

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Canonical https://github.com/owner/repo/pull/n URL, or null when it is not a pull request. */
export function githubPullUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?/);
    if (!match) return null;
    return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`;
  } catch {
    return null;
  }
}

function normalizeGitHubRepo(path: string): string | null {
  const trimmed = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  return validGitHubRepository(trimmed) ? trimmed : null;
}

/** Extract canonical owner/repo from a github.com remote URL, or null otherwise. */
export function parseGitHubRepoUrl(raw: string): string | null {
  if (!raw || raw.length > 512 || hasControlCharacters(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('git@github.com:')) {
    return normalizeGitHubRepo(trimmed.slice('git@github.com:'.length));
  }
  try {
    const url = new URL(trimmed);
    const protocol = url.protocol.toLowerCase();
    if (protocol !== 'https:' && protocol !== 'ssh:') return null;
    if (url.hostname.toLowerCase() !== 'github.com') return null;
    if (url.search || url.hash) return null;
    return normalizeGitHubRepo(url.pathname);
  } catch {
    return null;
  }
}

export function isValidBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 255 &&
    !value.startsWith('-') &&
    !hasControlCharacters(value) &&
    !/\s/.test(value)
  );
}

function checkState(status: string, conclusion: string): PullRequestCheckState {
  if (status && status !== 'COMPLETED') return 'pending';
  if (FAILING.has(conclusion)) return 'failing';
  if (conclusion === 'SUCCESS') return 'passing';
  if (SKIPPED.has(conclusion) || !conclusion) return conclusion ? 'skipped' : 'pending';
  return 'skipped';
}

function contextState(state: string): PullRequestCheckState {
  if (state === 'SUCCESS') return 'passing';
  if (FAILING.has(state)) return 'failing';
  return state === 'PENDING' || state === 'EXPECTED' ? 'pending' : 'skipped';
}

function rollupChecks(checks: PullRequestCheck[]): PullRequestRollup {
  const states = new Set(checks.map((check) => check.state));
  if (states.has('failing')) return 'failing';
  if (states.has('pending')) return 'pending';
  return states.has('passing') ? 'passing' : 'none';
}

function readCheck(item: unknown): PullRequestCheck | null {
  const row = record(item);
  if (!row) return null;
  const url = text(row.detailsUrl) ?? text(row.targetUrl);
  const context = text(row.context);
  if (text(row.__typename) === 'StatusContext' || context) {
    const name = context ?? 'status';
    const state = (text(row.state) ?? '').toUpperCase();
    return { name, url, state: contextState(state) };
  }
  const name = text(row.name) ?? text(row.workflowName) ?? 'check';
  const status = (text(row.status) ?? '').toUpperCase();
  const conclusion = (text(row.conclusion) ?? '').toUpperCase();
  return { name, url, state: checkState(status, conclusion) };
}

export function summarizePullRequest(raw: unknown, fetchedAt: string): PullRequestStatus | null {
  const row = record(raw);
  if (!row) return null;
  const url = githubPullUrl(text(row.url) ?? '') ?? text(row.url);
  if (!url) return null;
  const repoRec = record(row.headRepository);
  const checks = (Array.isArray(row.statusCheckRollup) ? row.statusCheckRollup : [])
    .map(readCheck)
    .filter((check): check is PullRequestCheck => Boolean(check));
  const rollup = rollupChecks(checks);
  const ghState = (text(row.state) ?? '').toUpperCase();
  const state: PullRequestStatus['state'] =
    ghState === 'MERGED'
      ? 'merged'
      : ghState === 'CLOSED'
        ? 'closed'
        : row.isDraft === true
          ? 'draft'
          : 'open';
  const number = typeof row.number === 'number' ? row.number : null;
  return {
    url,
    number,
    title: text(row.title),
    repo: text(repoRec?.nameWithOwner),
    state,
    conflicts: (text(row.mergeStateStatus) ?? '').toUpperCase() === 'DIRTY',
    rollup,
    checks,
    error: null,
    fetchedAt,
    baseBranch: text(row.baseRefName),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
    mergedAt: text(row.mergedAt),
    closedAt: text(row.closedAt),
  };
}

function isActivePullRequest(state: PullRequestStatus['state']): boolean {
  return state === 'open' || state === 'draft';
}

export function summarizeBranchPullRequests(
  raw: unknown,
  fetchedAt: string,
  branch?: string
): PullRequestStatus[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const items: PullRequestStatus[] = [];
  for (const entry of raw) {
    const row = record(entry);
    if (!row) continue;
    const headRef = text(row.headRefName);
    if (branch && headRef && headRef !== branch) continue;
    const pr = summarizePullRequest(row, fetchedAt);
    if (!pr || seen.has(pr.url)) continue;
    seen.add(pr.url);
    items.push(pr);
  }
  return items.sort((a, b) => {
    const activeDiff = Number(isActivePullRequest(b.state)) - Number(isActivePullRequest(a.state));
    if (activeDiff !== 0) return activeDiff;
    return (b.number ?? 0) - (a.number ?? 0);
  });
}

export function pullRequestError(
  url: string,
  message: string,
  fetchedAt: string
): PullRequestStatus {
  return {
    url,
    number: null,
    title: null,
    repo: null,
    state: 'open',
    conflicts: false,
    rollup: 'none',
    checks: [],
    error: message,
    fetchedAt,
  };
}
