import { execFileSync } from 'node:child_process';
import { protection } from './agent-guards/lint-policy';
import { isVersionUpdate } from './version-updates';

const installation = [
  '.github/workflows/protected-files.yml',
  'scripts/check-protected-files.ts',
  'scripts/version-updates.ts',
  'tests/protected-files.test.ts',
  'tests/version-updates.test.ts',
];
const manifests = new Set(['package.json', 'bun.lock', 'relay/Cargo.toml', 'relay/Cargo.lock']);

function ordinaryFile(path: string) {
  if (protection(path) || installation.includes(path.toLowerCase())) return false;
  if (/(?:^|\/)\.|[\\\uFFFD\p{Cc}\p{Cf}]/u.test(path)) return false;
  if (/(?:^|\/)[^/]+\.config\.tsx?$/i.test(path)) return false;
  if (/(^|\/)(?:agents\.override|claude\.local|gemini|skill|copilot-instructions)\.md$/i.test(path))
    return false;
  return (
    path === 'README.md' ||
    path === 'e2e/app-tests.md' ||
    path === 'e2e/relay-tests.md' ||
    /^src\/.+\.(?:tsx?|css|html)$/.test(path) ||
    /^electron\/.+\.ts$/.test(path) ||
    /^relay\/(?:src|tests)\/.+\.rs$/.test(path) ||
    /^tests\/.+\.tsx?$/.test(path) ||
    /^e2e\/tests\/.+\.e2e\.ts$/.test(path) ||
    /^docs\/.+\.(?:md|png|jpe?g|gif|webp)$/.test(path)
  );
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

// Read the actual Git entries. A symlink, executable bit or submodule must
// never become an ordinary source change merely because its name looks right.
function changes(cwd: string, base: string, head: string) {
  const raw = git(
    cwd,
    'diff',
    '--raw',
    '--no-abbrev',
    '-z',
    '--no-renames',
    '--ignore-submodules=none',
    '--no-ext-diff',
    '--no-textconv',
    base,
    head,
    '--'
  ).split('\0');
  const files = [];
  for (let index = 0; index < raw.length - 1; index += 2) {
    const [before, after, oldId, newId, status] = raw[index].slice(1).split(' ');
    const path = raw[index + 1];
    if (!path || !status) throw new Error('Invalid Git change record');
    const regular = [before, after].every((mode) => mode === '100644' || mode === '000000');
    files.push({ path, regular, oldId, newId, status });
  }
  return files;
}

type Change = ReturnType<typeof changes>[number];

function allowed(cwd: string, file: Change, installing: boolean) {
  const { path, status, regular, oldId, newId } = file;
  if (!regular) return false;
  if (installing && installation.includes(path)) return true;
  if (installing && path === 'CONTRIBUTING.md' && status === 'M') return true;
  if (ordinaryFile(path)) return true;
  if (status !== 'M' || !manifests.has(path)) return false;
  const blob = (id: string) => git(cwd, 'cat-file', 'blob', id);
  try {
    return isVersionUpdate(path, blob(oldId), blob(newId));
  } catch {
    // Malformed input is a denial. Parser errors may include manifest contents.
    return false;
  }
}

export function blockedPaths(cwd: string, base: string, head: string, event: string) {
  const sha = /^[0-9a-f]{40}$/;
  if (!sha.test(base) || !sha.test(head)) throw new Error('Expected two commit SHAs');
  if (
    event === 'push' &&
    /^0+$/.test(base) &&
    git(cwd, 'rev-list', '--parents', '-1', head).trim() === head
  )
    return [];
  const from = event === 'pull_request_target' ? git(cwd, 'merge-base', base, head).trim() : base;
  const files = changes(cwd, from, head);
  // Only the first installation can introduce the complete set of check files.
  const installing =
    !git(cwd, 'ls-tree', '--name-only', base, '--', ...installation) &&
    installation.every((path) => files.some((file) => file.path === path && file.status === 'A'));
  return files.filter((file) => !allowed(cwd, file, installing)).map((file) => file.path);
}

if (import.meta.main) {
  const [, , base, head] = process.argv;
  const denied = blockedPaths(process.cwd(), base, head, process.env.GITHUB_EVENT_NAME ?? '');
  for (const path of denied)
    console.error(`Change outside the allowed scope in ${JSON.stringify(path)}`);
  if (denied.length) process.exitCode = 1;
}
