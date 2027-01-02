import YAML from 'yaml';
import {
  type AutopilotModelSettings,
  isReasoningEffort,
  modelSettings,
  validModelId,
} from './autopilot-model';
import { hasControlCharacters } from './control-characters';
import type { BenriJob, StageProgress } from './jobs';
import { isSkillName, type RepoSkill, validSkillArguments } from './skills';
import { PROVIDER_KINDS, type ProviderKind } from './types';

export interface AutopilotDependencyTarget {
  worktreePath: string;
  workspaceName: string;
  branch?: string | null;
  taskId?: string | null;
}

interface AutopilotSkillStep extends AutopilotAgentConfig {
  type: 'skill';
  skill: string;
  arguments?: string;
  expectedOutput?: string;
}

export interface AutopilotCodeReviewStep extends AutopilotAgentConfig {
  type: 'code_review';
  autoFix?: boolean;
  maxIterations?: number;
  maxRounds?: number;
  baseBranch?: string;
}

interface AutopilotDependOnStep {
  type: 'depend_on';
  workspace?: string;
  label?: string;
}

export type AutopilotStep = AutopilotSkillStep | AutopilotDependOnStep | AutopilotCodeReviewStep;

export interface AutopilotAgentConfig extends AutopilotModelSettings {
  harness: ProviderKind;
}

export interface AutopilotEvaluatorConfig extends AutopilotAgentConfig {
  /** Automatic retries per step. At 2, outstanding managed test failures pass after both retries. */
  recoveryAttempts?: number;
}

export interface AutopilotFlow {
  id: string;
  name: string;
  evaluator?: AutopilotEvaluatorConfig;
  steps: AutopilotStep[];
}

export interface AutopilotConfig {
  baselineFailures?: 'block' | 'report' | 'repair';
  evaluator: AutopilotEvaluatorConfig;
  flows: AutopilotFlow[];
}

export interface AgentAutopilotTag {
  runId: string;
  flowId: string;
  stepIndex: number;
  attempt: number;
  role: 'step' | 'evaluator' | 'recovery';
}

export type AutopilotStepState =
  | 'pending'
  | 'waiting'
  | 'running'
  | 'evaluating'
  | 'recovering'
  | 'passed'
  | 'failed'
  | 'bypassed'
  | 'cancelled'
  | 'skipped';

