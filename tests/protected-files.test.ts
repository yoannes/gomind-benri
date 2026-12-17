import { expect, it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { blockedPaths } from '../scripts/check-protected-files';

const root = resolve(import.meta.dir, '..');
const {
  GITHUB_ACTOR,
  GITHUB_EVENT_NAME,
  GITHUB_EVENT_PATH,
  GITHUB_REF,
  GITHUB_REPOSITORY_OWNER,
  GITHUB_SHA,
} = process.env;

function isRepositoryOwnerChange(): boolean {
  if (!GITHUB_REPOSITORY_OWNER) return false;
  if (GITHUB_EVENT_NAME === 'pull_request' && GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
    return event.pull_request?.user?.login === GITHUB_REPOSITORY_OWNER;
  }
  return GITHUB_EVENT_NAME === 'push' && GITHUB_ACTOR === GITHUB_REPOSITORY_OWNER;
}

// Run the same policy in the existing required job for non-owner changes. A
// pull_request checkout is the proposed merge, whereas the independent workflow
// inspects the PR head.
if (
  (GITHUB_EVENT_NAME === 'pull_request' ||
    (GITHUB_EVENT_NAME === 'push' && GITHUB_REF === 'refs/heads/main')) &&
  !isRepositoryOwnerChange()
) {
  it('keeps protected files unchanged in the proposed GitHub revision', () => {
    assert.ok(GITHUB_EVENT_PATH && GITHUB_SHA);
    const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
    const base = GITHUB_EVENT_NAME === 'pull_request' ? event.pull_request.base.sha : event.before;
    expect(blockedPaths(root, base, GITHUB_SHA, GITHUB_EVENT_NAME)).toEqual([]);
  });
}

it('checks protected paths on installation, PRs and multi-commit pushes', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'protected-files-'));
  const env = { PATH: process.env.PATH, HOME: cwd };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 5000 }).trim();
  // Build synthetic trees directly in the fixture index, including symlinks.
  function stage(path: string, content: string, mode = '100644') {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd,
      env,
      input: content,
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    git('update-index', '--add', '--cacheinfo', mode, blob, path);
  }
  function snapshot() {
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.org',
      'commit',
      '-qm',
      'Fixture'
    );
    return git('rev-parse', 'HEAD');
  }
  function compare(base: string, head: string, event = 'push') {
    return blockedPaths(cwd, base, head, event);
  }
  try {
    git('init', '-q');
    stage('AGENTS.md', 'rules');
    stage('CLAUDE.md', 'AGENTS.md', '120000');
    stage('.github/CODEOWNERS', 'owner');
    stage('.github/workflows/ci.yml', 'checks');
    stage('package.json', '{"version":"1.0.0"}');
    stage('CONTRIBUTING.md', 'initial guide');
    const original = snapshot();
    const workflow = '.github/workflows/protected-files.yml';
    stage(workflow, 'policy');
    stage('scripts/check-protected-files.ts', 'checker');
    stage('scripts/version-updates.ts', 'versions');
    stage('tests/protected-files.test.ts', 'tests');
    stage('tests/version-updates.test.ts', 'tests');
    stage('CONTRIBUTING.md', 'installation guide');
    const installed = snapshot();
    expect(compare(original, installed)).toEqual([]);
    expect(compare('0'.repeat(40), original)).toEqual([]);

    stage('AGENTS.md', 'other');
    stage('CLAUDE.md', 'other.md', '120000');
    git('update-index', '--force-remove', '.github/CODEOWNERS', '.github/workflows/ci.yml');
    stage('.github/workflows/moved.yml', 'checks');
    const rejected = snapshot();
    const protectedChanges = [
      '.github/CODEOWNERS',
      '.github/workflows/ci.yml',
      '.github/workflows/moved.yml',
      'AGENTS.md',
      'CLAUDE.md',
    ];
    expect(compare(original, rejected)).toEqual(protectedChanges);
    expect(compare(installed, rejected, 'pull_request_target')).toEqual(protectedChanges);

    git('switch', '-q', '-c', 'feature', installed);
    for (const path of [
      'src/renderer/main.tsx',
      'src/shared/types.ts',
      'src/renderer/styles.css',
      'src/renderer/index.html',
      'electron/main.ts',
      'relay/src/main.rs',
      'relay/tests/relay.rs',
      'tests/app.test.ts',
      'e2e/tests/app/projects.e2e.ts',
      'e2e/tests/relay/protocol.e2e.ts',
      'e2e/app-tests.md',
      'e2e/relay-tests.md',
      'docs/usage.md',
      'docs/example.png',
      'README.md',
    ])
      stage(path, 'change');
    stage('package.json', '{"version":"1.1.0"}');
    const feature = snapshot();
    expect(compare(installed, feature)).toEqual([]);
    expect(compare(rejected, feature, 'pull_request_target')).toEqual([]);
    const forbidden = [
      workflow,
      'scripts/check-protected-files.ts',
      'scripts/version-updates.ts',
      'tests/protected-files.test.ts',
      'tests/version-updates.test.ts',
      'tests/agent-guards.test.ts',
      '.github/workflows/release.yml',
      '.github/workflows/extra.yml',
      '.github/dependabot.yml',
      'scripts/build-relay.sh',
      'vite.config.ts',
      'e2e/e2e.config.ts',
      'e2e/package.json',
      'e2e/tsconfig.json',
      'e2e/run.sh',
      'e2e/README.md',
      'e2e/stack/ssh-server.ts',
      'relay/build.rs',
      'docs/AGENTS.md',
      'docs/AGENTS.override.md',
      'docs/CLAUDE.local.md',
      'docs/skill.md',
      'docs/.claude/help.md',
      'src/knip.config.ts',
      'src/renderer/vite.config.ts',
      'src/.hidden.ts',
      'tests/other.sh',
      'other/file.ts',
      '.gitattributes',
      'code-review/testing.md',
      'LICENSE',
      'SECURITY.md',
      'CONTRIBUTING.md',
    ];
    for (const path of forbidden) stage(path, 'blocked');
    stage('package.json', '{"version":"1.2.0","scripts":{"test":"true"}}');
    stage('src/link.ts', 'README.md', '120000');
    stage('tests/command.ts', 'executable', '100755');
    git('update-index', '--add', '--cacheinfo', '160000', installed, 'src/plugin.ts');
    snapshot();
    stage('README.md', 'docs');
    const changed = compare(installed, snapshot());
    expect(changed).toEqual(
      [...forbidden, 'package.json', 'src/link.ts', 'tests/command.ts', 'src/plugin.ts'].sort()
    );
    expect(() => compare('invalid', installed)).toThrow();
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
