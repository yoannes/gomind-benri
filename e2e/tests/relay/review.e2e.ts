import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'e2e';
import { z } from 'zod';
import { createGitRepoFixture } from '../../stack/git-fixture.ts';
import {
  type RelayClient,
  resolveNativeRelayBinary,
  spawnRelayClient,
} from '../../stack/relay-client.ts';

const root = process.env.BENRI_REPO_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url));
const ownerUserId = 'review-owner';
const rule = 'Keep the collection guest isolated. Format helpers consistently.\n';
const guest = 'const guest = collectionGuest();';
const before = 'const result = oldValue();';
const repaired = 'const result=repairedValue();';
const formatted = 'const result = repairedValue();';
const shared = 'const guest = sharedInvitee();';
const note = 'Give the guest a dedicated grant';
const source = (helper: string) => [guest, 'checkGuest(guest);', '', helper, ''].join('\n');

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 }).trimEnd();
}

type Scenario = 'no-matches' | 'format' | 'rewrite' | 'expand' | 'recovery' | 'recovery-rewrite';

function setup(relay: RelayClient, scenario: Scenario = 'no-matches') {
  const { repoPath, worktreePath } = createGitRepoFixture(relay.homeDir);
  for (const skill of ['repair', 'verify']) {
    const dir = path.join(repoPath, '.agents', 'skills', skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), `# ${skill}`);
  }
  git(worktreePath, 'config', 'user.email', 'review@example.test');
  git(worktreePath, 'config', 'user.name', 'Benri Review');
  mkdirSync(path.join(worktreePath, 'code-rules'));
  writeFileSync(path.join(worktreePath, 'code-rules/testing.md'), rule);
  const initial =
    scenario === 'no-matches' ? source(before) : source(before).replace(guest, shared);
  writeFileSync(path.join(worktreePath, 'guest.ts'), initial);
  writeFileSync(path.join(worktreePath, 'other.ts'), 'export const unrelated = 1;\n');
  writeFileSync(path.join(worktreePath, '.gitignore'), '.evidence/\n');
  git(worktreePath, 'add', '.');
  git(worktreePath, 'commit', '-m', 'Add guest checks');
  mkdirSync(path.join(worktreePath, '.evidence'));
  const bin = path.join(relay.homeDir, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'claude'), provider, { mode: 0o700 });
  const evidence = (name: string) =>
    readFileSync(path.join(worktreePath, '.evidence', name), 'utf8');
  function start(mode: Scenario = scenario) {
    writeFileSync(path.join(worktreePath, '.evidence', 'scenario'), mode);
    return review(relay, repoPath, worktreePath, mode);
  }
  return { worktreePath, evidence, start };
}