export type AutopilotRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface AutopilotStepAttempt {
  attempt: number;
  stepSessionId: string | null;
  evaluatorSessionId: string | null;
  recoverySessionId?: string | null;
  outcome: 'passed' | 'failed' | 'cancelled';
  reason: string | null;
  exitCode: number | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export type CodeReviewFileStatus = 'pending' | 'fixed' | 'no_violation' | 'blocked' | 'failed';

export interface CodeReviewFileReport {
  path: string;
  rules: string[];
  sessions: string[];
  commit: string | null;
  finalEdit: boolean;
  status?: CodeReviewFileStatus;
  error?: string;
  note?: string;
}

export interface CodeReviewReport {
  base: string;
  head: string;
  files: CodeReviewFileReport[];
}

export interface AutopilotStepRun extends AutopilotModelSettings {
  evaluatorSettings?: AutopilotModelSettings;
  review?: CodeReviewReport;
  reviewRound?: { number: number; limit: number; manualAttempt?: number };
  progress?: StageProgress[] | null;
  jobs?: BenriJob[] | null;
  recheckAvailable?: boolean;
  repairReviewAvailable?: boolean;
  index: number;
  stepType: AutopilotStep['type'];
  harness: ProviderKind;
  skill: string;
  arguments: string;
  expectedOutput: string | null;
  evaluatorHarness: ProviderKind;
  dependsOn: AutopilotDependencyTarget[];
  waitSummary: string | null;
  state: AutopilotStepState;
  stepSessionId: string | null;
  evaluatorSessionId: string | null;
  recoverySessionId?: string | null;
  recoverySummary?: string | null;
  recoveryAttempts?: number;
  exitCode: number | null;
  verdictReason: string | null;
  needsInput: boolean;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  attempts: AutopilotStepAttempt[];
}

export interface AutopilotRunInfo {
  runId: string;
  flowId: string;
  flowName: string;
  worktreePath: string;
  worktreeId?: string | null;
  ownerUserId: string | null;
  readOnly: boolean;
  archived: boolean;
  status: AutopilotRunStatus;
  currentStepIndex: number | null;
  context: string | null;
  error: string | null;
  steps: AutopilotStepRun[];
  createdAt: number | null;
  updatedAt: number | null;
}

export type AutopilotConfigSource = 'benri' | 'repo' | 'none';

export interface AutopilotConfigSnapshot {
  ok: boolean;
  source: AutopilotConfigSource;
  config: AutopilotConfig | null;
  repoRoot: string | null;
  repoPath: string | null;
  benriHash: string | null;
  repoHash: string | null;
  error: string | null;
}

export type AutopilotSaveTarget = 'auto' | 'repo' | 'benri';

export interface AutopilotSaveRequest {
  projectId: string;
  config: AutopilotConfig;
  target?: AutopilotSaveTarget;
  expectedBenriHash: string | null;
  expectedRepoHash: string | null;
}

export type AutopilotSaveResult =
  | {
      ok: true;
      updated: Array<'benri' | 'repo'>;
      snapshot: AutopilotConfigSnapshot;
    }
  | {
      ok: false;
      code: 'invalid' | 'conflict' | 'failed';
      error: string;
      snapshot?: AutopilotConfigSnapshot;
    };

export interface AutopilotCatalogResult {
  ok: boolean;
  root: string | null;
  skills: RepoSkill[];
  harnesses: ProviderKind[];
  error: string | null;
}

export interface AutopilotEnvEntry {
  name: string;
  secret: boolean;
  hasValue: boolean;
  value?: string;
}

export interface AutopilotEnvWriteEntry {
  name: string;
  secret: boolean;
  value?: string;
  keepExisting?: boolean;
}

export interface AutopilotEnvSnapshot {
  ok: boolean;
  canEdit: boolean;
  entries: AutopilotEnvEntry[];
  error: string | null;
}

export interface AutopilotEnvSaveRequest {
  projectId: string;
  entries: AutopilotEnvWriteEntry[];
}

export interface AutopilotStartRequest {
  projectId: string;
  workspaceId: string;
  flowId: string;
  /** Personal runs only. Other providers keep the account selected in project settings. */
  serverDefaultProviders?: ProviderKind[];
  context?: string;
  argumentOverrides?: Record<number, string>;
  stepDependencies?: Record<number, string[]>;
  waitForWorkspaceIds?: string[];
  skipStepIndices?: number[];
}

export type AutopilotStartResult =
  { ok: true; run: AutopilotRunInfo } | { ok: false; error: string };

export type AutopilotResumeRequest = {
  projectId: string;
  runId: string;
  stepIndex: number;
} & (
  | { mode: 'retry' | 'continue' | 'skip_wait' }
  | { mode: 'recheck' | 'repair_review'; expectedAttempt: number }
);

export type AutopilotActionResult =
  { ok: true; run?: AutopilotRunInfo } | { ok: false; error: string };

export interface AutopilotDependencyLookupResult {
  ok: boolean;
  checkedGomind: boolean;
  taskId: string | null;
  predicates: string[];
  dependsOnTaskIds: string[];
  matchedWorkspaceIds: string[];
  notes: string[];
  error: string | null;
}

export class AutopilotConfigError extends Error {}

const FLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_EXPECTED_OUTPUT = 1000;
const MAX_FLOW_NAME = 120;
const MAX_STEPS_PER_FLOW = 50;
const MAX_FLOWS = 100;
const TASK_PLACEHOLDER_RE = /\{id(_lower|_upper)?\}/;

export function isAutopilotHarness(value: unknown): value is ProviderKind {
  return typeof value === 'string' && PROVIDER_KINDS.some((kind) => kind === value);
}

function isFlowId(value: string): boolean {
  return typeof value === 'string' && FLOW_ID_RE.test(value);
}

export function validExpectedOutput(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= MAX_EXPECTED_OUTPUT && !hasControlCharacters(value)
  );
}

