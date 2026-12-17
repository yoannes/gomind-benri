import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface GitRepoFixture {
  readonly repoPath: string;
  readonly worktreePath: string;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Benri Test',
      GIT_AUTHOR_EMAIL: 'benri@example.test',
      GIT_COMMITTER_NAME: 'Benri Test',
      GIT_COMMITTER_EMAIL: 'benri@example.test',
    },
    stdio: 'ignore',
  });
}

export function createGitRepoFixture(
  remoteHome: string,
  options?: { workflowYaml?: string }
): GitRepoFixture {
  const repoPath = path.join(remoteHome, 'repos', 'demo-app');
  const worktreePath = path.join(remoteHome, 'repos', 'demo-app-feature');
  mkdirSync(repoPath, { recursive: true });

  git(repoPath, 'init', '-b', 'main');
  writeFileSync(path.join(repoPath, 'README.md'), '# Demo Repo\n');
  if (options?.workflowYaml) {
    writeFileSync(path.join(repoPath, 'benri.yaml'), options.workflowYaml);
  }
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'Initial commit');
  git(repoPath, 'worktree', 'add', '-b', 'feat/e2e-demo', worktreePath);

  return { repoPath, worktreePath };
}