// Drive the real worker, evaluator and CLI jobs through their external provider boundary.
const provider = String.raw`#!/usr/bin/python3
import json, os, subprocess, sys
from pathlib import Path

prompt = sys.stdin.read()
def reply(value):
    text = value if isinstance(value, str) else json.dumps(value)
    print(json.dumps({"type":"result", "result":text}))
    sys.exit(0)

if "independent Autopilot step evaluator" in prompt:
    failed = "BENRI_REVIEW_BRANCH_FAILURE " in prompt
    reply({"success":not failed, "needsInput":False, "branchFailure":failed,
           "reason":"Helper returned the wrong value" if failed else "Checked helper"})

def run(*args):
    return subprocess.check_output(args, text=True, timeout=10).strip()

evidence = Path(".evidence")
file = Path("guest.ts")
scenario = (evidence / "scenario").read_text()
if "Recovery Supervisor for Code review" in prompt:
    (evidence / "recovery").write_text(prompt)
    code = file.read_text().replace("${repaired}", "${formatted}")
    if scenario == "recovery-rewrite":
        code = code.replace("${guest}", "${shared}")
    file.write_text(code)
    reply({"action":"resolved", "summary":"Recovered helper",
           "files":[{"path":"guest.ts", "status":"fixed", "reason":"Recovered formatting"}]})

attempt = os.environ["BENRI_AUTOPILOT_ATTEMPT"]
head = run("git", "rev-parse", "HEAD")
if "skills/repair/SKILL.md" in prompt:
    (evidence / ("repair-" + attempt)).write_text(prompt)
    if attempt == "2":
        file.write_text(file.read_text().replace("${before}", "${repaired}"))
        run("git", "commit", "-m", "Repair helper", "--", "guest.ts")
    reply("Repair complete")

if "focused code review editor" in prompt:
    (evidence / ("editor-" + attempt)).write_text(prompt)
    if attempt == "1":
        file.write_text(file.read_text().replace("${shared}", "${guest}"))
        reply({"status":"fixed", "summary":"${note}"})
    if scenario.startswith("recovery"):
        reply({"status":"blocked", "reason":"Needs supervisor review"})
    if scenario == "expand":
        reply({"status":"needs_files", "paths":["other.ts"]})
    code = file.read_text().replace("${repaired}", "${formatted}")
    if scenario == "rewrite":
        code = code.replace("${guest}", "${shared}")
    file.write_text(code)
    reply({"status":"fixed", "summary":"Format the repaired helper"})

if "skills/verify/SKILL.md" in prompt:
    (evidence / ("verify-" + attempt)).write_text(prompt)
    if attempt == "1":
        cli = os.environ["BENRI_CLI_COMMAND"]
        run(cli, "job", "run", "--request-id", "guest-" + head, "--title", "Guest grant " + head[:8],
            "--", "grep", "-Fq", "collectionGuest()", "guest.ts")
        failed = subprocess.run([cli, "job", "run", "--request-id", "helper-" + head,
            "--title", "Broken helper", "--", "grep", "-Fq", "repairedValue()", "guest.ts"],
            capture_output=True, timeout=10)
        if failed.returncode != 1:
            sys.exit(3)
        reply("Raw test detail\nBENRI_REVIEW_BRANCH_FAILURE " + head)
    run("grep", "-Fq", "repairedValue()", "guest.ts")
    run("grep", "-Fq", "collectionGuest()", "guest.ts")
    reply("Checks passed")
sys.exit(2)
`;

const runSchema = z.object({
  status: z.string(),
  error: z.string().nullable(),
  steps: z.array(
    z.object({
      state: z.string(),
      verdictReason: z.string().nullable(),
      reviewRound: z.unknown().optional(),
      review: z.unknown().optional(),
      attempts: z.array(z.object({ outcome: z.string(), reason: z.string().nullable() })),
    })
  ),
});

async function review(
  relay: RelayClient,
  repoRoot: string,
  worktreePath: string,
  scenario: Scenario
) {
  const saved = await relay.rpc({
    type: 'autopilot_env_set',
    repoRoot,
    entries: [{ name: 'TYPESAFE_API_KEY', value: 'synthetic-only', secret: true }],
  });
  expect(saved.ok).toBe(true);
  const patterns = scenario === 'no-matches' ? [] : ['guest.ts'];
  const skill = (skill: string) => ({ skill, harness: 'claude', evaluatorHarness: 'claude' });
  const started = await relay.rpc({
    type: 'autopilot_start',
    flowName: 'Review',
    flowId: 'review',
    ownerUserId,
    repoRoot,
    worktreePath,
    recovery: scenario.startsWith('recovery') ? { harness: 'claude', maxAttempts: 1 } : undefined,
    review: {
      directory: 'code-rules',
      branch: 'feat/e2e-demo',
      rules: [
        { path: 'testing.md', digest: createHash('sha256').update(rule).digest('hex'), patterns },
      ],
    },
    steps: [
      skill('repair'),
      {
        stepType: 'code_review',
        harness: 'claude',
        autoFix: true,
        baseBranch: 'main',
        maxRounds: 2,
      },
      skill('verify'),
    ],
  });
  if (!started.ok) throw new Error(String(started.error));
  const { runId } = z.object({ runId: z.string().startsWith('benri-auto-') }).parse(started.result);
  relay.send({ type: 'subscribe_autopilot', runId, subId: runId, ownerUserId });
  try {
    const state = await relay.waitFor(
      (ev) =>
        ev.subId === runId &&
        (ev.type === 'autopilot_error' ||
          z.object({ status: z.string() }).safeParse(ev.run).data?.status !== 'running'),
      45_000
    );
    expect(state.type).toBe('autopilot_state');
    return runSchema.parse(state.run);
  } catch (error) {
    await relay.rpc({ type: 'autopilot_stop', runId, ownerUserId });
    throw error;
  } finally {
    relay.send({ type: 'unsubscribe', subId: runId });
  }
}

