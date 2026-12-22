import { describe, expect, it } from 'bun:test';
import { buildBranchPrListArgs } from '../electron/services/pull-requests';
import {
  githubPullUrl,
  isValidBranchName,
  parseGitHubRepoUrl,
  summarizeBranchPullRequests,
  summarizePullRequest,
} from '../src/shared/pull-request';

const fetchedAt = '2026-12-14T00:00:00.000Z';

describe('pull request status', () => {
  it('keeps a github pull url and drops everything else', () => {
    expect(githubPullUrl('https://github.com/example/atlas/pull/55/files?w=1')).toBe(
      'https://github.com/example/atlas/pull/55'
    );
    expect(githubPullUrl('https://example.com/example/atlas/pull/55')).toBeNull();
    expect(githubPullUrl('https://github.com/example/atlas/issues/55')).toBeNull();
  });

  it('marks the rollup failing when any check failed, and records conflicts', () => {
    const status = summarizePullRequest(
      {
        url: 'https://github.com/example/atlas/pull/55',
        number: 55,
        title: 'Project page header',
        state: 'OPEN',
        isDraft: false,
        mergeStateStatus: 'DIRTY',
        headRepository: { nameWithOwner: 'example/atlas' },
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            name: 'Lint',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
          },
          {
            __typename: 'CheckRun',
            name: 'Preview build: atlas-web',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://builds.example.test/1',
          },
        ],
      },
      fetchedAt
    );
    expect(status?.rollup).toBe('failing');
    expect(status?.conflicts).toBe(true);
    expect(status?.repo).toBe('example/atlas');
    expect(status?.checks.find((check) => check.state === 'failing')?.name).toBe(
      'Preview build: atlas-web'
    );
  });

  it('marks a rollup pending while a check is still running', () => {
    const status = summarizePullRequest(
      {
        url: 'https://github.com/example/atlas/pull/9',
        number: 9,
        title: 'Pending',
        state: 'OPEN',
        mergeStateStatus: 'UNSTABLE',
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'tests', status: 'IN_PROGRESS', conclusion: '' },
        ],
      },
      fetchedAt
    );
    expect(status?.rollup).toBe('pending');
    expect(status?.conflicts).toBe(false);
  });

  it('reads a commit status context', () => {
    const status = summarizePullRequest(
      {
        url: 'https://github.com/example/atlas/pull/3',
        number: 3,
        title: 'Status',
        state: 'OPEN',
        statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci/local', state: 'FAILURE' }],
      },
      fetchedAt
    );
    expect(status?.rollup).toBe('failing');
    expect(status?.checks[0]?.name).toBe('ci/local');
  });

  it('classifies a closed draft pull request as closed and preserves metadata', () => {
    const status = summarizePullRequest(
      {
        url: 'https://github.com/example/atlas/pull/12',
        number: 12,
        title: 'Abandoned draft',
        state: 'CLOSED',
        isDraft: true,
        baseRefName: 'main',
        closedAt: '2026-12-13T12:00:00Z',
        updatedAt: '2026-12-13T12:00:00Z',
      },
      fetchedAt
    );
    expect(status?.state).toBe('closed');
    expect(status?.baseBranch).toBe('main');
    expect(status?.closedAt).toBe('2026-12-13T12:00:00Z');
  });

  it('extracts canonical github.com repositories from remote URLs and rejects unsafe values', () => {
    expect(parseGitHubRepoUrl('https://github.com/example/atlas.git')).toBe('example/atlas');
    expect(parseGitHubRepoUrl('https://github.com/example/atlas/')).toBe('example/atlas');
    expect(parseGitHubRepoUrl('git@github.com:example/my.repo.git')).toBe('example/my.repo');
    expect(parseGitHubRepoUrl('ssh://git@github.com/example/atlas.git')).toBe('example/atlas');
    expect(parseGitHubRepoUrl('ssh://git@github.com:22/example/atlas')).toBe('example/atlas');

    for (const bad of [
      '',
      'https://github.com.evil/example/atlas',
      'https://gitlab.com/example/atlas.git',
      'https://github.com/example/atlas?token=1',
      'https://github.com/example/..',
      'https://github.com/example/atlas/extra',
      'git@github.com:example/atlas\nmore',
    ]) {
      expect(parseGitHubRepoUrl(bad)).toBeNull();
    }
  });

  it('rejects option-like or malformed branch names', () => {
    expect(isValidBranchName('go-143')).toBe(true);
    expect(isValidBranchName('feat/billing_v2+fix')).toBe(true);
    for (const bad of ['', '-v', '--head=main', 'has space', 'bad\nbranch', 'a'.repeat(256)]) {
      expect(isValidBranchName(bad)).toBe(false);
    }
  });

  it('summarizes branch PRs with active PRs first, filtered by head branch and deduplicated', () => {
    const list = summarizeBranchPullRequests(
      [
        {
          url: 'https://github.com/example/atlas/pull/70',
          number: 70,
          title: 'First attempt',
          state: 'MERGED',
          headRefName: 'go-143',
          baseRefName: 'main',
          mergedAt: '2026-12-10T00:00:00Z',
        },
        {
          url: 'https://github.com/example/atlas/pull/74',
          number: 74,
          title: 'Follow-up fix',
          state: 'OPEN',
          headRefName: 'go-143',
          baseRefName: 'main',
        },
        {
          url: 'https://github.com/example/atlas/pull/74/files',
          number: 74,
          title: 'Duplicate URL',
          state: 'OPEN',
          headRefName: 'go-143',
        },
        {
          url: 'https://github.com/example/atlas/pull/75',
          number: 75,
          title: 'Wrong branch',
          state: 'OPEN',
          headRefName: 'other-branch',
        },
        {
          url: 'https://github.com/example/atlas/pull/72',
          number: 72,
          title: 'Closed retry',
          state: 'CLOSED',
          headRefName: 'go-143',
        },
      ],
      fetchedAt,
      'go-143'
    );
    expect(list?.map((pr) => [pr.number, pr.state])).toEqual([
      [74, 'open'],
      [72, 'closed'],
      [70, 'merged'],
    ]);
    expect(summarizeBranchPullRequests({ not: 'an array' }, fetchedAt)).toBeNull();
  });

  it('builds exact gh pr list arguments for a repository and branch', () => {
    const args = buildBranchPrListArgs('example/atlas', 'feat/go-143');
    expect(args.slice(0, 6)).toEqual([
      'pr',
      'list',
      '--repo=example/atlas',
      '--head=feat/go-143',
      '--state=all',
      '--limit=20',
    ]);
    expect(args[6]).toBe('--json');
    expect(args[7]).toContain('headRefName');
    expect(args[7]).toContain('mergedAt');
  });
});