const AUTOPILOT_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const AUTOPILOT_ENV_RESERVED_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TERM',
  'TZ',
  'EDITOR',
  'BROWSER',
  'DISPLAY',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'IFS',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'JETSKI_APP_DATA_DIR',
  'ANTIGRAVITY_GEMINI_DIR',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'DOCKER_HOST',
  'LISTEN_PID',
  'LISTEN_FDS',
]);
const AUTOPILOT_ENV_RESERVED_PREFIXES = ['BENRI_', 'LD_', 'DYLD_', 'GIT_', 'SSH_'];
const TYPESAFE_KEY_RE = /^[A-Za-z0-9\-_.~+/=]{1,1024}$/;

export function validAutopilotEnvName(name: string): boolean {
  return AUTOPILOT_ENV_NAME_RE.test(name);
}

export function isReservedAutopilotEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    AUTOPILOT_ENV_RESERVED_EXACT.has(upper) ||
    AUTOPILOT_ENV_RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

function validateSingleEnvEntry(item: AutopilotEnvWriteEntry, seen: Set<string>): string | null {
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!validAutopilotEnvName(name)) {
    return `Invalid variable name "${name}". Use letters, numbers, and underscores.`;
  }
  if (isReservedAutopilotEnvName(name)) {
    return `${name} is reserved by Benri and cannot be overridden.`;
  }
  if (seen.has(name)) return `Duplicate environment variable: ${name}.`;
  seen.add(name);
  if (item.keepExisting) {
    return item.secret ? null : `Enter a new value when turning off Secret for ${name}.`;
  }
  const value = typeof item.value === 'string' ? item.value : '';
  if (value.length > 16_384 || value.includes('\0')) {
    return `Invalid value for ${name}.`;
  }
  if (item.secret && !value) {
    return `Enter a value for secret variable ${name}.`;
  }
  if (name === 'TYPESAFE_API_KEY' && !TYPESAFE_KEY_RE.test(value)) {
    return 'TYPESAFE_API_KEY must be 1–1024 characters using letters, numbers, or -_.~+/=.';
  }
  return null;
}

export function validateAutopilotEnvEntries(entries: AutopilotEnvWriteEntry[]): string | null {
  if (!Array.isArray(entries)) return 'Invalid environment variable list.';
  if (entries.length > 64) return 'Autopilot supports up to 64 environment variables.';
  const seen = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== 'object' || typeof item.secret !== 'boolean') {
      return 'Invalid environment variable entry.';
    }
    const err = validateSingleEnvEntry(item, seen);
    if (err) return err;
  }
  return null;
}

export function validFlowName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_FLOW_NAME && !hasControlCharacters(trimmed);
}