function checkHistory(prompt: string, failed: string) {
  const data = prompt
    .split('\n')
    .find((line) => line.startsWith('{') && line.includes('"previousHead"'));
  if (!data) throw new Error('Missing review history');
  const history: unknown = JSON.parse(data);
  expect(history).toMatchObject({
    previousHead: failed,
    round: { number: 2, limit: 2 },
    verification: [
      {
        attempt: 1,
        outcome: 'failed',
        verdict: 'Helper returned the wrong value',
        passedJobs: [`Guest grant ${failed.slice(0, 8)}`],
      },
    ],
  });
  expect(prompt).not.toContain('Broken helper');
  expect(prompt).not.toContain('Raw test detail');
  return history;
}

test('repeat review uses the failed head and remembers successful verification jobs', {
  tags: ['relay', 'review'],
  platforms: ['api'],
  timeout: 90_000,
}, async () => {
  const relay = spawnRelayClient(root);
  try {
    const { worktreePath, evidence, start } = setup(relay);
    const failed = git(worktreePath, 'rev-parse', 'HEAD');
    const run = await start();
    expect(run.error).toBeNull();
    expect(run.status).toBe('succeeded');
    const head = git(worktreePath, 'rev-parse', 'HEAD');
    expect(git(worktreePath, 'rev-parse', 'HEAD^')).toBe(failed);
    expect(git(worktreePath, 'show', 'HEAD:guest.ts')).toBe(source(repaired).trimEnd());
    const [, step, verify] = run.steps;
    expect(step.reviewRound).toEqual({ number: 2, limit: 2 });
    expect(step.review).toEqual({ base: failed, head, files: [] });
    expect(step.attempts[0].reason).toContain('of 3 eligible files');
    expect(step.verdictReason).toContain('of 1 eligible file.');
    expect(verify.attempts[0].outcome).toBe('failed');
    expect(evidence('verify-1')).toContain(failed);
    expect(evidence('verify-2')).toContain(head);
    expect(evidence('repair-1')).not.toContain('Review history');
    expect(checkHistory(evidence('repair-2'), failed)).toMatchObject({ findings: [] });
  } finally {
    await relay.close();
  }
});

