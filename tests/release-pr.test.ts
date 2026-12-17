import { expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';

function workflow(name: string) {
  const path = join(import.meta.dir, '..', '.github', 'workflows', name);
  return YAML.parse(readFileSync(path, 'utf8'));
}

const merge = workflow('release-pr.yml');
const release = workflow('release.yml');
const sha = 'a'.repeat(40);

// Run the workflow's Bash with no external executables or inherited credentials.
// Stub gh's filtered responses and record every attempted write on stdout.
const github = `
gh() {
  case "$2" in
    "repos/$GH_REPO/contents/package.json?ref=$MERGE_SHA") echo "$VERSION" ;;
    "repos/$GH_REPO/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=$MERGE_SHA&per_page=1")
      echo "$CI_RESULT" ;;
    "repos/$GH_REPO/actions/workflows/protected-files.yml/runs?event=push&branch=main&head_sha=$MERGE_SHA&per_page=1")
      echo "$POLICY_RESULT" ;;
    "repos/$GH_REPO/compare/$MERGE_SHA...main") echo "$BASE" ;;
    --method)
      echo "$*"
      [[ $4 != */git/refs || $TAG_EXISTS != true ]] ;;
    *) return 1 ;;
  esac
}
`;

function run(script: string, env: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'benri-release-'));
  try {
    return spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
      cwd,
      env: { PATH: '', HOME: cwd, GITHUB_OUTPUT: join(cwd, 'output'), ...env },
      encoding: 'utf8',
      timeout: 3000,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function simulate(version: string, env: Record<string, string> = {}) {
  const [validate, checks, tag] = merge.jobs.tag.steps;
  return run(
    [
      github,
      validate.run,
      'IFS="=" read -r key TAG < "$GITHUB_OUTPUT"',
      '[[ $key == tag ]]',
      checks.run,
      tag.run,
      merge.jobs.dispatch.steps[0].run,
    ].join('\n'),
    {
      GH_REPO: 'fixture/benri',
      MERGE_SHA: sha,
      VERSION: version,
      BRANCH: `release/${version}`,
      PR_TITLE: `Release v${version}`,
      CI_RESULT: 'success',
      POLICY_RESULT: 'success',
      BASE: sha,
      ...env,
    }
  );
}

it('only considers owner-merged release branches from the same repository', () => {
  expect(merge.on).toEqual({ pull_request_target: { branches: ['main'], types: ['closed'] } });
  const condition = merge.jobs.tag.if;
  expect(condition).toContain('github.event.pull_request.merged == true');
  expect(condition).toContain(
    'github.event.pull_request.merged_by.login == github.repository_owner'
  );
  expect(condition).toContain('github.event.pull_request.head.repo.full_name == github.repository');
  expect(condition).toContain("startsWith(github.event.pull_request.head.ref, 'release/')");
  expect(merge.env.MERGE_SHA).toContain('github.event.pull_request.merge_commit_sha');
  expect(merge.jobs.dispatch.needs).toBe('tag');
  expect(merge.jobs.dispatch.steps[0].env.TAG).toContain('needs.tag.outputs.tag');
  expect(release.on.workflow_dispatch.inputs.expected_sha.required).toBe(true);
  expect(release.jobs.candidate.if).toContain("github.ref_type == 'tag'");
  expect(release.jobs.candidate.steps[1].env.EXPECTED_SHA).toContain('inputs.expected_sha');
});

it('creates a fresh tag at the checked merge and dispatches the build on that tag', () => {
  for (const version of ['0.1.1', '1.2.0-alpha.1', '1.2.0-beta.2', '1.2.0-rc.0']) {
    const result = simulate(version);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      `api --method POST repos/fixture/benri/git/refs -f ref=refs/tags/v${version} -f sha=${sha}`,
      `api --method POST repos/fixture/benri/actions/workflows/release.yml/dispatches -f ref=v${version} -f inputs[expected_sha]=${sha}`,
    ]);
  }
});

it('makes no writes for invalid metadata, failed checks or a commit outside main', () => {
  const cases: Record<string, string>[] = [
    { BRANCH: 'feature/example' },
    { PR_TITLE: 'Release v0.1.2' },
    { VERSION: '0.1.2' },
    { MERGE_SHA: '' },
    { CI_RESULT: 'failure' },
    { POLICY_RESULT: 'cancelled' },
    { BASE: 'b'.repeat(40) },
  ];
  for (const result of [
    ...cases.map((env) => simulate('0.1.1', env)),
    simulate('0.1.01'),
    simulate('0.1.1-dev.1'),
  ]) {
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('--method');
  }
});

it('stops on a tag collision without updating the ref or starting a duplicate build', () => {
  const result = simulate('0.1.1', { TAG_EXISTS: 'true' });
  expect(result.status).toBe(1);
  expect(result.stdout.trim()).toBe(
    `api --method POST repos/fixture/benri/git/refs -f ref=refs/tags/v0.1.1 -f sha=${sha}`
  );
});

it('rejects a dispatched tag that changed before checkout', () => {
  const candidate = release.jobs.candidate.steps[1];
  const result = run(`git() { echo "${sha}"; }\n${candidate.run}`, {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    EXPECTED_SHA: 'b'.repeat(40),
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('expected release commit');
});
