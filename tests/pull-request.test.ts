import { describe, expect, it } from 'bun:test';
import { githubPullUrl, summarizePullRequest } from '../src/shared/pull-request';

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
});