export function slugifyFlowId(name: string, existingIds: Iterable<string> = []): string {
  const taken = new Set(Array.from(existingIds, (id) => id.toLowerCase()));
  const base =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'flow';
  if (!taken.has(base)) return base;
  for (let i = 2; i <= 9999; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export function hasTaskPlaceholders(value: string): boolean {
  return TASK_PLACEHOLDER_RE.test(value);
}

export function expandAutopilotArguments(
  template: string,
  taskId: string | null,
  depBranch?: string | null
): string {
  let out = template;
  if (taskId) {
    out = out.replace(/\{id(_lower|_upper)?\}/g, (_, modifier) => {
      if (modifier === '_lower') return taskId.toLowerCase();
      if (modifier === '_upper') return taskId.toUpperCase();
      return taskId;
    });
  }
  if (depBranch) {
    out = out.replace(/\{dep_branch\}/g, depBranch);
  }
  return out;
}

export function effectiveEvaluator(
  config: Pick<AutopilotConfig, 'evaluator'>,
  flow: Pick<AutopilotFlow, 'evaluator'>
): AutopilotEvaluatorConfig {
  return flow.evaluator ?? config.evaluator;
}

export function effectiveEvaluatorHarness(
  config: Pick<AutopilotConfig, 'evaluator'>,
  flow: Pick<AutopilotFlow, 'evaluator'>
): ProviderKind {
  return effectiveEvaluator(config, flow).harness;
}

export interface ActiveAutopilotStep {
  stepIndex: number;
  step: AutopilotStep;
  roundsDowngraded: boolean;
}

export function isReviewLoopBrokenBySkip(
  steps: AutopilotStep[],
  stepIndex: number,
  skipped: ReadonlySet<number>
): boolean {
  const step = steps[stepIndex];
  if (step?.type !== 'code_review' || (step.maxRounds ?? 1) <= 1) return false;
  return skipped.has(stepIndex - 1) || skipped.has(stepIndex + 1);
}

export function selectActiveAutopilotSteps(
  steps: AutopilotStep[],
  skipped: ReadonlySet<number>
): ActiveAutopilotStep[] {
  const active: ActiveAutopilotStep[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    if (skipped.has(i)) continue;
    const step = steps[i];
    const roundsDowngraded = isReviewLoopBrokenBySkip(steps, i, skipped);
    active.push({
      stepIndex: i,
      step: roundsDowngraded && step.type === 'code_review' ? { ...step, maxRounds: 1 } : step,
      roundsDowngraded,
    });
  }
  return active;
}

export function needsAutopilotJudge(steps: AutopilotStep[]): boolean {
  return steps.some((step, index) => {
    if (step.type !== 'skill') return false;
    const previous = steps[index - 1];
    if (previous?.type === 'code_review' && (previous.maxRounds ?? 1) > 1) return true;
    const parts = step.skill.toLowerCase().split(/[-_.]/);
    return (
      !parts.includes('coverage') &&
      !['test', 'tests', 'verify', 'verification', 'e2e'].includes(parts.at(-1) ?? '')
    );
  });
}

export function autopilotProviders(
  flow: AutopilotFlow,
  evaluator: ProviderKind,
  recoveryAttempts = 0
): ProviderKind[] {
  const providers = new Set<ProviderKind>();
  for (const step of flow.steps) {
    if (step.type === 'skill' || (step.type === 'code_review' && step.autoFix !== false))
      providers.add(step.harness);
  }
  const needsEvaluator =
    needsAutopilotJudge(flow.steps) ||
    (recoveryAttempts > 0 &&
      flow.steps.some((step) => step.type === 'code_review' && step.autoFix !== false));
  if (needsEvaluator) providers.add(evaluator);
  return [...providers];
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AutopilotConfigError(`${path} must be a YAML object.`);
  }
  return value as Record<string, unknown>;
}

function parseModelSettings(
  obj: Record<string, unknown>,
  path: string,
  harness: ProviderKind
): AutopilotModelSettings {
  const settings: AutopilotModelSettings = {};
  if (obj.model !== undefined) {
    if (!validModelId(obj.model))
      throw new AutopilotConfigError(
        `${path}.model must be a valid model ID of up to 128 characters.`
      );
    settings.model = obj.model;
  }
  if (obj.reasoningEffort !== undefined) {
    if (!isReasoningEffort(harness, obj.reasoningEffort))
      throw new AutopilotConfigError(`${path}.reasoningEffort is invalid for ${harness}.`);
    settings.reasoningEffort = obj.reasoningEffort;
  }
  return settings;
}

function parseEvaluator(raw: unknown, path: string): AutopilotEvaluatorConfig {
  const obj = asObject(raw, path);
  if (!isAutopilotHarness(obj.harness)) {
    throw new AutopilotConfigError(`${path}.harness must be claude, codex or antigravity.`);
  }
  const result: AutopilotEvaluatorConfig = {
    harness: obj.harness,
    ...parseModelSettings(obj, path, obj.harness),
  };
  if (obj.recoveryAttempts !== undefined) {
    if (
      typeof obj.recoveryAttempts !== 'number' ||
      !Number.isInteger(obj.recoveryAttempts) ||
      obj.recoveryAttempts < 0 ||
      obj.recoveryAttempts > 2
    ) {
      throw new AutopilotConfigError(`${path}.recoveryAttempts must be 0, 1 or 2.`);
    }
    result.recoveryAttempts = obj.recoveryAttempts;
  }
  return result;
}

function applyOptionalStepFields(
  obj: Record<string, unknown>,
  path: string,
  step: AutopilotSkillStep
): void {
  if (obj.arguments !== undefined && obj.arguments !== null) {
    if (!validSkillArguments(obj.arguments)) {
      throw new AutopilotConfigError(
        `${path}.arguments must be a single line of up to 4096 characters.`
      );
    }
    const trimmed = obj.arguments.trim();
    if (trimmed) step.arguments = trimmed;
  }
  if (obj.expectedOutput !== undefined && obj.expectedOutput !== null) {
    if (!validExpectedOutput(obj.expectedOutput)) {
      throw new AutopilotConfigError(
        `${path}.expectedOutput must be a single line of up to 1000 characters.`
      );
    }
    const trimmed = obj.expectedOutput.trim();
    if (trimmed) step.expectedOutput = trimmed;
  }
}

function parseOptionalSingleLine(value: unknown, fieldPath: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > MAX_FLOW_NAME || hasControlCharacters(value)) {
    throw new AutopilotConfigError(`${fieldPath} must be a single line of up to 120 characters.`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseDependOnStep(obj: Record<string, unknown>, path: string): AutopilotDependOnStep {
  const step: AutopilotDependOnStep = { type: 'depend_on' };
  const workspace = parseOptionalSingleLine(obj.workspace, `${path}.workspace`);
  const label = parseOptionalSingleLine(obj.label, `${path}.label`);
  if (workspace) step.workspace = workspace;
  if (label) step.label = label;
  return step;
}

export function validReviewBaseBranch(base: string): boolean {
  return !base.startsWith('-') && !base.includes('..') && /^[\p{L}\p{N}._/-]+$/u.test(base);
}

function parseReviewStep(
  obj: Record<string, unknown>,
  path: string,
  harness: ProviderKind
): AutopilotCodeReviewStep {
  // A misspelled opt-out must never enable automatic commits.
  const fields = [
    'type',
    'harness',
    'model',
    'reasoningEffort',
    'autoFix',
    'maxIterations',
    'maxRounds',
    'baseBranch',
  ];
  if (Object.keys(obj).some((key) => !fields.includes(key))) {
    throw new AutopilotConfigError(`${path} contains an unsupported code review setting.`);
  }
  const step: AutopilotCodeReviewStep = {
    type: 'code_review',
    harness,
    ...parseModelSettings(obj, path, harness),
  };
  if (obj.autoFix !== undefined) {
    if (typeof obj.autoFix !== 'boolean')
      throw new AutopilotConfigError(`${path}.autoFix must be true or false.`);
    step.autoFix = obj.autoFix;
  }
  for (const key of ['maxIterations', 'maxRounds'] as const) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3)
      throw new AutopilotConfigError(`${path}.${key} must be 1, 2 or 3.`);
    step[key] = value;
  }
  if (obj.baseBranch !== undefined) {
    const base = parseOptionalSingleLine(obj.baseBranch, `${path}.baseBranch`);
    if (!base || !validReviewBaseBranch(base))
      throw new AutopilotConfigError(`${path}.baseBranch must be a branch name.`);
    step.baseBranch = base;
  }
  return step;
}

export function reviewRoundError(steps: AutopilotStep[], index: number): string | null {
  const step = steps[index];
  if (step?.type !== 'code_review' || (step.maxRounds ?? 1) === 1) return null;
  if (step.autoFix === false) return 'Multiple rounds require Fix and commit mode.';
  if (steps[index - 1]?.type !== 'skill' || steps[index + 1]?.type !== 'skill')
    return 'Place Code review between a repair skill and a verification skill to repeat rounds.';
  for (const other of [steps[index - 2], steps[index + 2]]) {
    if (other?.type === 'code_review' && (other.maxRounds ?? 1) > 1)
      return 'Two repeating reviews cannot share a skill step.';
  }
  return null;
}

function parseStep(raw: unknown, path: string): AutopilotStep {
  const obj = asObject(raw, path);
  const type = obj.type === undefined ? 'skill' : obj.type;
  if (
    (type === 'depend_on' || (type === 'code_review' && obj.autoFix === false)) &&
    (obj.model !== undefined || obj.reasoningEffort !== undefined)
  )
    throw new AutopilotConfigError(
      `${path} does not run an agent. Remove model and reasoningEffort.`
    );
  if (type !== 'code_review' && obj.maxRounds !== undefined)
    throw new AutopilotConfigError(`${path}.maxRounds is only supported on code_review steps.`);
  if (type === 'depend_on') return parseDependOnStep(obj, path);
  if (type !== 'skill' && type !== 'code_review') {
    throw new AutopilotConfigError(`${path}.type must be "skill", "code_review" or "depend_on".`);
  }
  if (!isAutopilotHarness(obj.harness)) {
    throw new AutopilotConfigError(`${path}.harness must be claude, codex or antigravity.`);
  }
  if (type === 'code_review') return parseReviewStep(obj, path, obj.harness);
  const skill = typeof obj.skill === 'string' ? obj.skill.trim() : '';
  if (!isSkillName(skill)) {
    throw new AutopilotConfigError(`${path}.skill must be a valid skill directory name.`);
  }
  const step: AutopilotSkillStep = {
    type: 'skill',
    harness: obj.harness,
    skill,
    ...parseModelSettings(obj, path, obj.harness),
  };
  applyOptionalStepFields(obj, path, step);
  return step;
}

function parseFlow(raw: unknown, index: number, seenIds: Set<string>): AutopilotFlow {
  const path = `autopilot.flows[${index}]`;
  const obj = asObject(raw, path);
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!isFlowId(id)) {
    throw new AutopilotConfigError(`${path}.id must be a valid slug identifier.`);
  }
  const lowerId = id.toLowerCase();
  if (seenIds.has(lowerId)) {
    throw new AutopilotConfigError(`Duplicate autopilot flow ID: "${id}".`);
  }
  seenIds.add(lowerId);

  if (!validFlowName(obj.name)) {
    throw new AutopilotConfigError(`${path}.name must be a non-empty single-line name.`);
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    throw new AutopilotConfigError(`${path}.steps must contain at least one step.`);
  }
  if (obj.steps.length > MAX_STEPS_PER_FLOW) {
    throw new AutopilotConfigError(`${path}.steps supports at most ${MAX_STEPS_PER_FLOW} steps.`);
  }
  const flow: AutopilotFlow = {
    id,
    name: obj.name.trim(),
    steps: obj.steps.map((step, stepIndex) => parseStep(step, `${path}.steps[${stepIndex}]`)),
  };
  for (const [i] of flow.steps.entries()) {
    const error = reviewRoundError(flow.steps, i);
    if (error) throw new AutopilotConfigError(`${path}.steps[${i}].maxRounds: ${error}`);
  }
  if (obj.evaluator !== undefined && obj.evaluator !== null) {
    flow.evaluator = parseEvaluator(obj.evaluator, `${path}.evaluator`);
  }
  return flow;
}

