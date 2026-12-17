import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Glob } from 'bun';
import register from '../.omp/hooks/pre/lint-guard';
import { guard } from '../scripts/agent-guards/pre-tool-use';

const root = resolve(import.meta.dir, '..');
const configs = [
  'biome.jsonc',
  'lefthook.toml',
  'scripts/check-suppressions.ts',
  'package.json',
  'tsconfig.json',
  'tsconfig.electron.json',
  '.editorconfig',
  'e2e/package.json',
  'e2e/tsconfig.json',
  'e2e/e2e.config.ts',
  'e2e/run.sh',
  'e2e/README.md',
  'e2e/stack/ssh-server.ts',
  'relay/Cargo.toml',
  'relay/.cargo/config.toml',
  'relay/clippy.toml',
  'code-review/README.md',
  '.codex/hooks.json',
  '.codex/config.toml',
  '.claude/settings.json',
  '.cursor/cli.json',
  '.cursor/hooks.json',
  '.omp/hooks/pre/lint-guard.ts',
  'scripts/agent-guards/lint-policy.ts',
  'tests/agent-guards.test.ts',
  '.github/workflows/ci.yml',
  '.github/CODEOWNERS',
  'AGENTS.md',
  'CLAUDE.md',
];

function config(path: string) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

it('keeps native Claude and Cursor write denials aligned with the protected files', () => {
  for (const [path, prefix] of [
    ['.claude/settings.json', 'Edit(/'],
    ['.cursor/cli.json', 'Write('],
  ]) {
    const entries: string[] = config(path).permissions.deny;
    const patterns = entries
      .filter((rule) => rule.startsWith(prefix))
      .map((rule) => new Glob(rule.slice(prefix.length, -1)));
    expect(configs.filter((file) => !patterns.some((glob) => glob.match(file)))).toEqual([]);
  }
});

describe('agent lint policy', () => {
  for (const file of configs) {
    it(`allows inspection and rejects writes to ${file}`, () => {
      expect(guard('Read', { file_path: file }, root)).toBeUndefined();
      expect(guard('Edit', { file_path: join(root, file) }, root)).toContain('read-only');
      expect(guard('Delete', { files: [file] }, root)).toContain('read-only');
      expect(guard('move', { changes: [{ from: file, to: 'copy' }] }, root)).toContain('read-only');
      expect(guard('Bash', { command: `cat '${file}' | head` }, root)).toBeUndefined();
      expect(guard('Bash', { command: `rm '${file}'` }, root)).toContain('read-only');
    });
  }

  it('covers alternate configurations, nested paths and both ends of a patch', () => {
    for (const path of [
      'src/biome.json',
      'knip.config.ts',
      '.knip.jsonc',
      '.lefthook-local.yml',
      'relay/.clippy.toml',
      'relay/rustfmt.toml',
      'src/../biome.jsonc',
      'relay\\.cargo\\config.toml',
    ]) {
      expect(guard('Write', { path }, root)).toContain('read-only');
    }
    for (const op of ['Add File', 'Update File', 'Delete File', 'Move to']) {
      const command = `*** Begin Patch\n*** ${op}: relay/clippy.toml\n*** End Patch`;
      expect(guard('apply_patch', { command }, root)).toContain('read-only');
      expect(guard('apply_patch', command, root)).toContain('read-only');
    }
    expect(guard('edit', { input: '[src/main.ts#AA]\nMV "lefthook.toml"' }, root)).toContain(
      'read-only'
    );
    expect(guard('edit', { input: '[biome.jsonc#0F]\nREM' }, root)).toContain('read-only');
    expect(guard('edit', { path: 'ci.yml' }, join(root, '.github/workflows'))).toContain(
      'read-only'
    );
  });

  it('resolves aliases even when the target does not exist yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-links-'));
    try {
      symlinkSync(join(root, 'biome.jsonc'), join(dir, 'alias'));
      symlinkSync(join(root, 'code-review'), join(dir, 'rules'));
      expect(guard('edit', { filePath: 'alias' }, dir)).toContain('read-only');
      expect(guard('write', { path: 'rules/new.md' }, dir)).toContain('read-only');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it('rejects destructive commands and hook overrides without executing them', () => {
    for (const command of [
      'cat example > biome.jsonc',
      'cat relay/clippy.toml && rm relay/clippy.toml',
      'cat other | tee .cursor/cli.json',
      'mv example scripts/check-suppressions.ts',
      'git diff --output=lefthook.toml',
      'rm -r .codex',
      'rm -r .omp/hooks',
      'printf x > bio"me".jsonc',
      'rm .git/hooks/pre-push',
      'git commit -an',
      'git push --no-verify',
      'git -c core.hooksPath=elsewhere commit',
      'git config --local core.hooksPath other',
      'LEFTHOOK=0 git push',
    ]) {
      expect(guard('Bash', { command }, root)).toBeDefined();
    }
    expect(guard('eval', { code: 'write("tsconfig.json", "{}")' }, root)).toContain('read-only');
    expect(guard('exec_command', { cmd: ['rm', 'biome.jsonc'] }, root)).toContain('read-only');
  });

  it('allows source edits, E2E specs, documentation, diagnostics and normal Git operations', () => {
    for (const command of [
      'git diff -- biome.jsonc',
      'rg complexity relay/clippy.toml | head',
      'git config --get core.hooksPath',
      'git log -n 2',
      'git push',
      'bun run lint',
      'bun run check',
      'bun scripts/check-suppressions.ts',
      'bun test tests/agent-guards.test.ts',
      'cd relay && cargo clippy --locked',
    ]) {
      expect(guard('Bash', { command }, root)).toBeUndefined();
    }
    expect(guard('Edit', { path: 'src/app.ts' }, root)).toBeUndefined();
    expect(guard('Edit', { path: 'e2e/tests/app/projects.e2e.ts' }, root)).toBeUndefined();
    expect(guard('Edit', { path: 'e2e/app-tests.md' }, root)).toBeUndefined();
    expect(guard('Edit', { path: 'e2e/relay-tests.md' }, root)).toBeUndefined();
    expect(
      guard('Write', { path: 'README.md', content: 'Read biome.jsonc' }, root)
    ).toBeUndefined();
    expect(
      guard('apply_patch', { command: '*** Update File: README.md\n+See lefthook.toml' }, root)
    ).toBeUndefined();
  });
});