// The production HTTPS destination and curl path are fixed. Link a separate native
// relay with only that transport replaced, with no runtime override in the app.
function buildOfflineRelay(dir: string) {
  const cwd = path.join(root, 'relay');
  const output = execFileSync(
    'cargo',
    ['build', '--quiet', '--locked', '--offline', '--message-format=json'],
    {
      cwd,
      encoding: 'utf8',
      timeout: 90_000,
    }
  );
  const args = ['--edition=2021', '--crate-name', 'benri_relay'];
  const artifact = z.object({
    reason: z.literal('compiler-artifact'),
    target: z.object({ name: z.string(), kind: z.array(z.string()) }),
    filenames: z.array(z.string()),
  });
  const dependencies = new Set(['libc', 'serde', 'serde_json', 'sha2']);
  const searchDirs = new Set<string>();
  for (const line of output.trim().split('\n')) {
    const item = artifact.safeParse(JSON.parse(line)).data;
    if (!item || item.target.kind.includes('bin') || item.target.kind.includes('custom-build')) {
      continue;
    }
    for (const file of item.filenames) {
      if (/\.(?:rlib|so|dylib|dll)$/.test(file)) {
        searchDirs.add(path.dirname(file));
      }
    }
    const lib = item.filenames.find((file) => file.endsWith('.rlib'));
    if (lib && dependencies.delete(item.target.name)) {
      args.push('--extern', `${item.target.name}=${lib}`);
    }
  }
  for (const searchDir of searchDirs) {
    args.push('-L', `dependency=${searchDir}`);
  }
  expect(dependencies.size).toBe(0);
  const version = readFileSync(path.join(cwd, 'Cargo.toml'), 'utf8').match(
    /^version\s*=\s*"([^"]+)"/m
  )?.[1];
  const src = path.join(dir, 'src');
  const transport = 'autopilot/review/jev/transport.rs';
  cpSync(path.join(cwd, 'src'), src, {
    recursive: true,
    filter: (file) => file !== path.join(cwd, 'src', transport),
  });
  copyFileSync(path.join(cwd, 'tests/fixtures/jev_transport.rs'), path.join(src, transport));
  const binary = path.join(dir, path.relative(root, resolveNativeRelayBinary(root)));
  mkdirSync(path.dirname(binary), { recursive: true });
  execFileSync('rustc', [...args, path.join(src, 'main.rs'), '-o', binary], {
    cwd,
    env: { ...process.env, CARGO_PKG_VERSION: version },
    timeout: 60_000,
  });
}

function scores(relay: RelayClient) {
  const log = readFileSync(path.join(relay.homeDir, 'scores.jsonl'), 'utf8');
  const request = z.object({ state: z.object({ path: z.literal('guest.ts'), code: z.string() }) });
  expect(log).not.toContain(note);
  expect(log).not.toContain('Guest grant');
  expect(log).not.toContain('Helper returned the wrong value');
  return log
    .trim()
    .split('\n')
    .map((line) => request.parse(JSON.parse(line)).state.code);
}