export function parseAutopilotSection(raw: unknown): AutopilotConfig | null {
  if (raw === undefined || raw === null) return null;
  const obj = asObject(raw, 'autopilot');
  const evaluator =
    obj.evaluator !== undefined && obj.evaluator !== null
      ? parseEvaluator(obj.evaluator, 'autopilot.evaluator')
      : { harness: 'claude' as const };
  const rawFlows = obj.flows === undefined ? [] : obj.flows;
  if (!Array.isArray(rawFlows)) {
    throw new AutopilotConfigError('autopilot.flows must be a YAML list.');
  }
  if (rawFlows.length > MAX_FLOWS) {
    throw new AutopilotConfigError(`autopilot.flows supports at most ${MAX_FLOWS} flows.`);
  }
  const seenIds = new Set<string>();
  const flows = rawFlows.map((flow, index) => parseFlow(flow, index, seenIds));
  const baselineFailures = obj.baselineFailures;
  if (baselineFailures === undefined) return { evaluator, flows };
  if (
    baselineFailures !== 'block' &&
    baselineFailures !== 'report' &&
    baselineFailures !== 'repair'
  ) {
    throw new AutopilotConfigError('autopilot.baselineFailures must be block, report or repair.');
  }
  return { evaluator, flows, baselineFailures };
}

