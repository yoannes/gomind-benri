import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AutopilotService } from '../electron/services/autopilot';
import { resolveAutopilotAccounts } from '../electron/services/autopilot-accounts';
import {
  relayAgent,
  relayAutopilotRun,
  relayProviderModels,
  relayStreamEvent,
} from '../electron/services/relay-events';
import * as ssh from '../electron/services/ssh';
import { ProjectStore } from '../electron/services/store';
import {
  envDraftsToWriteEntries,
  makeEnvDraft,
  snapshotToEnvDrafts,
} from '../src/renderer/components/autopilot-env-draft';
import {
  findStepAgent,
  followupReplyPreview,
  hasActiveFollowup,
  resolveAgentAutoRecheck,
  resolveStepFollowup,
  resolveStepFollowupState,
  workingReviewSessions,
} from '../src/renderer/components/step-followup';
import {
  COMMIT_AND_PUSH_PROMPT,
  COMMIT_AND_PUSH_TITLE,
  findReviewCommitAgent,
  isDirtyReviewFailure,
  isStaleReviewHeadFailure,
  resolveDirtyReviewState,
} from '../src/renderer/components/use-dirty-review';
import {
  type AutopilotConfig,
  autopilotProviders,
  effectiveEvaluatorHarness,
  expandAutopilotArguments,
  hasTaskPlaceholders,
  isReservedAutopilotEnvName,
  isReviewLoopBrokenBySkip,
  parseAutopilotYaml,
  selectActiveAutopilotSteps,
  slugifyFlowId,
  updateAutopilotInYaml,
  validAutopilotEnvName,
  validateAutopilotEnvEntries,
} from '../src/shared/autopilot';
import { providerEfforts } from '../src/shared/autopilot-model';
import type { AgentInfo, ProjectConfig, RelayAccountsListResult } from '../src/shared/types';
import { parseWorkflowYaml } from '../src/shared/workflow';

afterEach(() => mock.restore());

function mockTestHost() {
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
}

const sampleConfig = (skill: string): AutopilotConfig => ({
  evaluator: { harness: 'claude' },
  flows: [
    {
      id: 'ship',
      name: 'Ship',
      steps: [{ type: 'skill', harness: 'claude', skill, expectedOutput: 'Checks pass.' }],
    },
  ],
});

function createTestService(store: ProjectStore) {
  return new AutopilotService({
    getProject: (id) => store.get(id),
    updateProject: (id, input) => store.update(id, input),
    onProjectUpdated: () => {},
    monitor: {
      getAllSnapshots: () => ({}),
      pollProject: async () => {
        throw new Error('unused');
      },
      applyWorkspaceAutopilot: () => {},
    },
    relay: {
      isConnected: () => false,
      listAccounts: async () => {
        throw new Error('unused');
      },
      getAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
      saveAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
      listAutopilotRuns: async () => ({ ok: true, runs: [], error: null }),
      startAutopilot: async () => ({ ok: false, error: 'unused' }),
      stopAutopilot: async () => ({ ok: false, error: 'unused' }),
      resumeAutopilot: async () => ({ ok: false, error: 'unused' }),
      archiveAutopilotRun: async () => ({ ok: false, error: 'unused' }),
    },
    tasks: {
      getSnapshot: (project) => ({
        projectId: project.id,
        collection: null,
        configured: false,
        config: null,
        tasks: [],
        fetchedAt: null,
        syncing: false,
        error: null,
      }),
    },
  });
}

describe('Autopilot account isolation', () => {
  const project: ProjectConfig = {
    id: 'demo',
    name: 'Demo',
    serverAddress: 'localhost',
    connectionType: 'ssh',
    pollIntervalSec: 10,
    createdAt: '',
    updatedAt: '',
    claudeAccountId: 'private-claude',
    codexAccountId: 'private-codex',
  };
  const cli = { installed: true, binary: null, version: null };
  const relay = {
    async listAccounts(): Promise<RelayAccountsListResult> {
      return {
        ok: true,
        ownerUserId: 'owner',
        providers: { claude: cli, codex: cli, antigravity: cli },
        accounts: [
          {
            provider: 'codex',
            id: 'private-codex',
            ownerUserId: 'owner',
            loggedIn: true,
            configDir: '/fixture/codex',
            label: 'Fixture',
            authMode: 'device',
            createdAt: null,
            email: null,
            plan: null,
            authMethod: null,
            statusText: '',
          },
        ],
        error: null,
      };
    },
  };

  it('uses the server profile only for the requested provider and validates the evaluator', async () => {
    const flow = sampleConfig('review').flows[0];
    const providers = autopilotProviders(flow, 'codex');
    expect(await resolveAutopilotAccounts(project, providers, relay, ['claude'])).toEqual({
      codex: 'private-codex',
    });
    // An unavailable named account must never silently fall back to the server profile.
    await expect(resolveAutopilotAccounts(project, providers, relay)).rejects.toThrow(
      'unavailable'
    );
    const otherOwner = {
      listAccounts: async () => ({ ...(await relay.listAccounts()), ownerUserId: 'someone-else' }),
    };
    await expect(
      resolveAutopilotAccounts(project, providers, otherOwner, ['claude'])
    ).rejects.toThrow('unavailable');
  });

  it('rejects shared, malformed and out-of-flow server account requests', async () => {
    const sharedRelay = { gitName: 'Demo', gitEmail: 'demo@example.org', editor: '', timezone: '' };
    await expect(
      resolveAutopilotAccounts({ ...project, sharedRelay }, ['claude'], relay, ['claude'])
    ).rejects.toThrow('shared mode');
    for (const invalid of ['claude', null, ['claude', 'claude'], ['antigravity'], [42]]) {
      await expect(
        resolveAutopilotAccounts(project, ['claude', 'codex'], relay, invalid)
      ).rejects.toThrow('Invalid Autopilot account selection');
    }
  });
});

describe('Provider model replies', () => {
  it('isolates default, alias and resolved model efforts without merging other choices', () => {
    const models = relayProviderModels('claude', [
      { model: 'default', isDefault: true, efforts: ['medium', 'medium', 'none'] },
      { model: 'alias', resolvedModel: 'model-a', efforts: ['high', 'max'] },
      { model: 'fixed', efforts: [] },
    ]);
    expect(providerEfforts(models)).toEqual(['medium']);
    expect(providerEfforts(models, 'alias')).toEqual(['high', 'max']);
    expect(providerEfforts(models, 'model-a')).toEqual(['high', 'max']);
    expect(providerEfforts(models, 'fixed')).toEqual([]);
    expect(providerEfforts(models, 'missing')).toBeNull();
  });

  it('does not invent levels when a catalog is unavailable or malformed', () => {
    const models = relayProviderModels('antigravity', [
      { model: 'default', isDefault: true, efforts: ['low', 'xhigh', 'ultra', '--bad'] },
      { model: '--bad', efforts: ['high'] },
      { model: 'large', efforts: new Array(17).fill('high') },
    ]);
    expect(providerEfforts(models)).toEqual(['low', 'xhigh']);
    expect(models).toHaveLength(1);
    expect(providerEfforts(null)).toBeNull();
    expect(providerEfforts(undefined)).toBeUndefined();
    expect(
      providerEfforts(relayProviderModels('codex', [{ model: 'other', efforts: ['high'] }]))
    ).toBeNull();
  });
});

