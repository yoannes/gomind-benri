import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectConfig, RepoWorkflowFile } from '../../src/shared/types';
import { resolveProjectRoot } from './skills';
import { execRemote, execRemoteWithStdin, shellQuote } from './ssh';

const MAX_WORKFLOW_BYTES = 200_000;

export type WriteRepoWorkflowResult =
  | { ok: true; root: string; path: string; hash: string }
  | { ok: false; code: 'conflict' | 'invalid' | 'failed'; error: string };

export function hashWorkflowYaml(yaml: string | null | undefined): string | null {
  const trimmed = yaml?.trim() ?? '';
  if (!trimmed) return null;
  return crypto
    .createHash('sha256')
    .update(yaml ?? '', 'utf8')
    .digest('hex');
}

function emptyFile(root: string | null, filePath: string | null): RepoWorkflowFile {
  return { ok: true, root, path: filePath, yaml: null, error: null };
}

function failed(root: string | null, filePath: string | null, error: string): RepoWorkflowFile {
  return { ok: false, root, path: filePath, yaml: null, error };
}

function yamlFromText(text: string): string | null {
  return text.trim() ? text : null;
}

async function readLocalWorkflow(root: string): Promise<RepoWorkflowFile> {
  const filePath = path.join(root, 'benri.yaml');
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return emptyFile(root, filePath);
    if (stat.size > MAX_WORKFLOW_BYTES) {
      return failed(root, filePath, 'benri.yaml is larger than 200 KB.');
    }
    return {
      ok: true,
      root,
      path: filePath,
      yaml: yamlFromText(await fs.readFile(filePath, 'utf8')),
      error: null,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return emptyFile(root, filePath);
    return failed(root, filePath, err instanceof Error ? err.message : String(err));
  }
}

function remoteReadScript(root: string, regularOnly: boolean): string {
  return `
set -eu
root=${shellQuote(root)}
file="$root/benri.yaml"
${regularOnly ? 'if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then exit 2; fi' : ''}
if [ ! -f "$file" ]; then exit 0; fi
bytes=$(wc -c < "$file" | tr -d '[:space:]')
if [ "$bytes" -gt ${MAX_WORKFLOW_BYTES} ]; then
  echo "benri.yaml is larger than 200 KB." >&2
  exit 2
fi
cat "$file"
`.trim();
}

/**
 * Read `<root>/benri.yaml`. A missing file is an empty result.
 * Direct repository paths always refer to the server, even when the same path exists locally.
 */
export async function readRepoWorkflow(project: ProjectConfig): Promise<RepoWorkflowFile> {
  const root = await resolveProjectRoot(project);
  if (!root) {
    return failed(null, null, 'This project has no root worktree path.');
  }

  if (!project.repositoryPath) {
    try {
      const rootStat = await fs.stat(root);
      if (rootStat.isDirectory()) return readLocalWorkflow(root);
    } catch {
      // The checkout is on the project host.
    }
  }

  return readHostWorkflow(project, root);
}

/** Use the same checkout as host-side tools even when the desktop has a namesake. */
export async function readHostWorkflow(
  project: ProjectConfig,
  root: string,
  signal?: AbortSignal,
  regularOnly = false
): Promise<RepoWorkflowFile> {
  const filePath = `${root.replace(/\/+$/, '')}/benri.yaml`;
  const res = await execRemote(project, remoteReadScript(root, regularOnly), 20000, signal);
  if (!res.ok) {
    return failed(root, filePath, res.error ?? 'Could not read benri.yaml.');
  }
  return { ok: true, root, path: filePath, yaml: yamlFromText(res.stdout), error: null };
}

async function writeLocalWorkflow(
  root: string,
  yaml: string,
  expectedHash: string | null
): Promise<WriteRepoWorkflowResult> {
  const filePath = path.join(root, 'benri.yaml');
  let current: string | null = null;
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        ok: false,
        code: 'invalid',
        error: 'Refusing to overwrite symlink or non-file benri.yaml.',
      };
    }
    current = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ok: false, code: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (hashWorkflowYaml(current) !== expectedHash) {
    return {
      ok: false,
      code: 'conflict',
      error: 'Repository benri.yaml changed externally. Reload and try saving again.',
    };
  }
  const tmpPath = path.join(root, `.benri.yaml.tmp.${crypto.randomUUID()}`);
  try {
    await fs.writeFile(tmpPath, yaml, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
    await fs.rename(tmpPath, filePath);
    return { ok: true, root, path: filePath, hash: hashWorkflowYaml(yaml) ?? '' };
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return { ok: false, code: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

function remoteWriteScript(root: string, expectedHash: string | null, tmpName: string): string {
  return `
set -eu
root=${shellQuote(root)}
file="$root/benri.yaml"
tmp="$root/${tmpName}"
expected=${shellQuote(expectedHash ?? '')}
if [ ! -d "$root" ]; then
  echo "Repository root directory does not exist." >&2
  exit 2
fi
if [ -L "$file" ]; then
  echo "Refusing to overwrite symlink benri.yaml." >&2
  exit 3
fi
if [ -e "$file" ] && [ ! -f "$file" ]; then
  echo "benri.yaml exists and is not a regular file." >&2
  exit 3
fi
hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}
actual=""
if [ -f "$file" ]; then
  if [ -n "$(tr -d '[:space:]' < "$file")" ]; then
    actual=$(hash_file "$file")
  fi
fi
if [ "$actual" != "$expected" ]; then
  echo "CONFLICT: Repository benri.yaml changed externally." >&2
  exit 42
fi
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
bytes=$(wc -c < "$tmp" | tr -d '[:space:]')
if [ "$bytes" -gt ${MAX_WORKFLOW_BYTES} ]; then
  echo "benri.yaml is larger than 200 KB." >&2
  exit 3
fi
mv -f "$tmp" "$file"
trap - EXIT
`.trim();
}

export async function writeRepoWorkflow(
  project: ProjectConfig,
  yaml: string,
  expectedHash: string | null
): Promise<WriteRepoWorkflowResult> {
  const buf = Buffer.from(yaml, 'utf8');
  if (buf.byteLength > MAX_WORKFLOW_BYTES) {
    return { ok: false, code: 'invalid', error: 'benri.yaml is larger than 200 KB.' };
  }
  const root = await resolveProjectRoot(project);
  if (!root) {
    return { ok: false, code: 'failed', error: 'This project has no root worktree path.' };
  }
  if (!project.repositoryPath) {
    try {
      const rootStat = await fs.stat(root);
      if (rootStat.isDirectory()) return writeLocalWorkflow(root, yaml, expectedHash);
    } catch {
      // The checkout is on the project host.
    }
  }
  const filePath = `${root.replace(/\/+$/, '')}/benri.yaml`;
  const tmpName = `.benri.yaml.tmp.${crypto.randomUUID()}`;
  const res = await execRemoteWithStdin(
    project,
    remoteWriteScript(root, expectedHash, tmpName),
    buf,
    20000
  );
  if (!res.ok) {
    if (res.exitCode === 42) {
      return {
        ok: false,
        code: 'conflict',
        error: 'Repository benri.yaml changed externally. Reload and try saving again.',
      };
    }
    return {
      ok: false,
      code: res.exitCode === 3 ? 'invalid' : 'failed',
      error: res.error ?? 'Could not write benri.yaml.',
    };
  }
  return { ok: true, root, path: filePath, hash: hashWorkflowYaml(yaml) ?? '' };
}