it('registers an OMP tool_call handler that blocks edits and permits reads', async () => {
  let registered = false;
  await register({
    on(name, handler) {
      registered = true;
      expect(name).toBe('tool_call');
      const input = { path: 'biome.jsonc' };
      expect(handler({ toolName: 'write', input }, { cwd: root })?.block).toBe(true);
      expect(handler({ toolName: 'read', input }, { cwd: root })).toBeUndefined();
    },
  });
  expect(registered).toBe(true);
});

for (const runtime of ['codex', 'claude', 'cursor']) {
  it(`returns explicit ${runtime} decisions for invalid input, edits and reads`, () => {
    const path = runtime === 'claude' ? '.claude/settings.json' : `.${runtime}/hooks.json`;
    const { hooks } = config(path);
    const hook = runtime === 'cursor' ? hooks.preToolUse[0] : hooks.PreToolUse[0].hooks[0];
    function request(input: string) {
      const result = spawnSync('sh', ['-c', hook.command], {
        cwd: root,
        env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root },
        input,
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout);
    }
    const toolInput = { file_path: 'relay/clippy.toml' };
    for (const input of [
      'bad json',
      '{}',
      JSON.stringify({ tool_name: 'Write', tool_input: toolInput }),
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: JSON.stringify({ command: 'rm lefthook.toml' }),
      }),
    ]) {
      const response = request(input);
      if (runtime === 'cursor') expect(response.permission).toBe('deny');
      else expect(response.hookSpecificOutput.permissionDecision).toBe('deny');
    }
    const read = request(JSON.stringify({ tool_name: 'Read', tool_input: toolInput }));
    expect(read).toEqual(runtime === 'cursor' ? { permission: 'allow' } : {});
  });
}

it('CI allows dependency and version bumps but catches rule changes and renames', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'guard-history-'));
  const env = { PATH: process.env.PATH, HOME: cwd };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 5000 }).trim();
  function snapshot() {
    git('add', '.');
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
  function compare(base: string) {
    return spawnSync(process.execPath, [join(root, 'scripts/agent-guards/lint-policy.ts'), base], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 5000,
    });
  }
  const manifest = (version: string, limit: string) =>
    `[package]\nversion = "${version}"\n[lints.clippy]\nall = "${limit}"\n`;
  try {
    git('init', '-q');
    const pkg = {
      dependencies: { example: '1' },
      scripts: { lint: 'knip', 'test:e2e': 'bash e2e/run.sh run' },
      knip: { entry: ['src.ts'] },
    };
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(cwd, 'Cargo.toml'), manifest('1.0.0', 'deny'));
    writeFileSync(join(cwd, 'clippy.toml'), 'cognitive-complexity-threshold = 15\n');
    const base = snapshot();
    pkg.dependencies.example = '2';
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(cwd, 'Cargo.toml'), manifest('1.1.0', 'deny'));
    snapshot();
    expect(compare(base).status).toBe(0);
    pkg.knip.entry = [];
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(cwd, 'Cargo.toml'), manifest('1.1.0', 'warn'));
    renameSync(join(cwd, 'clippy.toml'), join(cwd, 'other.toml'));
    const modified = snapshot();
    const result = compare(base);
    expect(result.status).toBe(1);
    for (const file of ['package.json', 'Cargo.toml', 'clippy.toml'])
      expect(result.stderr).toContain(file);
    pkg.scripts['test:e2e'] = 'true';
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
    snapshot();
    expect(compare(modified).status).toBe(1);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
