import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readRepoWorkflow } from '../electron/services/workflow-file';
import type { ProjectConfig } from '../src/shared/types';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function projectAt(root: string): ProjectConfig {
  return {
    id: root,
    name: 'Test',
    connectionType: 'ssh',
    serverAddress: '',
    orcaMode: 'remote-ssh',
    orcaRepoPath: root,
    pollIntervalSec: 5,
    createdAt: '',
    updatedAt: '',
  };
}

describe('repository benri.yaml', () => {
  it('reads benri.yaml from a local repository root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);
    const yaml = 'version: 1\ngomind:\n  collection: demo-tasks\n';
    await fs.writeFile(path.join(root, 'benri.yaml'), yaml);

    const read = await readRepoWorkflow(projectAt(root));
    expect(read.ok).toBe(true);
    expect(read.root).toBe(root);
    expect(read.path).toBe(path.join(root, 'benri.yaml'));
    expect(read.yaml).toBe(yaml);
    expect(read.error).toBeNull();
  });

  it('treats a missing benri.yaml as empty', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);

    const read = await readRepoWorkflow(projectAt(root));
    expect(read).toEqual({
      ok: true,
      root,
      path: path.join(root, 'benri.yaml'),
      yaml: null,
      error: null,
    });
  });

  it('rejects a benri.yaml larger than 200 KB', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);
    await fs.writeFile(path.join(root, 'benri.yaml'), Buffer.alloc(200_001, 0x61));

    const read = await readRepoWorkflow(projectAt(root));
    expect(read.ok).toBe(false);
    expect(read.yaml).toBeNull();
    expect(read.error).toBe('benri.yaml is larger than 200 KB.');
  });
});
