import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { matchingFiles } from '../electron/services/code-rule-files';
import * as ssh from '../electron/services/ssh';
import {
  hashWorkflowYaml,
  readRepoWorkflow,
  saveRepoWorkflow,
} from '../electron/services/workflow-file';
import { isRulePath, parseRule, ruleDirectory, ruleProposals } from '../src/shared/code-rules';
import type { ProjectConfig } from '../src/shared/types';

const dirs: string[] = [];

describe('repository code rules', () => {
  it('defaults to code-rules and accepts an optional directory without a task mapping', () => {
    expect(ruleDirectory(null)).toBe('code-rules');
    expect(ruleDirectory('version: 1\nautopilot: {}')).toBe('code-rules');
    expect(ruleDirectory('codeRules:\n  directory: Docs/Code Review')).toBe('Docs/Code Review');
    expect(ruleDirectory('codeRules:\n  directory: ./code-review/')).toBe('code-review');
    for (const folder of [
      '..',
      '.',
      '/tmp',
      'nested//dir',
      '.git/hooks',
      '../elsewhere',
      '',
      '~',
      'dir\\file',
    ]) {
      expect(() => ruleDirectory(JSON.stringify({ codeRules: { directory: folder } }))).toThrow();
    }
  });

  it('restricts rule files to relative Markdown paths outside hidden and agent directories', () => {
    expect(isRulePath('Backend/宣言.md')).toBe(true);
    for (const path of [
      'AGENTS.md',
      'sub/claude.md',
      'file.md/../outside.md',
      '.git/a.md',
      '~/.ssh/key.md',
      '/file.md',
      'secret.md\n',
      'file.md.sh',
      'file.md\0',
    ]) {
      expect(isRulePath(path)).toBe(false);
    }
  });

  it('distinguishes omitted scope and explicit empty lists and preserves body fences', async () => {
    const input = { paths: ['src/Top.ts', 'src/child/a.ts', 'else.ts'], partial: false };
    const scoped =
      '---\r\nlayer: TS\r\napplies-to: ["src/**/*.ts"]\r\ncross-refs: []\r\n---\r\n# Rule\r\n---\r\nBody';
    expect(parseRule(scoped)).toEqual({
      patterns: ['src/**/*.ts'],
      body: '# Rule\r\n---\r\nBody',
      error: null,
    });
    for (const [markdown, paths] of [
      ['# General', input.paths],
      ['---\napplies-to: []\n---\n# Index', []],
      [scoped, input.paths.slice(0, 2)],
      [`\uFEFF${scoped}`, input.paths.slice(0, 2)],
    ] as const) {
      expect(await matchingFiles(input, markdown, () => true)).toEqual({
        ok: true,
        value: { paths, count: paths.length, partial: false },
      });
    }
    for (const scope of [
      'null',
      '"src/*"',
      '[123]',
      '["[broken"]',
      '["../oops"]',
      '[',
      '["{1..90000}"]',
    ]) {
      expect(parseRule(`---\napplies-to: ${scope}\n---\n# Test`).error).toBeTruthy();
    }
    expect(parseRule('---\ninvalid').error).toBeTruthy();
  });

  it('separates chat from proposals and requires scope, a safe path and documentation', () => {
    const body =
      '---\napplies-to: ["src/**"]\n---\n# Rule\n```ts\nexample()\n```\n[Docs](https://example.org/guide)\n';
    const { summary, proposals } = ruleProposals(
      `For this stack\n~~~rule api/review.md\n${body}~~~\n~~~rule ../bad.md\n${body}~~~\n~~~rule no-link.md\n${body.split('[Docs]')[0]}~~~\n~~~rule unscoped.md\nNo globs\n~~~`
    );
    expect(summary).toBe('For this stack');
    expect(proposals[0]).toEqual({ path: 'api/review.md', markdown: body, error: null });
    expect(proposals.slice(1).map((item) => !!item.error)).toEqual([true, true, true]);
    expect(ruleProposals('~~~rule incomplete.md\nDraft').proposals).toEqual([]);
  });
});

afterEach(async () => {
  mock.restore();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function projectAt(root: string): ProjectConfig {
  spyOn(ssh, 'execRemote').mockImplementation((_, script) =>
    ssh.execLocal('/bin/sh', ['-c', script])
  );
  spyOn(ssh, 'execRemoteWithStdin').mockImplementation(async (_, script, input) => {
    const result = spawnSync('/bin/sh', ['-c', script], { input, encoding: 'utf8' });
    return {
      ok: result.status === 0,
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: 0,
      error: result.stderr || null,
    };
  });
  return {
    id: root,
    name: 'Test',
    connectionType: 'ssh',
    serverAddress: '',
    repositoryPath: root,
    pollIntervalSec: 5,
    createdAt: '',
    updatedAt: '',
  };
}

describe('repository benri.yaml', () => {
  it('reads benri.yaml from the project host', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);
    const yaml = 'version: 1\ngomind:\n  collection: demo-tasks\n';
    await fs.writeFile(path.join(root, 'benri.yaml'), yaml);

    const read = await readRepoWorkflow(projectAt(root));
    expect(read.ok).toBe(true);
    expect(read.root).toBe(root);
    expect(read.path).toBe(path.join(root, 'benri.yaml'));
    expect(read.yaml).toBe(yaml);
    expect(read.hash).toBe(hashWorkflowYaml(yaml));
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
      hash: null,
      error: null,
    });
  });

  it('creates, updates and conflict-checks benri.yaml in the repository root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);
    const project = projectAt(root);
    const initial = 'version: 1\ngomind:\n  collection: demo-tasks';

    const created = await saveRepoWorkflow(project, initial, null);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await fs.readFile(path.join(root, 'benri.yaml'), 'utf8')).toBe(`${initial}\n`);

    const updatedYaml = 'version: 1\ngomind:\n  collection: renamed-tasks\n';
    const updated = await saveRepoWorkflow(project, updatedYaml, created.hash);
    expect(updated.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'benri.yaml'), 'utf8')).toBe(updatedYaml);

    const conflict = await saveRepoWorkflow(project, 'version: 1\n', created.hash);
    expect(conflict).toMatchObject({ ok: false, code: 'conflict' });
    expect(await fs.readFile(path.join(root, 'benri.yaml'), 'utf8')).toBe(updatedYaml);
  });

  it('rejects empty, invalid, null-byte and symlink writes without altering disk', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-workflow-'));
    dirs.push(root);
    const project = projectAt(root);

    for (const bad of ['', '   ', 'foo: [bar', '- list-item', 'version: 1\0']) {
      const res = await saveRepoWorkflow(project, bad, null);
      expect(res).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(await readRepoWorkflow(project)).toMatchObject({ ok: true, yaml: null, hash: null });

    const target = path.join(root, 'outside.yaml');
    await fs.writeFile(target, 'version: 1\n');
    await fs.symlink(target, path.join(root, 'benri.yaml'));
    const symlinkRes = await saveRepoWorkflow(
      project,
      'version: 1\ngomind:\n  collection: x\n',
      hashWorkflowYaml('version: 1\n')
    );
    expect(symlinkRes).toMatchObject({ ok: false, code: 'invalid' });
    expect(await fs.readFile(target, 'utf8')).toBe('version: 1\n');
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
