import { validGitHubRepository } from '../../src/shared/github';
import {
  type BranchPullRequestsResult,
  githubPullUrl,
  isValidBranchName,
  type PullRequestStatus,
  pullRequestError,
  summarizeBranchPullRequests,
  summarizePullRequest,
} from '../../src/shared/pull-request';
import { execLocal } from './ssh';

const FIELDS = [
  'number',
  'title',
  'url',
  'state',
  'isDraft',
  'mergeStateStatus',
  'statusCheckRollup',
  'headRepository',
].join(',');

const BRANCH_PR_FIELDS = [
  FIELDS,
  'headRefName',
  'baseRefName',
  'createdAt',
  'updatedAt',
  'mergedAt',
  'closedAt',
].join(',');

const TTL_MS = 40_000;
const MAX_URLS = 24;
const MAX_BRANCH_CACHE = 64;

export function buildBranchPrListArgs(repo: string, branch: string): string[] {
  return [
    'pr',
    'list',
    `--repo=${repo}`,
    `--head=${branch}`,
    '--state=all',
    '--limit=20',
    '--json',
    BRANCH_PR_FIELDS,
  ];
}

function explainGhError(message: string | null): string {
  const text = (message ?? '').trim();
  if (/ENOENT|not found|spawn gh/i.test(text))
    return 'GitHub CLI is not available on this machine.';
  if (/auth|login|HTTP 401/i.test(text)) return 'GitHub CLI is not signed in.';
  const line =
    text
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? '';
  return line.slice(0, 180) || 'Could not read this pull request.';
}

async function readPullRequest(url: string): Promise<PullRequestStatus> {
  const canonical = githubPullUrl(url);
  const fetchedAt = new Date().toISOString();
  if (!canonical) return pullRequestError(url, 'This is not a GitHub pull request URL.', fetchedAt);
  const res = await execLocal('gh', ['pr', 'view', canonical, '--json', FIELDS], 20000);
  if (!res.ok && !res.stdout.trim()) {
    return pullRequestError(canonical, explainGhError(res.error), fetchedAt);
  }
  try {
    const parsed = summarizePullRequest(JSON.parse(res.stdout), fetchedAt);
    return (
      parsed ??
      pullRequestError(canonical, 'GitHub returned an unreadable pull request.', fetchedAt)
    );
  } catch {
    return pullRequestError(canonical, 'GitHub returned an unreadable pull request.', fetchedAt);
  }
}

async function readBranchPullRequests(
  repo: string,
  branch: string
): Promise<BranchPullRequestsResult> {
  const fetchedAt = new Date().toISOString();
  if (!validGitHubRepository(repo) || !isValidBranchName(branch)) {
    return {
      repo,
      branch,
      pullRequests: [],
      error: 'Invalid repository or branch.',
      fetchedAt,
    };
  }
  const res = await execLocal('gh', buildBranchPrListArgs(repo, branch), 20_000);
  if (!res.ok && !res.stdout.trim()) {
    return {
      repo,
      branch,
      pullRequests: [],
      error: explainGhError(res.error),
      fetchedAt,
    };
  }
  try {
    const parsed = summarizeBranchPullRequests(JSON.parse(res.stdout), fetchedAt, branch);
    if (!parsed) {
      return {
        repo,
        branch,
        pullRequests: [],
        error: 'GitHub returned an unreadable pull request list.',
        fetchedAt,
      };
    }
    return { repo, branch, pullRequests: parsed, error: null, fetchedAt };
  } catch {
    return {
      repo,
      branch,
      pullRequests: [],
      error: 'GitHub returned an unreadable pull request list.',
      fetchedAt,
    };
  }
}

export class PullRequestCache {
  private fresh = new Map<string, { at: number; status: PullRequestStatus }>();
  private inflight = new Map<string, Promise<PullRequestStatus>>();
  private branchFresh = new Map<string, { at: number; result: BranchPullRequestsResult }>();
  private branchInflight = new Map<string, Promise<BranchPullRequestsResult>>();

  async getForBranch(
    repo: string,
    branch: string,
    force = false
  ): Promise<BranchPullRequestsResult> {
    if (!validGitHubRepository(repo) || !isValidBranchName(branch)) {
      return {
        repo,
        branch,
        pullRequests: [],
        error: 'Invalid repository or branch.',
        fetchedAt: new Date().toISOString(),
      };
    }
    const key = `${repo}\0${branch}`;
    const now = Date.now();
    if (!force) {
      const cached = this.branchFresh.get(key);
      if (cached && now - cached.at < TTL_MS) return cached.result;
    }
    const pending = this.branchInflight.get(key);
    if (pending) return pending;
    const job = readBranchPullRequests(repo, branch)
      .then((result) => {
        if (!result.error) this.cacheBranchResult(key, result);
        return result;
      })
      .finally(() => {
        if (this.branchInflight.get(key) === job) this.branchInflight.delete(key);
      });
    this.branchInflight.set(key, job);
    return job;
  }

  private cacheBranchResult(key: string, result: BranchPullRequestsResult) {
    const now = Date.now();
    for (const [entryKey, entry] of this.branchFresh) {
      if (now - entry.at >= TTL_MS) this.branchFresh.delete(entryKey);
    }
    if (this.branchFresh.size >= MAX_BRANCH_CACHE) {
      const oldest = this.branchFresh.keys().next().value;
      if (oldest !== undefined) this.branchFresh.delete(oldest);
    }
    this.branchFresh.set(key, { at: now, result });
  }

  async getMany(urls: string[]): Promise<Record<string, PullRequestStatus>> {
    const unique: string[] = [];
    for (const raw of urls) {
      if (typeof raw !== 'string') continue;
      const url = githubPullUrl(raw);
      if (!url || unique.includes(url)) continue;
      unique.push(url);
      if (unique.length >= MAX_URLS) break;
    }
    const out: Record<string, PullRequestStatus> = {};
    for (let i = 0; i < unique.length; i += 4) {
      const batch = unique.slice(i, i + 4);
      await Promise.all(
        batch.map(async (url) => {
          out[url] = await this.one(url);
        })
      );
    }
    return out;
  }

  private one(url: string): Promise<PullRequestStatus> {
    const cached = this.fresh.get(url);
    if (cached && Date.now() - cached.at < TTL_MS) return Promise.resolve(cached.status);
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const job = readPullRequest(url)
      .then((status) => {
        this.fresh.set(url, { at: Date.now(), status });
        return status;
      })
      .finally(() => {
        this.inflight.delete(url);
      });
    this.inflight.set(url, job);
    return job;
  }
}