export function validateAutopilotConfig(raw: unknown): AutopilotConfig {
  const parsed = parseAutopilotSection(raw);
  if (!parsed) {
    throw new AutopilotConfigError('Autopilot configuration is required.');
  }
  return parsed;
}

type AutopilotYamlResult =
  { ok: true; config: AutopilotConfig | null } | { ok: false; error: string };

export function parseAutopilotYaml(rawYaml: string): AutopilotYamlResult {
  const trimmed = rawYaml.trim();
  if (!trimmed) return { ok: true, config: null };

  let parsed: unknown;
  try {
    parsed = YAML.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid YAML syntax: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'benri.yaml must be a YAML object.' };
  }
  const root = parsed as Record<string, unknown>;
  const version = root.version === undefined ? 1 : Number(root.version);
  if (version !== 1) {
    return {
      ok: false,
      error: `Unsupported benri.yaml version: ${String(root.version)} (expected 1).`,
    };
  }
  try {
    return { ok: true, config: parseAutopilotSection(root.autopilot) };
  } catch (err) {
    if (err instanceof AutopilotConfigError) {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}

function serializeStep(step: AutopilotStep): Record<string, unknown> {
  if (step.type === 'code_review') return { ...step };
  if (step.type === 'depend_on') {
    const out: Record<string, unknown> = { type: 'depend_on' };
    if (step.workspace?.trim()) out.workspace = step.workspace.trim();
    if (step.label?.trim()) out.label = step.label.trim();
    return out;
  }
  const out: Record<string, unknown> = {
    type: 'skill',
    harness: step.harness,
    ...modelSettings(step),
    skill: step.skill,
  };
  if (step.arguments?.trim()) out.arguments = step.arguments.trim();
  if (step.expectedOutput?.trim()) out.expectedOutput = step.expectedOutput.trim();
  return out;
}

function serializeFlow(flow: AutopilotFlow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: flow.id.trim(),
    name: flow.name.trim(),
  };
  if (flow.evaluator) out.evaluator = { ...flow.evaluator };
  out.steps = flow.steps.map(serializeStep);
  return out;
}