describe('Autopilot review edits', {
  tags: ['relay', 'review'],
  platforms: ['api'],
  timeout: 90_000,
}, () => {
  let dir: string;
  beforeAll(async () => {
    test.setTimeout(180_000);
    dir = mkdtempSync(path.join(tmpdir(), 'benri-offline-review-'));
    buildOfflineRelay(dir);
  });
  afterAll(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('scores and rescores only the helper diff and preserves earlier findings', async () => {
    const relay = spawnRelayClient(dir);
    try {
      const { worktreePath, evidence, start } = setup(relay, 'format');
      const run = await start();
      expect(run.error).toBeNull();
      expect(run.status).toBe('succeeded');
      const failed = git(worktreePath, 'rev-parse', 'HEAD^^');
      const repair = git(worktreePath, 'rev-parse', 'HEAD^');
      const head = git(worktreePath, 'rev-parse', 'HEAD');
      expect(git(worktreePath, 'show', 'HEAD:guest.ts')).toBe(source(formatted).trimEnd());
      expect(git(worktreePath, 'status', '--porcelain')).toBe('');
      const step = run.steps[1];
      expect(step.review).toMatchObject({
        base: failed,
        head: repair,
        files: [
          { path: 'guest.ts', status: 'fixed', commit: head, note: 'Format the repaired helper' },
        ],
      });
      expect(scores(relay)).toEqual([
        source(before).replace(guest, shared),
        source(before),
        `@@ -4 +4 @@\n-${before}\n+${repaired}\n`,
        `@@ -4 +4 @@\n-${before}\n+${formatted}\n`,
      ]);
      expect(evidence('editor-1')).not.toContain('Review history');
      for (const prompt of [evidence('repair-2'), evidence('editor-2')]) {
        expect(checkHistory(prompt, failed)).toMatchObject({
          findings: [
            {
              reviewAttempt: 1,
              file: 'guest.ts',
              status: 'fixed',
              fixCommit: failed,
              note,
              rules: ['code-rules/testing.md'],
            },
          ],
        });
      }
      expect(evidence('editor-2')).toContain(`${failed} ${repair}`);
      expect(evidence('editor-2')).toContain('"repair":"Checked helper"');
      expect(evidence('verify-2')).toContain(head);

      // Start another run in the same checkout, leaving all prior reports and jobs in place.
      writeFileSync(path.join(worktreePath, 'guest.ts'), source(before));
      git(worktreePath, 'commit', '-m', 'Exercise another repair', '--', 'guest.ts');
      const nextBase = git(worktreePath, 'rev-parse', 'HEAD');
      const next = await start('no-matches');
      expect(next.status).toBe('succeeded');
      expect(evidence('repair-1')).not.toContain('Review history');
      const history = evidence('repair-2');
      expect(checkHistory(history, nextBase)).toMatchObject({ findings: [] });
      expect(history).not.toContain(note);
      expect(history).not.toContain(failed);
      expect(history).not.toContain(`Guest grant ${failed.slice(0, 8)}`);
    } finally {
      await relay.close();
    }
  });

  test('recovery inherits the review history and Benri rescores its unstaged fix', async () => {
    const relay = spawnRelayClient(dir);
    try {
      const { worktreePath, evidence, start } = setup(relay, 'recovery');
      const run = await start();
      expect(run.error).toBeNull();
      expect(run.status).toBe('succeeded');
      const head = git(worktreePath, 'rev-parse', 'HEAD');
      checkHistory(evidence('recovery'), git(worktreePath, 'rev-parse', 'HEAD^^'));
      expect(evidence('recovery')).toContain(note);
      expect(evidence('recovery')).toContain('Do not stage or commit');
      expect(run.steps[1].review).toMatchObject({
        files: [{ path: 'guest.ts', status: 'fixed', commit: head, note: 'Recovered formatting' }],
      });
      expect(git(worktreePath, 'show', 'HEAD:guest.ts')).toBe(source(formatted).trimEnd());
      expect(git(worktreePath, 'status', '--porcelain')).toBe('');
      expect(scores(relay).at(-1)).toBe(`@@ -4 +4 @@\n-${before}\n+${formatted}\n`);
      expect(evidence('verify-2')).toContain(head);
    } finally {
      await relay.close();
    }
  });

  const denied = {
    rewrite: 'blocks an unrelated guest change in the same file before staging',
    'recovery-rewrite': 'prevents recovery from changing the guest outside the helper diff',
    expand: 'rejects requests to edit files outside the repair',
  };
  for (const scenario of ['rewrite', 'recovery-rewrite', 'expand'] as const) {
    const rewrite = scenario !== 'expand';
    test(denied[scenario], async () => {
      const relay = spawnRelayClient(dir);
      try {
        const { worktreePath, start } = setup(relay, scenario);
        const run = await start();
        const reason = rewrite
          ? 'outside the repair diff'
          : 'Requested files outside this repair diff';
        expect(run.error).toContain(reason);
        expect(run.status).toBe('failed');
        expect(run.steps.map((step) => step.state)).toEqual(['passed', 'failed', 'skipped']);
        expect(run.steps[1].review).toMatchObject({
          base: git(worktreePath, 'rev-parse', 'HEAD^'),
          head: git(worktreePath, 'rev-parse', 'HEAD'),
          files: [{ path: 'guest.ts', status: rewrite ? 'blocked' : 'failed', commit: null }],
        });
        expect(git(worktreePath, 'log', '-1', '--format=%s')).toBe('Repair helper');
        expect(git(worktreePath, 'show', 'HEAD:guest.ts')).toBe(source(repaired).trimEnd());
        expect(git(worktreePath, 'status', '--porcelain')).toBe(rewrite ? ' M guest.ts' : '');
        if (rewrite) expect(git(worktreePath, 'diff')).toContain(`+${shared}`);
        expect(scores(relay)).toHaveLength(3);
        expect(existsSync(path.join(worktreePath, '.evidence', 'verify-2'))).toBe(false);
      } finally {
        await relay.close();
      }
    });
  }
});
