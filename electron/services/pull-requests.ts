import {
  githubPullUrl,
  type PullRequestStatus,
  pullRequestError,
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

const TTL_MS = 40_000;
const MAX_URLS = 24;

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

export class PullRequestCache {
  private fresh = new Map<string, { at: number; status: PullRequestStatus }>();
  private inflight = new Map<string, Promise<PullRequestStatus>>();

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