function serializeAutopilot(config: AutopilotConfig): Record<string, unknown> {
  return {
    evaluator: { ...config.evaluator },
    ...(config.baselineFailures && { baselineFailures: config.baselineFailures }),
    flows: config.flows.map(serializeFlow),
  };
}

/**
 * Update only the top-level `autopilot` node of a `benri.yaml` document,
 * preserving existing comments, key order, and unrelated sections.
 */
export function updateAutopilotInYaml(
  existingYaml: string | null | undefined,
  config: AutopilotConfig
): string {
  const validated = validateAutopilotConfig(config);
  const trimmed = existingYaml?.trim() ?? '';
  const doc = trimmed ? YAML.parseDocument(existingYaml ?? '') : YAML.parseDocument('version: 1\n');
  if (doc.errors.length > 0) {
    throw new AutopilotConfigError(`Invalid YAML syntax: ${doc.errors[0].message}`);
  }
  if (!YAML.isMap(doc.contents)) {
    throw new AutopilotConfigError('benri.yaml must be a YAML object.');
  }
  if (!doc.has('version')) {
    doc.set('version', 1);
  }
  doc.set('autopilot', doc.createNode(serializeAutopilot(validated)));
  const output = doc.toString();
  return output.endsWith('\n') ? output : `${output}\n`;
}
