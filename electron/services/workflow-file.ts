import crypto from 'node:crypto';
import YAML from 'yaml';
import type {
  ProjectConfig,
  RepoWorkflowFile,
  WriteRepoWorkflowResult,
} from '../../src/shared/types';
import { execRemote, execRemoteWithStdin, shellQuote } from './ssh';

const MAX_WORKFLOW_BYTES = 200_000;

export function hashWorkflowYaml(yaml: string | null | undefined): string | null {
  const trimmed = yaml?.trim() ?? '';
  if (!trimmed) return null;
  return crypto
    .createHash('sha256')
    .update(yaml ?? '', 'utf8')
    .digest('hex');
}

function failed(root: string | null, filePath: string | null, error: string): RepoWorkflowFile {
  return { ok: false, root, path: filePath, yaml: null, hash: null, error };
}

function yamlFromText(text: string): string | null {
  return text.trim() ? text : null;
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
  const root = project.repositoryPath?.trim();
  if (!root) {
    return failed(null, null, 'This project has no root worktree path.');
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
  const yaml = yamlFromText(res.stdout);
  return { ok: true, root, path: filePath, yaml, hash: hashWorkflowYaml(yaml), error: null };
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
  const root = project.repositoryPath?.trim();
  if (!root) {
    return { ok: false, code: 'failed', error: 'This project has no root worktree path.' };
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

function validateWorkflowDocument(rawYaml: string): string | null {
  if (rawYaml.includes('\0')) {
    return 'Workflow YAML contains invalid null bytes.';
  }
  const trimmed = rawYaml.trim();
  if (!trimmed) {
    return 'Workflow YAML cannot be empty.';
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(trimmed);
  } catch (err) {
    return `Invalid YAML syntax: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'Workflow YAML must be a YAML object.';
  }
  return null;
}

export async function saveRepoWorkflow(
  project: ProjectConfig,
  yaml: string,
  expectedHash: string | null
): Promise<WriteRepoWorkflowResult> {
  const error = validateWorkflowDocument(yaml);
  if (error) return { ok: false, code: 'invalid', error };
  const normalized = yaml.endsWith('\n') ? yaml : `${yaml}\n`;
  return writeRepoWorkflow(project, normalized, expectedHash);
}
