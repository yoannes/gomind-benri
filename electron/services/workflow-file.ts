import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectConfig, RepoWorkflowFile } from '../../src/shared/types';
import { resolveProjectRoot } from './skills';
import { execRemote, shellQuote } from './ssh';

const MAX_WORKFLOW_BYTES = 200_000;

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

function remoteReadScript(root: string): string {
  return `
set -eu
root=${shellQuote(root)}
file="$root/benri.yaml"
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

  const filePath = `${root.replace(/\/+$/, '')}/benri.yaml`;
  const res = await execRemote(project, remoteReadScript(root), 20000);
  if (!res.ok) {
    return failed(root, filePath, res.error ?? 'Could not read benri.yaml.');
  }
  return { ok: true, root, path: filePath, yaml: yamlFromText(res.stdout), error: null };
}