describe('Autopilot benri.yaml parsing and AST updates', () => {
  it('preserves agent overrides separately from evaluator settings and omits CLI defaults', () => {
    const config: AutopilotConfig = {
      evaluator: { harness: 'codex', reasoningEffort: 'medium' },
      flows: [
        {
          id: 'ship',
          name: 'Ship',
          evaluator: { harness: 'claude', model: 'sonnet', reasoningEffort: 'low' },
          steps: [
            {
              type: 'skill',
              skill: 'one',
              harness: 'codex',
              model: 'Org/Model-v2',
              reasoningEffort: 'xhigh',
            },
            { type: 'code_review', harness: 'claude', model: 'opus[1m]' },
            { type: 'skill', skill: 'two', harness: 'antigravity', reasoningEffort: 'none' },
            { type: 'skill', skill: 'three', harness: 'codex' },
          ],
        },
      ],
    };
    const saved = updateAutopilotInYaml('version: 1\n', config);
    expect(parseAutopilotYaml(saved)).toEqual({ ok: true, config });
    expect(saved.match(/model:/g)).toHaveLength(3);
    expect(saved.match(/reasoningEffort:/g)).toHaveLength(4);
  });

  it('rejects invalid CLI options and settings for steps without an agent', () => {
    const config = sampleConfig('build');
    const flow = config.flows[0];
    for (const bad of [
      { model: '--other-option' },
      { model: '' },
      { model: 'a'.repeat(129) },
      { model: 'test\n--flag' },
      { model: 3 },
      { reasoningEffort: 'unknown' },
      { harness: 'claude', reasoningEffort: 'minimal' },
      { type: 'depend_on', model: 'model' },
      { type: 'code_review', harness: 'codex', autoFix: false, reasoningEffort: 'low' },
    ]) {
      const step = bad.type ? bad : { harness: 'codex', skill: 'build', ...bad };
      const raw = { autopilot: { flows: [{ ...flow, steps: [step] }] } };
      expect(parseAutopilotYaml(JSON.stringify(raw)).ok).toBe(false);
    }
    const badEvaluator = { ...config, evaluator: { harness: 'codex', model: '--config' } };
    expect(parseAutopilotYaml(JSON.stringify({ autopilot: badEvaluator })).ok).toBe(false);
  });

  it('round-trips the round limit separately from the per-file edit limit', () => {
    const config = sampleConfig('coverage');
    const steps = config.flows[0].steps;
    steps.push(
      { type: 'code_review', harness: 'claude', maxRounds: 3, maxIterations: 1 },
      { type: 'skill', harness: 'codex', skill: 'verify' }
    );
    const saved = updateAutopilotInYaml('version: 1\n', config);
    expect(parseAutopilotYaml(saved)).toEqual({ ok: true, config });
    const [repair, review, verify] = steps;
    const valid = (...items: unknown[]) =>
      parseAutopilotYaml(
        JSON.stringify({ autopilot: { flows: [{ ...config.flows[0], steps: items }] } })
      ).ok;
    expect(valid({ ...review, maxRounds: 1 })).toBe(true);
    expect(valid(repair, { ...review, maxRounds: 2 }, verify)).toBe(true);
    for (const maxRounds of [0, 4, 1.5, '3', null, true]) {
      expect(valid(repair, { ...review, maxRounds }, verify)).toBe(false);
    }
    expect(valid(repair, { ...review, autoFix: false }, verify)).toBe(false);
    expect(valid({ ...repair, maxRounds: 2 }, review, verify)).toBe(false);
    expect(valid(review, verify)).toBe(false);
    expect(valid(repair, review)).toBe(false);
    expect(valid(repair, review, { type: 'depend_on' })).toBe(false);
    expect(valid(repair, review, verify, review, verify)).toBe(false);
    expect(valid(repair, review, verify, repair, review, verify)).toBe(true);
  });

  it('reads round progress only from native reviews with bounded counts', () => {
    const read = (number: unknown, limit: unknown, stepType = 'code_review') =>
      relayAutopilotRun({ steps: [{ stepType, reviewRound: { number, limit } }] }).steps[0]
        .reviewRound;
    expect(read(2, 3)).toEqual({ number: 2, limit: 3 });
    expect(read(2, 3, 'skill')).toBeUndefined();
    expect(read(0, 2)).toBeUndefined();
    expect(read(3, 2)).toBeUndefined();
    expect(read(1, 4)).toBeUndefined();
    expect(read('1', 2)).toBeUndefined();
  });

  it('parses manual review retries only at the round limit and on failed verification', () => {
    const read = (number: number, manualAttempt: unknown, available: unknown, state = 'failed') =>
      relayAutopilotRun({
        steps: [
          { stepType: 'skill', index: 0 },
          { stepType: 'code_review', index: 1, reviewRound: { number, limit: 3, manualAttempt } },
          { stepType: 'skill', index: 2, state, repairReviewAvailable: available },
        ],
      }).steps;
    const [, review, verification] = read(3, 1, true);
    expect(review.reviewRound).toEqual({ number: 3, limit: 3, manualAttempt: 1 });
    expect(verification.repairReviewAvailable).toBe(true);
    expect(read(2, 1, false)[1].reviewRound?.manualAttempt).toBeUndefined();
    for (const invalid of [undefined, 0, -1, 1.5, '1', true]) {
      expect(read(3, invalid, false)[1].reviewRound?.manualAttempt).toBeUndefined();
    }
    expect(read(3, 1, 'true')[2].repairReviewAvailable).toBe(false);
    expect(read(3, 1, true, 'cancelled')[2].repairReviewAvailable).toBe(false);
  });

  it('parses legacy and status-enriched code review reports with strict bounds', () => {
    const hash = 'a'.repeat(40);
    const sid = 'benri-agent-0123456789abcdef';
    const baseFile = {
      path: 'src/sync.ts',
      rules: ['code-review/error-handling.md'],
      sessions: [sid],
      commit: null,
      finalEdit: false,
    };
    const read = (file: Record<string, unknown>) =>
      relayAutopilotRun({
        steps: [{ stepType: 'code_review', review: { base: hash, head: hash, files: [file] } }],
      }).steps[0].review;

    expect(read(baseFile)).toEqual({
      base: hash,
      head: hash,
      files: [baseFile],
    });
    expect(
      read({ ...baseFile, status: 'blocked', error: '  API requires nullable field  ' })
    ).toEqual({
      base: hash,
      head: hash,
      files: [{ ...baseFile, status: 'blocked', error: 'API requires nullable field' }],
    });
    expect(
      read({ ...baseFile, status: 'no_violation', note: '  Already scoped by org_id  ' })
    ).toEqual({
      base: hash,
      head: hash,
      files: [{ ...baseFile, status: 'no_violation', note: 'Already scoped by org_id' }],
    });
    expect(read({ ...baseFile, status: 'unknown' })).toBeUndefined();
    expect(read({ ...baseFile, error: 'x'.repeat(1025) })).toBeUndefined();
    expect(read({ ...baseFile, note: 'x'.repeat(1025) })).toBeUndefined();
    expect(read({ ...baseFile, error: 42 })).toBeUndefined();
  });

  it('round-trips native code review and only requests accounts that can run', () => {
    const flow = {
      id: 'review',
      name: 'Review',
      steps: [
        { type: 'code_review' as const, harness: 'codex' as const },
        {
          type: 'code_review' as const,
          harness: 'claude' as const,
          autoFix: false,
          maxIterations: 2,
          baseBranch: 'Release/v1',
        },
      ],
    };
    const config: AutopilotConfig = { evaluator: { harness: 'antigravity' }, flows: [flow] };
    const saved = updateAutopilotInYaml('codeRules:\n  directory: docs/Rules\n', config);
    expect(saved).toContain('directory: docs/Rules');
    expect(parseAutopilotYaml(saved)).toEqual({ ok: true, config });
    expect(autopilotProviders(flow, 'antigravity')).toEqual(['codex']);
    expect(autopilotProviders({ ...flow, steps: [flow.steps[1]] }, 'claude')).toEqual([]);
    for (const bad of [
      { autoFix: 'false' },
      { auto_fix: false },
      { arguments: 'something' },
      { maxIterations: 0 },
      { maxIterations: 4 },
      { maxIterations: 1.2 },
      { baseBranch: '-u' },
      { baseBranch: '../escape' },
    ]) {
      const raw = { autopilot: { flows: [{ ...flow, steps: [{ ...flow.steps[0], ...bad }] }] } };
      expect(parseAutopilotYaml(JSON.stringify(raw)).ok).toBe(false);
    }
  });

  it('parses an Autopilot-only benri.yaml without requiring gomind', () => {
    const raw = `version: 1
autopilot:
  evaluator:
    harness: claude
  flows:
    - id: ship-flow
      name: Ship Flow
      steps:
        - harness: claude
          skill: implement-task
          arguments: "{id_lower}"
          expectedOutput: Implementation complete and unit tests pass.
        - type: skill
          harness: codex
          skill: code-review
`;
    const parsed = parseAutopilotYaml(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config?.evaluator.harness).toBe('claude');
    expect(parsed.config?.flows).toHaveLength(1);
    expect(parsed.config?.flows[0].steps).toEqual([
      {
        type: 'skill',
        harness: 'claude',
        skill: 'implement-task',
        arguments: '{id_lower}',
        expectedOutput: 'Implementation complete and unit tests pass.',
      },
      {
        type: 'skill',
        harness: 'codex',
        skill: 'code-review',
      },
    ]);
  });

  it('rejects unsupported harnesses, invalid skill names, duplicate IDs, and empty steps', () => {
    expect(
      parseAutopilotYaml(
        'version: 1\nautopilot:\n  flows:\n    - id: a\n      name: A\n      steps: []'
      ).ok
    ).toBe(false);
    expect(
      parseAutopilotYaml(
        'version: 1\nautopilot:\n  flows:\n    - id: a\n      name: A\n      steps:\n        - harness: unknown\n          skill: review'
      ).ok
    ).toBe(false);
    expect(
      parseAutopilotYaml(
        'version: 1\nautopilot:\n  flows:\n    - id: a\n      name: A\n      steps:\n        - harness: claude\n          skill: ../escape'
      ).ok
    ).toBe(false);
    expect(
      parseAutopilotYaml(
        'version: 1\nautopilot:\n  flows:\n    - id: dup\n      name: One\n      steps:\n        - harness: claude\n          skill: s1\n    - id: DUP\n      name: Two\n      steps:\n        - harness: codex\n          skill: s2'
      ).ok
    ).toBe(false);
    expect(
      parseWorkflowYaml(
        'version: 1\ngomind:\n  collection: tasks\nautopilot:\n  evaluator:\n    harness: invalid\n'
      ).ok
    ).toBe(false);
  });

  it('updates only the autopilot section via YAML AST while preserving comments and other keys', () => {
    const existing = `# Project benri configuration
version: 1

# Keep Gomind mapping intact
gomind:
  collection: tasks
`;
    const config: AutopilotConfig = {
      evaluator: { harness: 'codex' },
      flows: [
        {
          id: 'verify',
          name: 'Verify',
          steps: [
            {
              type: 'skill',
              harness: 'claude',
              skill: 'no-mistakes',
              expectedOutput: 'All checks pass.',
            },
          ],
        },
      ],
    };
    const updated = updateAutopilotInYaml(existing, config);
    expect(updated).toContain('# Project benri configuration');
    expect(updated).toContain('# Keep Gomind mapping intact');
    expect(updated).toContain('collection: tasks');

    const workflowParsed = parseWorkflowYaml(updated);
    expect(workflowParsed.ok).toBe(true);
    if (!workflowParsed.ok) return;
    expect(workflowParsed.config.gomind.collection).toBe('tasks');
    expect(workflowParsed.config.autopilot).toEqual(config);
  });

  it('resolves evaluator harnesses, generates unique slugs, and expands task placeholders', () => {
    const a: AutopilotConfig = {
      evaluator: { harness: 'claude' },
      flows: [
        {
          id: 'flow-1',
          name: 'Flow 1',
          steps: [{ type: 'skill', harness: 'claude', skill: 'review' }],
        },
      ],
    };
    expect(effectiveEvaluatorHarness(a, a.flows[0])).toBe('claude');
    expect(effectiveEvaluatorHarness(a, { ...a.flows[0], evaluator: { harness: 'codex' } })).toBe(
      'codex'
    );
    expect(slugifyFlowId('Implement & Verify', ['implement-verify'])).toBe('implement-verify-2');
    expect(hasTaskPlaceholders('--task {id_lower}')).toBe(true);
    expect(hasTaskPlaceholders('plain args')).toBe(false);
    expect(expandAutopilotArguments('{id} / {id_lower} / {id_upper}', 'Ab-12')).toBe(
      'Ab-12 / ab-12 / AB-12'
    );
    expect(expandAutopilotArguments('{id_lower}', null)).toBe('{id_lower}');
  });

  it('always prefers repository benri.yaml over any Benri fallback copy and guards conflicts', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-autopilot-sync-'));
    try {
      const storeDir = path.join(base, 'store');
      const repoDir = path.join(base, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      mockTestHost();
      const store = new ProjectStore(storeDir);
      const project = store.add({
        name: 'Demo',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        repositoryPath: repoDir,
        pollIntervalSec: 10,
      });
      const service = createTestService(store);

      // 1. Neither exists yet -> user picks repo target
      const initSnap = await service.getConfig(project.id);
      expect(initSnap.source).toBe('none');
      const createdRepo = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('step-one'),
        target: 'repo',
        expectedBenriHash: initSnap.benriHash,
        expectedRepoHash: initSnap.repoHash,
      });
      expect(createdRepo.ok).toBe(true);
      if (!createdRepo.ok) return;
      expect(createdRepo.updated).toEqual(['repo']);
      expect(store.get(project.id)?.workflowYaml).toBeUndefined();
      expect(await fs.readFile(path.join(repoDir, 'benri.yaml'), 'utf8')).toContain('step-one');

      // 2. Repo-only -> updates repo file without creating Benri override
      const repoSnap = await service.getConfig(project.id);
      expect(repoSnap.source).toBe('repo');
      const updatedRepo = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('step-two'),
        expectedBenriHash: repoSnap.benriHash,
        expectedRepoHash: repoSnap.repoHash,
      });
      expect(updatedRepo.ok).toBe(true);
      if (!updatedRepo.ok) return;
      expect(updatedRepo.updated).toEqual(['repo']);
      expect(store.get(project.id)?.workflowYaml).toBeUndefined();

      // 3. Stale Benri fallback copy exists alongside repo benri.yaml -> repo still wins without drift
      const benriYaml = updateAutopilotInYaml(
        '# benri local comment\nversion: 1\ngomind:\n  collection: local-col\n',
        sampleConfig('benri-step')
      );
      store.update(project.id, {
        ...project,
        workflowYaml: benriYaml,
      });
      const storedBenriYaml = store.get(project.id)?.workflowYaml;
      const bothSnap = await service.getConfig(project.id);
      expect(bothSnap.source).toBe('repo');
      expect(bothSnap.ok).toBe(true);
      expect(bothSnap.config).toEqual(sampleConfig('step-two'));

      // Saving updates ONLY the repository file and leaves the unused Benri fallback untouched
      const repoSaved = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('repo-step-three'),
        expectedBenriHash: null,
        expectedRepoHash: bothSnap.repoHash,
      });
      expect(repoSaved.ok).toBe(true);
      if (!repoSaved.ok) return;
      expect(repoSaved.updated).toEqual(['repo']);
      expect(repoSaved.snapshot.source).toBe('repo');
      expect(store.get(project.id)?.workflowYaml).toBe(storedBenriYaml);
      const repoText = await fs.readFile(path.join(repoDir, 'benri.yaml'), 'utf8');
      expect(repoText).toContain('repo-step-three');
      expect(repoText).not.toContain('collection: local-col');

      // 4. Even an invalid Benri fallback copy does not block a valid repository benri.yaml
      store.update(project.id, {
        ...project,
        workflowYaml: 'version: 999\nautopilot: [invalid\n',
      });
      const invalidFallbackSnap = await service.getConfig(project.id);
      expect(invalidFallbackSnap.source).toBe('repo');
      expect(invalidFallbackSnap.ok).toBe(true);
      expect(invalidFallbackSnap.config).toEqual(sampleConfig('repo-step-three'));

      // 5. External modification to repo benri.yaml triggers optimistic conflict
      const conflict = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('stale-write'),
        expectedBenriHash: invalidFallbackSnap.benriHash,
        expectedRepoHash: bothSnap.repoHash,
      });
      expect(conflict.ok).toBe(false);
      if (conflict.ok) return;
      expect(conflict.code).toBe('conflict');

      // 6. Without repo benri.yaml, falls back to Benri copy and conflicts if repo file appears
      await fs.rm(path.join(repoDir, 'benri.yaml'));
      store.update(project.id, { ...project, workflowYaml: benriYaml });
      const fallbackSnap = await service.getConfig(project.id);
      expect(fallbackSnap.source).toBe('benri');
      expect(fallbackSnap.config).toEqual(sampleConfig('benri-step'));

      const savedFallback = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('benri-updated'),
        expectedBenriHash: fallbackSnap.benriHash,
        expectedRepoHash: fallbackSnap.repoHash,
      });
      expect(savedFallback.ok).toBe(true);
      if (!savedFallback.ok) return;
      expect(savedFallback.updated).toEqual(['benri']);
      expect(store.get(project.id)?.workflowYaml).toContain('benri-updated');

      await fs.writeFile(
        path.join(repoDir, 'benri.yaml'),
        updateAutopilotInYaml('version: 1\n', sampleConfig('repo-appeared')),
        'utf8'
      );
      const repoAppearedConflict = await service.saveConfig({
        projectId: project.id,
        config: sampleConfig('stale-benri-write'),
        expectedBenriHash: savedFallback.snapshot.benriHash,
        expectedRepoHash: savedFallback.snapshot.repoHash,
      });
      expect(repoAppearedConflict.ok).toBe(false);
      if (repoAppearedConflict.ok) return;
      expect(repoAppearedConflict.code).toBe('conflict');
      expect(repoAppearedConflict.snapshot?.source).toBe('repo');
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('parses, round-trips, and expands depend_on steps and rejects self-dependencies', async () => {
    const config: AutopilotConfig = {
      evaluator: { harness: 'claude' },
      flows: [
        {
          id: 'stacked-pr',
          name: 'Stacked PR',
          steps: [
            { type: 'depend_on', workspace: 'go-86', label: 'Wait for base PR' },
            {
              type: 'skill',
              harness: 'claude',
              skill: 'rebase-pr',
              arguments: '--onto {dep_branch} {id_lower}',
            },
          ],
        },
      ],
    };
    const yaml = updateAutopilotInYaml('version: 1\n', config);
    const parsed = parseAutopilotYaml(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config).toEqual(config);
    expect(expandAutopilotArguments('--onto {dep_branch} {id_lower}', 'GO-89', 'go-86')).toBe(
      '--onto go-86 go-89'
    );

    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-autopilot-dep-'));
    try {
      const store = new ProjectStore(path.join(base, 'store'));
      const repoDir = path.join(base, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      mockTestHost();
      const project = store.add({
        name: 'Stacked',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        repositoryPath: repoDir,
        pollIntervalSec: 10,
        workflowYaml: yaml,
      });
      const captured: unknown[] = [];
      const makeWs = (id: string, name: string, branch: string, wsPath: string) => ({
        id,
        name,
        kind: 'git-worktree' as const,
        repoId: 'repo-1',
        repoName: 'repo',
        branch,
        path: wsPath,
        host: null,
        workspaceStatus: null,
        comment: null,
        unread: false,
        prNumber: null,
        issueRef: null,
        isActive: false,
        isMainWorktree: false,
        lastActivityAt: null,
        terminals: [],
        agents: [],
        ports: [],
        linkedContainerIds: [],
      });
      const wsBase = makeWs('ws-86', 'go-86', 'go-86', path.join(base, 'wt-86'));
      const wsChild = makeWs('ws-89', 'go-89', 'go-89', path.join(base, 'wt-89'));
      const service = new AutopilotService({
        getProject: (id) => store.get(id),
        updateProject: (id, input) => store.update(id, input),
        onProjectUpdated: () => {},
        monitor: {
          getAllSnapshots: () => ({
            [project.id]: {
              projectId: project.id,
              connected: true,
              fetchedAt: new Date().toISOString(),
              containerRuntime: { available: false, runtime: null, error: null },
              workspaces: [wsBase, wsChild],
              orphanTerminals: [],
              containers: [],
              error: null,
            },
          }),
          pollProject: async () => {
            throw new Error('unused');
          },
          applyWorkspaceAutopilot: () => {},
        },
        relay: {
          isConnected: () => true,
          listAccounts: async () => ({ ok: true, accounts: [], ownerUserId: null, error: null }),
          getAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          saveAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          listAutopilotRuns: async () => ({ ok: true, runs: [], error: null }),
          startAutopilot: async (params) => {
            captured.push(params);
            return {
              ok: true,
              run: {
                runId: 'benri-auto-12345678',
                flowId: params.flowId,
                flowName: params.flowName,
                worktreePath: params.worktreePath,
                ownerUserId: null,
                readOnly: false,
                archived: false,
                status: 'running',
                currentStepIndex: 0,
                context: null,
                error: null,
                steps: [],
                createdAt: 1,
                updatedAt: 1,
              },
            };
          },
          stopAutopilot: async () => ({ ok: true }),
          resumeAutopilot: async (req) => {
            captured.push(req);
            return { ok: true };
          },
          archiveAutopilotRun: async () => ({ ok: true }),
        },
        tasks: {
          getSnapshot: (p) => ({
            projectId: p.id,
            collection: 'tasks',
            configured: true,
            config: null,
            tasks: [],
            fetchedAt: null,
            syncing: false,
            error: null,
          }),
        },
      });

      const selfErr = await service.startRun({
        projectId: project.id,
        workspaceId: wsChild.id,
        flowId: 'stacked-pr',
        argumentOverrides: { 1: '--onto {dep_branch} go-89' },
        stepDependencies: { 0: [wsChild.id] },
      });
      expect(selfErr.ok).toBe(false);

      const started = await service.startRun({
        projectId: project.id,
        workspaceId: wsChild.id,
        flowId: 'stacked-pr',
        argumentOverrides: { 1: '--onto {dep_branch} go-89' },
        stepDependencies: { 0: [wsBase.id] },
      });
      expect(started.ok).toBe(true);
      expect(captured[0]).toMatchObject({
        steps: [
          {
            stepType: 'depend_on',
            skill: 'Wait for base PR',
            dependsOn: [
              {
                worktreePath: wsBase.path,
                workspaceName: 'go-86',
                branch: 'go-86',
                taskId: null,
              },
            ],
          },
          {
            stepType: 'skill',
            skill: 'rebase-pr',
            arguments: '--onto go-86 go-89',
          },
        ],
      });

      const skipped = await service.resumeRun({
        projectId: project.id,
        runId: 'benri-auto-12345678',
        mode: 'skip_wait',
        stepIndex: 0,
      });
      expect(skipped.ok).toBe(true);
      expect(captured[1]).toMatchObject({ mode: 'skip_wait', stepIndex: 0 });

      // Empty depend_on step is omitted when skill steps exist so the run starts straight on the skill
      const noDepsStarted = await service.startRun({
        projectId: project.id,
        workspaceId: wsChild.id,
        flowId: 'stacked-pr',
        argumentOverrides: { 1: 'go-89' },
        stepDependencies: { 0: [] },
      });
      expect(noDepsStarted.ok).toBe(true);
      expect(captured[2]).toMatchObject({
        steps: [{ stepType: 'skill', skill: 'rebase-pr', arguments: 'go-89' }],
      });
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('resolves live GoMind task dependencies to matching project workspaces', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-autopilot-resolve-'));
    try {
      const store = new ProjectStore(path.join(base, 'store'));
      const project = store.add({
        name: 'Gomind',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        pollIntervalSec: 10,
      });
      const makeWs = (id: string, name: string, branch: string) => ({
        id,
        name,
        kind: 'git-worktree' as const,
        repoId: 'r1',
        repoName: 'gomind',
        branch,
        path: path.join(base, name),
        host: null,
        workspaceStatus: null,
        comment: null,
        unread: false,
        prNumber: null,
        issueRef: null,
        isActive: false,
        isMainWorktree: false,
        lastActivityAt: null,
        terminals: [],
        agents: [],
        ports: [],
        linkedContainerIds: [],
      });
      const wsBase = makeWs('ws-119', 'go-119', 'go-119');
      const wsChild = makeWs('ws-125', 'go-125', 'go-125');
      const service = new AutopilotService({
        getProject: (id) => store.get(id),
        updateProject: (id, input) => store.update(id, input),
        onProjectUpdated: () => {},
        monitor: {
          getAllSnapshots: () => ({
            [project.id]: {
              projectId: project.id,
              connected: true,
              fetchedAt: new Date().toISOString(),
              containerRuntime: { available: false, runtime: null, error: null },
              workspaces: [wsBase, wsChild],
              orphanTerminals: [],
              containers: [],
              error: null,
            },
          }),
          pollProject: async () => {
            throw new Error('unused');
          },
          applyWorkspaceAutopilot: () => {},
        },
        relay: {
          isConnected: () => true,
          listAccounts: async () => ({ ok: true, accounts: [], ownerUserId: null, error: null }),
          getAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          saveAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          listAutopilotRuns: async () => ({ ok: true, runs: [], error: null }),
          startAutopilot: async () => ({ ok: false, error: 'unused' }),
          stopAutopilot: async () => ({ ok: false, error: 'unused' }),
          resumeAutopilot: async () => ({ ok: false, error: 'unused' }),
          archiveAutopilotRun: async () => ({ ok: false, error: 'unused' }),
        },
        tasks: {
          getSnapshot: (p) => ({
            projectId: p.id,
            collection: 'gomind-tasks',
            configured: true,
            config: null,
            tasks: [],
            fetchedAt: null,
            syncing: false,
            error: null,
          }),
          lookupTaskDependencies: async () => ({
            checkedGomind: true,
            taskId: 'GO-125',
            predicates: ['depends_on', 'blocked_by'],
            dependsOn: ['GO-119', 'GO-100'],
            config: null,
            tasks: [
              {
                id: 'GO-100',
                subject: 'task:GO-100',
                title: 'Done base',
                status: 'done',
                lifecycle: 'done',
                assignee: null,
                priority: null,
                labels: [],
                prUrl: null,
                updatedAt: null,
                dependsOn: [],
                commentSubjects: [],
                latestComment: null,
              },
            ],
            error: null,
          }),
        },
      });

      const res = await service.resolveDependencies(project.id, wsChild.id);
      expect(res.ok).toBe(true);
      expect(res.checkedGomind).toBe(true);
      expect(res.taskId).toBe('GO-125');
      expect(res.matchedWorkspaceIds).toEqual(['ws-119']);
      expect(res.notes).toEqual(['GO-100 is already done (no active workspace).']);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

describe('Autopilot relay environment variables', () => {
  it('validates names, reserved overrides, secret rules, and TYPESAFE_API_KEY format', () => {
    expect(validAutopilotEnvName('TYPESAFE_API_KEY')).toBe(true);
    expect(validAutopilotEnvName('_CUSTOM_1')).toBe(true);
    expect(validAutopilotEnvName('1BAD')).toBe(false);
    expect(validAutopilotEnvName('BAD-NAME')).toBe(false);
    expect(validAutopilotEnvName('')).toBe(false);

    for (const reserved of [
      'PATH',
      'path',
      'BENRI_CLI_SOCKET',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'GIT_SSH_COMMAND',
      'CLAUDE_CONFIG_DIR',
      'ANTHROPIC_API_KEY',
    ]) {
      expect(isReservedAutopilotEnvName(reserved)).toBe(true);
      expect(
        validateAutopilotEnvEntries([{ name: reserved, secret: false, value: 'x' }])
      ).toContain('reserved');
    }

    expect(
      validateAutopilotEnvEntries([
        { name: 'TYPESAFE_API_KEY', secret: true, value: 'ts_live_abc-123.xyz' },
        { name: 'APP_ENV', secret: false, value: 'staging' },
      ])
    ).toBeNull();
    expect(
      validateAutopilotEnvEntries([{ name: 'TYPESAFE_API_KEY', secret: true, keepExisting: true }])
    ).toBeNull();
    expect(
      validateAutopilotEnvEntries([{ name: 'TYPESAFE_API_KEY', secret: true, value: 'bad key!' }])
    ).toContain('TYPESAFE_API_KEY');
    expect(validateAutopilotEnvEntries([{ name: 'MY_SECRET', secret: true, value: '' }])).toContain(
      'Enter a value'
    );
    expect(
      validateAutopilotEnvEntries([{ name: 'MY_SECRET', secret: false, keepExisting: true }])
    ).toContain('turning off Secret');
    expect(
      validateAutopilotEnvEntries([
        { name: 'DUP_VAR', secret: false, value: '1' },
        { name: 'DUP_VAR', secret: false, value: '2' },
      ])
    ).toContain('Duplicate');
  });

  it('converts write-only snapshots to drafts and preserves untouched secrets on save', () => {
    const drafts = snapshotToEnvDrafts([
      { name: 'TYPESAFE_API_KEY', secret: true, hasValue: true },
      { name: 'TARGET_ENV', secret: false, hasValue: true, value: 'staging' },
    ]);
    expect(drafts).toMatchObject([
      {
        name: 'TYPESAFE_API_KEY',
        secret: true,
        value: '',
        keepExisting: true,
        wasSecret: true,
      },
      {
        name: 'TARGET_ENV',
        secret: false,
        value: 'staging',
        keepExisting: false,
        wasSecret: false,
      },
    ]);

    const blank = makeEnvDraft();
    expect(envDraftsToWriteEntries([...drafts, blank])).toEqual([
      { name: 'TYPESAFE_API_KEY', secret: true, keepExisting: true },
      { name: 'TARGET_ENV', secret: false, value: 'staging' },
    ]);
  });

  it('validates and scopes relay env reads and writes to the project repository', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-autopilot-env-svc-'));
    try {
      const store = new ProjectStore(path.join(base, 'store'));
      const repoDir = path.join(base, 'repo');
      const project = store.add({
        name: 'Demo',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        repositoryPath: repoDir,
        pollIntervalSec: 10,
      });
      const noRepo = store.add({
        name: 'NoRepo',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        pollIntervalSec: 10,
      });
      const calls: unknown[] = [];
      const service = new AutopilotService({
        getProject: (id) => store.get(id),
        updateProject: (id, input) => store.update(id, input),
        onProjectUpdated: () => {},
        monitor: {
          getAllSnapshots: () => ({}),
          pollProject: async () => {
            throw new Error('unused');
          },
          applyWorkspaceAutopilot: () => {},
        },
        relay: {
          isConnected: () => true,
          listAccounts: async () => ({ ok: true, accounts: [], ownerUserId: null, error: null }),
          getAutopilotEnv: async (pid, root) => {
            calls.push(['get', pid, root]);
            return {
              ok: true,
              canEdit: true,
              entries: [{ name: 'TYPESAFE_API_KEY', secret: true, hasValue: true }],
              error: null,
            };
          },
          saveAutopilotEnv: async (pid, root, entries) => {
            calls.push(['save', pid, root, entries]);
            return { ok: true, canEdit: true, entries: [], error: null };
          },
          listAutopilotRuns: async () => ({ ok: true, runs: [], error: null }),
          startAutopilot: async () => ({ ok: false, error: 'unused' }),
          stopAutopilot: async () => ({ ok: false, error: 'unused' }),
          resumeAutopilot: async () => ({ ok: false, error: 'unused' }),
          archiveAutopilotRun: async () => ({ ok: false, error: 'unused' }),
        },
        tasks: {
          getSnapshot: (p) => ({
            projectId: p.id,
            collection: null,
            configured: false,
            config: null,
            tasks: [],
            fetchedAt: null,
            syncing: false,
            error: null,
          }),
        },
      });

      expect((await service.getEnv('missing')).ok).toBe(false);
      expect((await service.getEnv(noRepo.id)).ok).toBe(false);

      const snap = await service.getEnv(project.id);
      expect(snap.ok).toBe(true);
      expect(calls[0]).toEqual(['get', project.id, repoDir]);

      // Invalid entries are rejected before touching the relay.
      const invalid = await service.saveEnv({
        projectId: project.id,
        entries: [{ name: 'PATH', secret: false, value: '/bad' }],
      });
      expect(invalid.ok).toBe(false);
      expect(calls).toHaveLength(1);

      const saved = await service.saveEnv({
        projectId: project.id,
        entries: [
          { name: ' TYPESAFE_API_KEY ', secret: true, keepExisting: true },
          { name: 'APP_ENV', secret: false, value: 'staging' },
        ],
      });
      expect(saved.ok).toBe(true);
      expect(calls[1]).toEqual([
        'save',
        project.id,
        repoDir,
        [
          { name: 'TYPESAFE_API_KEY', secret: true, keepExisting: true },
          { name: 'APP_ENV', secret: false, value: 'staging' },
        ],
      ]);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

describe('Dirty code review recovery state', () => {
  const makeAgent = (overrides: Partial<AgentInfo>): AgentInfo => ({
    sessionId: 'benri-agent-0123456789abcdef',
    kind: 'chat',
    agentType: 'claude',
    state: 'done',
    title: COMMIT_AND_PUSH_TITLE,
    worktreeId: 'wt-1',
    worktreePath: '/tmp/wt',
    terminalHandle: null,
    paneKey: null,
    lastPrompt: null,
    lastReply: null,
    createdAt: 2000,
    updatedAt: 2010,
    ...overrides,
  });

  it('transitions from dirty to running to clean once changes are committed', () => {
    const step = relayAutopilotRun({
      steps: [
        {
          stepType: 'code_review',
          state: 'failed',
          error: 'Code review requires a clean checkout (4 uncommitted files).',
          finishedAt: 1990,
        },
      ],
    }).steps[0];

    expect(isDirtyReviewFailure(step)).toBe(true);
    expect(COMMIT_AND_PUSH_PROMPT).toContain('fix(pr-review): ');
    const oldAgent = makeAgent({ sessionId: 'benri-agent-aaaaaaaaaaaaaaaa', createdAt: 1000 });
    const recentAgent = makeAgent({ state: 'working', createdAt: 2000 });

    // Ignores commit chats from older failures.
    expect(findReviewCommitAgent([oldAgent], step)).toBeNull();
    expect(findReviewCommitAgent([oldAgent, recentAgent], step)?.sessionId).toBe(
      recentAgent.sessionId
    );

    expect(resolveDirtyReviewState(4, null)).toEqual({
      kind: 'dirty',
      changedFiles: 4,
      commitAgent: null,
    });
    expect(resolveDirtyReviewState(4, recentAgent)).toEqual({
      kind: 'running',
      commitAgent: recentAgent,
    });
    const doneAgent = { ...recentAgent, state: 'done' as const };
    expect(resolveDirtyReviewState(0, doneAgent)).toEqual({
      kind: 'clean',
      commitAgent: doneAgent,
    });
    expect(resolveDirtyReviewState(2, doneAgent)).toEqual({
      kind: 'dirty',
      changedFiles: 2,
      commitAgent: doneAgent,
    });
  });

  it('tracks live follow-up turns on failed skill steps for Autopilot feedback', () => {
    const sid = 'benri-agent-0123456789abcdef';
    const step = {
      ...relayAutopilotRun({
        steps: [
          {
            stepType: 'skill',
            state: 'failed',
            stepSessionId: sid,
            finishedAt: 2000,
          },
        ],
      }).steps[0],
      recheckAvailable: true,
    };

    const initial = makeAgent({ sessionId: sid, state: 'done', updatedAt: 1995 });
    expect(findStepAgent(step, [initial])?.sessionId).toBe(sid);
    expect(resolveStepFollowupState(step, initial)).toBeNull();

    const working = makeAgent({
      sessionId: sid,
      state: 'working',
      updatedAt: 2010,
      lastReply: '  Running Go packages\n  and API suite...  ',
    });
    expect(resolveStepFollowupState({ ...step, recheckAvailable: false }, working)).toEqual({
      kind: 'working',
      agent: working,
    });
    expect(followupReplyPreview(working)).toBe('Running Go packages and API suite...');

    const replied = makeAgent({ sessionId: sid, state: 'done', updatedAt: 2050 });
    expect(resolveStepFollowupState(step, replied)).toEqual({
      kind: 'ready',
      agent: replied,
      updatedAt: 2050,
    });
    // Clears after a subsequent Recheck updates step.finishedAt.
    expect(resolveStepFollowupState({ ...step, finishedAt: 2060 }, replied)).toBeNull();

    const errored = makeAgent({ sessionId: sid, state: 'exited', updatedAt: 2050 });
    expect(resolveStepFollowupState({ ...step, recheckAvailable: false }, errored)).toEqual({
      kind: 'error',
      agent: errored,
    });
  });

  it('tracks live follow-up turns on failed code review editor chats', () => {
    const sid = 'benri-agent-ba45624a0b7e0d6c';
    const filePath = 'gomind-api/tests/go152_1/helpers_test.go';
    const run = relayAutopilotRun({
      runId: 'benri-auto-review-1',
      status: 'failed',
      steps: [
        {
          index: 0,
          stepType: 'code_review',
          state: 'failed',
          finishedAt: 2000,
          review: {
            base: 'a'.repeat(40),
            head: 'b'.repeat(40),
            files: [
              {
                path: filePath,
                rules: ['code-rules/go/internal/testing.md'],
                sessions: [sid],
                commit: null,
                finalEdit: false,
                status: 'blocked',
                error: 'Blocked: needs human approval',
              },
            ],
          },
        },
      ],
    });
    const step = run.steps[0];
    expect(step.review?.files).toHaveLength(1);
    const editorTag = {
      runId: run.runId,
      flowId: run.flowId,
      stepIndex: 0,
      attempt: 1,
      role: 'step' as const,
    };

    const initial = makeAgent({
      sessionId: sid,
      state: 'done',
      updatedAt: 1995,
      autopilot: editorTag,
      title: `[Code review] ${filePath}`,
    });
    expect(resolveStepFollowup(step, [initial], run.runId)).toBeNull();
    expect(hasActiveFollowup(run, [initial])).toBe(false);
    expect([...workingReviewSessions(step, [initial])]).toEqual([]);

    const working = makeAgent({
      ...initial,
      state: 'working',
      updatedAt: 2010,
      lastReply: 'Moving Postgres invariants into internal/repository tests...',
    });
    expect(resolveStepFollowup(step, [working], run.runId)).toEqual({
      kind: 'working',
      agent: working,
      filePath,
    });
    expect(hasActiveFollowup(run, [working])).toBe(true);
    expect([...workingReviewSessions(step, [working])]).toEqual([sid]);

    // Still detects working editor follow-ups before step.review arrives from the live stream.
    expect(resolveStepFollowup({ ...step, review: undefined }, [working], run.runId)).toEqual({
      kind: 'working',
      agent: working,
      filePath,
    });

    const replied = makeAgent({ ...initial, state: 'done', updatedAt: 2050 });
    expect(resolveStepFollowup(step, [replied], run.runId)).toEqual({
      kind: 'ready',
      agent: replied,
      updatedAt: 2050,
      filePath,
    });
    expect(hasActiveFollowup(run, [replied])).toBe(false);

    const errored = makeAgent({ ...initial, state: 'exited', updatedAt: 2050 });
    expect(resolveStepFollowup(step, [errored], run.runId)).toEqual({
      kind: 'error',
      agent: errored,
      filePath,
    });

    // Archived editor chats are ignored.
    const archived = makeAgent({ ...working, archived: true });
    expect(resolveStepFollowup(step, [archived], run.runId)).toBeNull();
  });

  it('detects stale HEAD failures on verification steps following Code review', () => {
    const run = relayAutopilotRun({
      steps: [
        { stepType: 'code_review', state: 'passed' },
        {
          stepType: 'skill',
          state: 'failed',
          error: 'The workspace, branch or HEAD changed during review. Inspect it before retrying.',
        },
      ],
    });
    expect(isStaleReviewHeadFailure(run.steps[1], run.steps[0])).toBe(true);
    expect(
      isStaleReviewHeadFailure(
        { ...run.steps[1], error: 'HEAD changed after Code review (reviewed aaa, now at bbb).' },
        run.steps[0]
      )
    ).toBe(true);
    expect(isStaleReviewHeadFailure(run.steps[1], null)).toBe(false);
    expect(
      isStaleReviewHeadFailure({ ...run.steps[1], error: 'Tests failed.' }, run.steps[0])
    ).toBe(false);
  });

  it('resolves auto-recheck eligibility and parses relay autoRecheck flags', () => {
    const stepSessionId = 'benri-agent-4444444444444444';
    const run = relayAutopilotRun({
      runId: 'benri-auto-recheck1',
      flowId: 'review',
      status: 'failed',
      currentStepIndex: 0,
      steps: [
        {
          index: 0,
          stepType: 'skill',
          harness: 'claude',
          state: 'failed',
          stepSessionId,
        },
      ],
    });
    const agent = relayAgent({
      sessionId: stepSessionId,
      agentType: 'claude',
      state: 'done',
      autoRecheck: false,
      autopilot: {
        runId: run.runId,
        flowId: run.flowId,
        stepIndex: 0,
        attempt: 1,
        role: 'step',
      },
    });
    expect(agent.autoRecheck).toBeUndefined();
    expect(resolveAgentAutoRecheck(agent, [run])).toEqual({
      canAutoRecheck: true,
      rechecking: false,
    });

    const armedAgent = relayAgent({
      sessionId: stepSessionId,
      agentType: 'claude',
      state: 'working',
      autoRecheck: true,
      autopilot: agent.autopilot,
    });
    expect(armedAgent.autoRecheck).toBe(true);
    expect(
      relayStreamEvent({
        type: 'benri_agent_state',
        subId: 'sub-1',
        state: 'working',
        autoRecheck: true,
        entries: [],
      })?.autoRecheck
    ).toBe(true);

    // Switches from eligible to rechecking once Autopilot resumes evaluation.
    const evaluatingRun = {
      ...run,
      status: 'running' as const,
      steps: [{ ...run.steps[0], state: 'evaluating' as const }],
    };
    expect(resolveAgentAutoRecheck(agent, [evaluatingRun])).toEqual({
      canAutoRecheck: false,
      rechecking: true,
    });

    // Rejects read-only, archived, evaluator, or code_review steps.
    expect(resolveAgentAutoRecheck({ ...agent, readOnly: true }, [run])).toEqual({
      canAutoRecheck: false,
      rechecking: false,
    });
    expect(resolveAgentAutoRecheck(agent, [{ ...run, readOnly: true }])).toEqual({
      canAutoRecheck: false,
      rechecking: false,
    });
    expect(
      resolveAgentAutoRecheck(
        {
          ...agent,
          autopilot: agent.autopilot ? { ...agent.autopilot, role: 'evaluator' } : null,
        },
        [run]
      )
    ).toEqual({ canAutoRecheck: false, rechecking: false });
    expect(
      resolveAgentAutoRecheck(agent, [
        { ...run, steps: [{ ...run.steps[0], stepType: 'code_review' }] },
      ])
    ).toEqual({ canAutoRecheck: false, rechecking: false });
  });
});

describe('Autopilot skipped steps at launch', () => {
  it('downgrades multi-round code review only when an adjacent skill is skipped', () => {
    const steps: AutopilotConfig['flows'][number]['steps'] = [
      { type: 'skill', harness: 'claude', skill: 'rebase' },
      { type: 'skill', harness: 'claude', skill: 'coverage' },
      { type: 'code_review', harness: 'claude', maxRounds: 3 },
      { type: 'skill', harness: 'claude', skill: 'tests' },
      { type: 'skill', harness: 'claude', skill: 'ship' },
    ];

    // Skipping the trailing ship step keeps the 3-step review loop intact.
    const withoutShip = selectActiveAutopilotSteps(steps, new Set([4]));
    expect(withoutShip.map((item) => item.stepIndex)).toEqual([0, 1, 2, 3]);
    expect(isReviewLoopBrokenBySkip(steps, 2, new Set([4]))).toBe(false);
    expect(withoutShip[2]).toMatchObject({
      stepIndex: 2,
      roundsDowngraded: false,
      step: { type: 'code_review', maxRounds: 3 },
    });

    // Skipping the verification skill breaks the loop so ship never becomes the verifier.
    const withoutTests = selectActiveAutopilotSteps(steps, new Set([3]));
    expect(withoutTests.map((item) => item.stepIndex)).toEqual([0, 1, 2, 4]);
    expect(isReviewLoopBrokenBySkip(steps, 2, new Set([3]))).toBe(true);
    expect(withoutTests[2]).toMatchObject({
      stepIndex: 2,
      roundsDowngraded: true,
      step: { type: 'code_review', maxRounds: 1 },
    });

    // Skipping the repair skill also downgrades maxRounds to 1.
    const withoutRepair = selectActiveAutopilotSteps(steps, new Set([1]));
    expect(isReviewLoopBrokenBySkip(steps, 2, new Set([1]))).toBe(true);
    expect(withoutRepair[1]).toMatchObject({
      stepIndex: 2,
      roundsDowngraded: true,
      step: { type: 'code_review', maxRounds: 1 },
    });
  });

  it('filters skipped steps in AutopilotService.startRun and validates skipStepIndices', async () => {
    const config: AutopilotConfig = {
      evaluator: { harness: 'claude' },
      flows: [
        {
          id: 'review',
          name: 'Review',
          steps: [
            { type: 'skill', harness: 'claude', skill: 'rebase', arguments: '{id_lower}' },
            { type: 'skill', harness: 'codex', skill: 'tests' },
            { type: 'skill', harness: 'claude', skill: 'ship' },
          ],
        },
      ],
    };
    const yaml = updateAutopilotInYaml('version: 1\n', config);
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'benri-autopilot-skip-'));
    try {
      const store = new ProjectStore(path.join(base, 'store'));
      const repoDir = path.join(base, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      mockTestHost();
      const project = store.add({
        name: 'Demo',
        connectionType: 'ssh',
        serverAddress: 'localhost',
        repositoryPath: repoDir,
        pollIntervalSec: 10,
        workflowYaml: yaml,
        codexAccountId: 'unavailable-codex',
      });
      const captured: unknown[] = [];
      const ws = {
        id: 'ws-1',
        name: 'go-157',
        kind: 'git-worktree' as const,
        repoId: 'r1',
        repoName: 'demo',
        branch: 'go-157',
        path: path.join(base, 'wt-157'),
        host: null,
        workspaceStatus: null,
        comment: null,
        unread: false,
        prNumber: null,
        issueRef: null,
        isActive: false,
        isMainWorktree: false,
        lastActivityAt: null,
        terminals: [],
        agents: [],
        ports: [],
        linkedContainerIds: [],
      };
      const service = new AutopilotService({
        getProject: (id) => store.get(id),
        updateProject: (id, input) => store.update(id, input),
        onProjectUpdated: () => {},
        monitor: {
          getAllSnapshots: () => ({
            [project.id]: {
              projectId: project.id,
              connected: true,
              fetchedAt: new Date().toISOString(),
              containerRuntime: { available: false, runtime: null, error: null },
              workspaces: [ws],
              orphanTerminals: [],
              containers: [],
              error: null,
            },
          }),
          pollProject: async () => {
            throw new Error('unused');
          },
          applyWorkspaceAutopilot: () => {},
        },
        relay: {
          isConnected: () => true,
          listAccounts: async () => ({ ok: true, accounts: [], ownerUserId: null, error: null }),
          getAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          saveAutopilotEnv: async () => ({ ok: true, canEdit: true, entries: [], error: null }),
          listAutopilotRuns: async () => ({ ok: true, runs: [], error: null }),
          startAutopilot: async (params) => {
            captured.push(params);
            return {
              ok: true,
              run: {
                runId: 'benri-auto-12345678',
                flowId: params.flowId,
                flowName: params.flowName,
                worktreePath: params.worktreePath,
                ownerUserId: null,
                readOnly: false,
                archived: false,
                status: 'running',
                currentStepIndex: 0,
                context: null,
                error: null,
                steps: [],
                createdAt: 1,
                updatedAt: 1,
              },
            };
          },
          stopAutopilot: async () => ({ ok: true }),
          resumeAutopilot: async () => ({ ok: true }),
          archiveAutopilotRun: async () => ({ ok: true }),
        },
        tasks: {
          getSnapshot: (p) => ({
            projectId: p.id,
            collection: 'tasks',
            configured: true,
            config: null,
            tasks: [],
            fetchedAt: null,
            syncing: false,
            error: null,
          }),
        },
      });

      // Skipping step 0 (unresolved {id_lower}) and step 1 (unavailable Codex account) lets step 2 launch cleanly.
      const started = await service.startRun({
        projectId: project.id,
        workspaceId: ws.id,
        flowId: 'review',
        skipStepIndices: [0, 1],
      });
      expect(started.ok).toBe(true);
      expect(captured[0]).toMatchObject({
        steps: [{ stepType: 'skill', harness: 'claude', skill: 'ship', arguments: '' }],
      });

      // Skipping every step is rejected.
      const allSkipped = await service.startRun({
        projectId: project.id,
        workspaceId: ws.id,
        flowId: 'review',
        skipStepIndices: [0, 1, 2],
      });
      expect(allSkipped).toEqual({ ok: false, error: 'Select at least one step to run.' });

      // Invalid, duplicate, or out-of-range skip indices are rejected.
      for (const bad of [[-1], [3], [1, 1], [1.5]]) {
        const res = await service.startRun({
          projectId: project.id,
          workspaceId: ws.id,
          flowId: 'review',
          skipStepIndices: bad,
        });
        expect(res).toEqual({ ok: false, error: 'Invalid skipped step selection.' });
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

describe('Autopilot error recovery config and wire parsing', () => {
  it('preserves project baseline policy and rejects unknown values', () => {
    const config = sampleConfig('test');
    for (const baselineFailures of ['block', 'repair', 'report'] as const) {
      const yaml = updateAutopilotInYaml(null, { ...config, baselineFailures });
      const read = parseAutopilotYaml(yaml);
      expect(read.ok && read.config?.baselineFailures).toBe(baselineFailures);
    }
    for (const baselineFailures of [null, 'pass', true, 2]) {
      expect(
        parseAutopilotYaml(JSON.stringify({ autopilot: { ...config, baselineFailures } })).ok
      ).toBe(false);
    }
  });

  it('parses, validates, and preserves evaluator recoveryAttempts in benri.yaml', () => {
    const parsed = parseAutopilotYaml(`
version: 1
autopilot:
  evaluator:
    harness: codex
    recoveryAttempts: 1
  flows:
    - id: review
      name: Review
      evaluator:
        harness: codex
        recoveryAttempts: 2
      steps:
        - type: code_review
          harness: claude
`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || !parsed.config) throw new Error('expected valid config');
    expect(parsed.config.evaluator.recoveryAttempts).toBe(1);
    expect(parsed.config.flows[0].evaluator?.recoveryAttempts).toBe(2);

    // Code-review-only flow includes evaluator provider only when recovery is enabled.
    expect(autopilotProviders(parsed.config.flows[0], 'codex', 0)).toEqual(['claude']);
    expect(autopilotProviders(parsed.config.flows[0], 'codex', 2)).toEqual(['claude', 'codex']);

    // Explicit 0 is preserved through serialization.
    const disabled = {
      ...parsed.config,
      flows: [
        {
          ...parsed.config.flows[0],
          evaluator: { harness: 'codex' as const, recoveryAttempts: 0 },
        },
      ],
    };
    const roundTrip = parseAutopilotYaml(updateAutopilotInYaml(null, disabled));
    expect(roundTrip.ok).toBe(true);
    if (roundTrip.ok) {
      expect(roundTrip.config?.flows[0].evaluator?.recoveryAttempts).toBe(0);
    }

    for (const bad of ['-1', '3', '1.5', '"yes"']) {
      const invalid = parseAutopilotYaml(`
version: 1
autopilot:
  evaluator:
    harness: codex
    recoveryAttempts: ${bad}
  flows: []
`);
      expect(invalid.ok).toBe(false);
    }
  });

  it('parses recovering step state, recovery session IDs, and summary from relay payloads', () => {
    const run = relayAutopilotRun({
      runId: 'benri-auto-rec1',
      flowId: 'review',
      status: 'running',
      currentStepIndex: 0,
      steps: [
        {
          index: 0,
          stepType: 'code_review',
          harness: 'codex',
          state: 'recovering',
          waitSummary: 'Analyzing error & checking ticket (recovery 1/2)…',
          recoverySessionId: 'benri-agent-aaaa1111bbbb2222',
          recoverySummary: 'Updated collection_index_mutation.go caller.',
          recoveryAttempts: 1,
          attempts: [
            {
              attempt: 1,
              outcome: 'failed',
              recoverySessionId: 'benri-agent-cccc3333dddd4444',
            },
          ],
        },
      ],
    });
    expect(run.steps[0].state).toBe('recovering');
    expect(run.steps[0].recoverySessionId).toBe('benri-agent-aaaa1111bbbb2222');
    expect(run.steps[0].recoverySummary).toBe('Updated collection_index_mutation.go caller.');
    expect(run.steps[0].recoveryAttempts).toBe(1);
    expect(run.steps[0].attempts[0].recoverySessionId).toBe('benri-agent-cccc3333dddd4444');
  });
});
