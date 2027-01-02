import {
  type AgentAutopilotTag,
  type AutopilotDependencyTarget,
  type AutopilotRunInfo,
  type AutopilotRunStatus,
  type AutopilotStepAttempt,
  type AutopilotStepRun,
  type AutopilotStepState,
  type CodeReviewFileReport,
  type CodeReviewFileStatus,
  type CodeReviewReport,
  isAutopilotHarness,
} from '../../src/shared/autopilot';
import {
  type AutopilotModelSettings,
  isReasoningEffort,
  type ProviderModelChoice,
  type ReasoningEffort,
  validModelId,
} from '../../src/shared/autopilot-model';
import type {
  AccountLoginEvent,
  AgentChatStats,
  AgentInfo,
  AgentState,
  AgentTranscriptEntry,
  ClaudeUsageLimit,
  InspectorStreamEvent,
  McpServerStatus,
  ProviderKind,
  RelayAccountInfo,
  TerminalInfo,
  TerminalStatus,
} from '../../src/shared/types';
import { claudeLimitReset } from './claude-limit-reset';

import { relayJobs, relayProgress } from './relay-jobs';

type Message = Record<string, unknown>;
export function isRelayMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function stringField(value: unknown) {
  return typeof value === 'string' ? value : null;
}

const MAX_MCP_SERVERS = 200;
const MAX_MCP_FIELD_CHARS = 200;

function mcpField(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? Array.from(text).slice(0, MAX_MCP_FIELD_CHARS).join('') : null;
}

function mcpServers(value: unknown): McpServerStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const servers: McpServerStatus[] = [];
  for (const item of value) {
    if (servers.length === MAX_MCP_SERVERS) break;
    if (!item || typeof item !== 'object') continue;
    const fields = item as Record<string, unknown>;
    const name = mcpField(fields.name);
    if (!name) continue;
    servers.push({
      name,
      status: mcpField(fields.status) ?? 'unknown',
      source: mcpField(fields.source),
    });
  }
  return servers;
}
function timestamp(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function epochMs(value: unknown) {
  const seconds = timestamp(value);
  return seconds && seconds > 0 && seconds < 1e10 ? seconds * 1000 : null;
}

function agentUsageLimit(value: unknown): ClaudeUsageLimit | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const limit = value as Message;
  if (!isRelayMessageId(limit.id)) return null;
  const hitAt = epochMs(limit.hitAt);
  const message = stringField(limit.message);
  return {
    id: limit.id,
    resetAtMs:
      epochMs(limit.resetAt) ?? (hitAt && message ? claudeLimitReset(message, hitAt) : null),
    retryAtMs: epochMs(limit.retryAt),
    error: stringField(limit.error),
  };
}
function normalizeBenriAgentState(raw: unknown): AgentState {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (
    s === 'working' ||
    s === 'waiting' ||
    s === 'blocked' ||
    s === 'idle' ||
    s === 'done' ||
    s === 'exited'
  ) {
    return s;
  }
  return 'unknown';
}

function normalizeBenriTerminalStatus(raw: unknown): TerminalStatus {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'running' || s === 'exited') return s;
  return 'unknown';
}

function parseAgentAutopilotTag(raw: unknown): AgentAutopilotTag | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Message;
  const runId = stringField(obj.runId);
  const flowId = stringField(obj.flowId);
  const role =
    obj.role === 'step' || obj.role === 'evaluator' || obj.role === 'recovery' ? obj.role : null;
  const stepIndex = typeof obj.stepIndex === 'number' ? obj.stepIndex : null;
  const attempt = typeof obj.attempt === 'number' ? obj.attempt : 1;
  if (!runId || !flowId || !role || stepIndex === null) return null;
  return { runId, flowId, stepIndex, attempt, role };
}

export function relayAgent(raw: Message): AgentInfo {
  const owned = raw.owned === true;
  return {
    sessionId: stringField(raw.sessionId),
    providerSessionId: stringField(raw.providerSessionId),
    accountId: owned ? stringField(raw.accountId) : null,
    source: 'benri',
    readOnly: Boolean(raw.readOnly),
    owned,
    archived: Boolean(raw.archived),
    kind: 'chat',
    agentType: stringField(raw.agentType),
    state: normalizeBenriAgentState(raw.state),
    title: stringField(raw.title),
    worktreeId: null,
    worktreePath: stringField(raw.worktreePath),
    terminalHandle: null,
    paneKey: null,
    lastPrompt: stringField(raw.lastPrompt),
    lastReply: stringField(raw.lastReply),
    autopilot: parseAgentAutopilotTag(raw.autopilot),
    autoRecheck: raw.autoRecheck === true || undefined,
    projectChat: raw.projectChat === true || undefined,
    createdAt: timestamp(raw.createdAt),
    updatedAt: timestamp(raw.updatedAt),
  };
}

function normalizeAutopilotStatus(raw: unknown): AutopilotRunStatus {
  return raw === 'running' || raw === 'succeeded' || raw === 'failed' || raw === 'cancelled'
    ? raw
    : 'failed';
}

function normalizeAutopilotStepState(raw: unknown): AutopilotStepState {
  switch (raw) {
    case 'pending':
    case 'waiting':
    case 'running':
    case 'evaluating':
    case 'recovering':
    case 'passed':
    case 'failed':
    case 'bypassed':
    case 'cancelled':
    case 'skipped':
      return raw;
    default:
      return 'pending';
  }
}

function parseDependencyTarget(raw: unknown): AutopilotDependencyTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Message;
  const worktreePath = stringField(obj.worktreePath)?.trim();
  if (!worktreePath) return null;
  return {
    worktreePath,
    workspaceName: stringField(obj.workspaceName)?.trim() || worktreePath,
    branch: stringField(obj.branch),
    taskId: stringField(obj.taskId),
  };
}

function parseStepAttempt(raw: unknown): AutopilotStepAttempt | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Message;
  const outcome =
    obj.outcome === 'passed' || obj.outcome === 'failed' || obj.outcome === 'cancelled'
      ? obj.outcome
      : 'failed';
  return {
    attempt: typeof obj.attempt === 'number' ? obj.attempt : 1,
    stepSessionId: stringField(obj.stepSessionId),
    evaluatorSessionId: stringField(obj.evaluatorSessionId),
    recoverySessionId: stringField(obj.recoverySessionId),
    outcome,
    reason: stringField(obj.reason),
    exitCode: typeof obj.exitCode === 'number' ? obj.exitCode : null,
    startedAt: timestamp(obj.startedAt),
    finishedAt: timestamp(obj.finishedAt),
  };
}

function reviewHash(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function reviewFileStatus(value: unknown): CodeReviewFileStatus | undefined {
  if (
    value === 'pending' ||
    value === 'fixed' ||
    value === 'no_violation' ||
    value === 'blocked' ||
    value === 'failed'
  ) {
    return value;
  }
  return undefined;
}

function validStringList(value: unknown, maxItems: number, maxLen: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((v: unknown) => typeof v === 'string' && v.length <= maxLen)
  );
}

function validReviewSessions(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 6 &&
    value.every((v: unknown) => typeof v === 'string' && /^benri-agent-[a-f0-9]{16}$/.test(v))
  );
}

function parseReviewFileText(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string' || value.length > 1024) return { ok: false };
  const trimmed = value.trim();
  return trimmed ? { ok: true, value: trimmed } : { ok: true };
}

function parseReviewFile(raw: unknown): CodeReviewFileReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Message;
  if (
    typeof item.path !== 'string' ||
    item.path.length > 1024 ||
    !validStringList(item.rules, 512, 1024) ||
    !validReviewSessions(item.sessions) ||
    (item.commit !== null && !reviewHash(item.commit))
  )
    return null;
  const status = reviewFileStatus(item.status);
  if (item.status !== undefined && item.status !== null && !status) return null;
  const error = parseReviewFileText(item.error);
  const note = parseReviewFileText(item.note);
  if (!error.ok || !note.ok) return null;
  return {
    path: item.path,
    rules: item.rules,
    sessions: item.sessions,
    commit: item.commit,
    finalEdit: item.finalEdit === true,
    ...(status ? { status } : {}),
    ...(error.value ? { error: error.value } : {}),
    ...(note.value ? { note: note.value } : {}),
  };
}

function reviewReport(raw: unknown): CodeReviewReport | undefined {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('base' in raw) ||
    !reviewHash(raw.base) ||
    !('head' in raw) ||
    !reviewHash(raw.head) ||
    !('files' in raw) ||
    !Array.isArray(raw.files) ||
    raw.files.length > 2000
  )
    return;
  const files: CodeReviewReport['files'] = [];
  for (const item of raw.files) {
    const parsed = parseReviewFile(item);
    if (!parsed) return;
    files.push(parsed);
  }
  return { base: raw.base, head: raw.head, files };
}

function reviewRound(step: Message): AutopilotStepRun['reviewRound'] {
  const raw = step.reviewRound;
  if (step.stepType !== 'code_review' || !raw || typeof raw !== 'object') return;
  const { number, limit, manualAttempt } = raw as Message;
  if (
    typeof number === 'number' &&
    Number.isInteger(number) &&
    (limit === 2 || limit === 3) &&
    number >= 1 &&
    number <= limit
  ) {
    if (
      number === limit &&
      typeof manualAttempt === 'number' &&
      Number.isSafeInteger(manualAttempt) &&
      manualAttempt > 0
    )
      return { number, limit, manualAttempt };
    return { number, limit };
  }
}

export function relayProviderModels(
  provider: ProviderKind,
  raw: unknown
): ProviderModelChoice[] | null {
  if (!Array.isArray(raw) || raw.length > 100) return null;
  const choices = new Map<string, ProviderModelChoice>();
  for (const item of raw) {
    if (
      !item ||
      !validModelId(item.model) ||
      !Array.isArray(item.efforts) ||
      item.efforts.length > 16
    )
      continue;
    const efforts = new Set<ReasoningEffort>();
    for (const level of item.efforts) {
      if (isReasoningEffort(provider, level)) efforts.add(level);
    }
    choices.set(item.model, {
      model: item.model,
      ...(validModelId(item.resolvedModel) && { resolvedModel: item.resolvedModel }),
      efforts: [...efforts],
      ...(item.isDefault === true && { isDefault: true }),
      ...(isReasoningEffort(provider, item.defaultEffort) &&
        efforts.has(item.defaultEffort) && { defaultEffort: item.defaultEffort }),
    });
  }
  return [...choices.values()];
}

function relayModelSettings(raw: unknown, harness: ProviderKind): AutopilotModelSettings {
  if (!raw || typeof raw !== 'object') return {};
  const settings: AutopilotModelSettings = {};
  if ('model' in raw && validModelId(raw.model)) settings.model = raw.model;
  if ('reasoningEffort' in raw && isReasoningEffort(harness, raw.reasoningEffort))
    settings.reasoningEffort = raw.reasoningEffort;
  return settings;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function relayEvaluatorSettings(obj: Message, provider: ProviderKind) {
  if (!obj.evaluatorSettings) return undefined;
  return relayModelSettings(obj.evaluatorSettings, provider);
}

function repairReviewAvailable(step: Message, index: number): boolean {
  return (
    step.repairReviewAvailable === true &&
    step.stepType === 'skill' &&
    step.state === 'failed' &&
    step.index === index &&
    index >= 2
  );
}

function parseAutopilotStep(raw: unknown, fallbackIndex: number): AutopilotStepRun | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Message;
  const harness = isAutopilotHarness(obj.harness) ? obj.harness : 'claude';
  const evaluatorHarness = isAutopilotHarness(obj.evaluatorHarness)
    ? obj.evaluatorHarness
    : 'claude';
  const attempts = Array.isArray(obj.attempts)
    ? obj.attempts
        .map(parseStepAttempt)
        .filter((item): item is AutopilotStepAttempt => item !== null)
    : [];
  const dependsOn = Array.isArray(obj.dependsOn)
    ? obj.dependsOn
        .map(parseDependencyTarget)
        .filter((item): item is AutopilotDependencyTarget => item !== null)
    : [];
  return {
    review: obj.stepType === 'code_review' ? reviewReport(obj.review) : undefined,
    reviewRound: reviewRound(obj),
    index: typeof obj.index === 'number' ? obj.index : fallbackIndex,
    stepType:
      obj.stepType === 'depend_on' || obj.stepType === 'code_review' ? obj.stepType : 'skill',
    harness,
    skill: typeof obj.skill === 'string' ? obj.skill : '',
    arguments: typeof obj.arguments === 'string' ? obj.arguments : '',
    expectedOutput: stringField(obj.expectedOutput),
    evaluatorHarness,
    ...relayModelSettings(obj, harness),
    evaluatorSettings: relayEvaluatorSettings(obj, evaluatorHarness),
    dependsOn,
    waitSummary: stringField(obj.waitSummary),
    state: normalizeAutopilotStepState(obj.state),
    stepSessionId: stringField(obj.stepSessionId),
    evaluatorSessionId: stringField(obj.evaluatorSessionId),
    recoverySessionId: stringField(obj.recoverySessionId),
    recoverySummary: stringField(obj.recoverySummary),
    recoveryAttempts: optionalNumber(obj.recoveryAttempts),
    exitCode: optionalNumber(obj.exitCode) ?? null,
    verdictReason: stringField(obj.verdictReason),
    needsInput: Boolean(obj.needsInput),
    error: stringField(obj.error),
    startedAt: timestamp(obj.startedAt),
    finishedAt: timestamp(obj.finishedAt),
    attempts,
    jobs: obj.jobs === undefined ? undefined : relayJobs(obj.jobs, obj.stepSessionId),
    progress: obj.progress === undefined ? undefined : relayProgress(obj.progress),
    recheckAvailable: obj.recheckAvailable === true,
    repairReviewAvailable: repairReviewAvailable(obj, fallbackIndex),
  };
}

export function relayAutopilotRun(raw: Message): AutopilotRunInfo {
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const steps = rawSteps
    .map((item, index) => parseAutopilotStep(item, index))
    .filter((item): item is AutopilotStepRun => item !== null);
  return {
    runId: String(raw.runId ?? ''),
    flowId: String(raw.flowId ?? ''),
    flowName: typeof raw.flowName === 'string' ? raw.flowName : 'Autopilot',
    worktreePath: typeof raw.worktreePath === 'string' ? raw.worktreePath : '',
    worktreeId: null,
    ownerUserId: stringField(raw.ownerUserId),
    readOnly: Boolean(raw.readOnly),
    archived: Boolean(raw.archived),
    status: normalizeAutopilotStatus(raw.status),
    currentStepIndex: typeof raw.currentStepIndex === 'number' ? raw.currentStepIndex : null,
    context: stringField(raw.context),
    error: stringField(raw.error),
    steps,
    createdAt: timestamp(raw.createdAt),
    updatedAt: timestamp(raw.updatedAt),
  };
}

export function relayTerminal(raw: Message): TerminalInfo {
  return {
    handle: String(raw.handle ?? ''),
    source: 'benri',
    archived: Boolean(raw.archived),
    worktreeId: null,
    worktreePath: stringField(raw.worktreePath),
    title: typeof raw.title === 'string' ? raw.title : 'Terminal',
    paneTitle: null,
    tabTitle: null,
    status: normalizeBenriTerminalStatus(raw.status),
    agentIdentity: null,
    agentState: null,
    agentSessionId: null,
    lastPrompt: null,
    lastReply: null,
    preview: stringField(raw.preview),
    cwd: stringField(raw.cwd),
    command: stringField(raw.command),
    tabId: null,
    leafId: null,
    createdAt: timestamp(raw.createdAt),
    updatedAt: timestamp(raw.updatedAt),
  };
}

export function relayLoginEvent(msg: Message, projectId: string): AccountLoginEvent {
  return {
    loginId: String(msg.loginId ?? ''),
    projectId,
    ownerUserId: typeof msg.ownerUserId === 'string' ? msg.ownerUserId : undefined,
    accountId: typeof msg.accountId === 'string' ? msg.accountId : undefined,
    provider:
      msg.provider === 'claude' || msg.provider === 'codex' || msg.provider === 'antigravity'
        ? (msg.provider as ProviderKind)
        : undefined,
    event:
      msg.event === 'started' ||
      msg.event === 'output' ||
      msg.event === 'completed' ||
      msg.event === 'cancelled' ||
      msg.event === 'error'
        ? msg.event
        : 'output',
    chunk: typeof msg.chunk === 'string' ? msg.chunk : undefined,
    authUrl: stringField(msg.authUrl),
    deviceCode: stringField(msg.deviceCode),
    needsCodeInput: Boolean(msg.needsCodeInput),
    account: msg.account as RelayAccountInfo | undefined,
    error: typeof msg.error === 'string' ? msg.error : undefined,
  };
}

function logsChunkEvent(msg: Message): InspectorStreamEvent {
  return {
    subId: String(msg.subId ?? ''),
    kind: 'container',
    reset: Boolean(msg.reset),
    lines: Array.isArray(msg.lines) ? msg.lines.map(String) : [],
    source: 'docker logs -f (relay push)',
    error: null,
  };
}

function terminalDataEvent(msg: Message): InspectorStreamEvent {
  const mode = msg.mode === 'pty' ? 'pty' : msg.mode === 'stream' ? 'stream' : 'screen';
  return {
    subId: String(msg.subId ?? ''),
    kind: 'terminal',
    mode,
    reset: Boolean(msg.reset),
    lines: Array.isArray(msg.lines) ? msg.lines.map(String) : undefined,
    raw: typeof msg.raw === 'string' ? msg.raw : undefined,
    terminalStatus: msg.status === 'running' || msg.status === 'exited' ? msg.status : 'unknown',
    source: typeof msg.source === 'string' ? `${msg.source} (relay)` : 'relay',
    error: null,
  };
}

function tokenCount(value: unknown) {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : undefined;
}

function suggestedPrompt(value: unknown) {
  if (typeof value !== 'string' || value.length > 1000 || /\p{Cc}/u.test(value)) return;
  const text = value.trim();
  if (text && text !== 'NO_PREDICTION') return text;
}

function chatStats({ chat, provider, readOnly, state }: Message): AgentChatStats | null {
  if (
    readOnly ||
    !isAutopilotHarness(provider) ||
    !chat ||
    typeof chat !== 'object' ||
    Array.isArray(chat)
  )
    return null;
  const fields = chat as Message;
  const suggestion =
    state === 'done' && (provider === 'codex' || provider === 'claude')
      ? suggestedPrompt(fields.promptSuggestion)
      : undefined;
  return {
    ...(suggestion && { promptSuggestion: suggestion }),
    ...relayModelSettings(fields, provider),
    ...(fields.effortFromDefault === true && { effortFromDefault: true }),
    usedTokens: tokenCount(fields.usedTokens),
    windowTokens: tokenCount(fields.windowTokens) || undefined,
    estimated: fields.estimated === true,
    turnInputTokens: tokenCount(fields.turnInputTokens),
  };
}

function benriAgentStateEvent(msg: Message): InspectorStreamEvent {
  const rawEntries = Array.isArray(msg.entries) ? msg.entries : [];
  const entries: AgentTranscriptEntry[] = rawEntries
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      kind: typeof item.kind === 'string' ? item.kind : 'message',
      queueId: isRelayMessageId(item.queueId) ? item.queueId : undefined,
      role: stringField(item.role),
      text: stringField(item.text),
      name: stringField(item.name),
      state: stringField(item.state),
      servers: item.kind === 'mcp' ? mcpServers(item.servers) : undefined,
    }));
  return {
    subId: String(msg.subId ?? ''),
    kind: 'agent',
    reset: true,
    entries,
    agentState: normalizeBenriAgentState(msg.state),
    chat: chatStats(msg),
    claudeUsageLimit: agentUsageLimit(msg.rateLimit),
    turnId: isRelayMessageId(msg.turnId) ? msg.turnId : undefined,
    providerSessionId: stringField(msg.providerSessionId),
    autoRecheck: typeof msg.autoRecheck === 'boolean' ? msg.autoRecheck : undefined,
    readOnly: Boolean(msg.readOnly),
    limited: Boolean(msg.limited),
    source: typeof msg.source === 'string' ? msg.source : 'benri session log',
    error: null,
  };
}

function jobsEvent(msg: Message): InspectorStreamEvent | null {
  if (msg.kind !== 'terminal' && msg.kind !== 'agent') return null;
  return {
    subId: String(msg.subId ?? ''),
    kind: msg.kind,
    jobs: relayJobs(msg.jobs, msg.sessionId),
    error: null,
  };
}

export function relayStreamEvent(msg: Message): InspectorStreamEvent | null {
  switch (msg.type) {
    case 'logs_chunk':
      return logsChunkEvent(msg);
    case 'logs_error':
      return {
        subId: String(msg.subId ?? ''),
        kind: 'container',
        error: String(msg.error ?? 'Log stream failed'),
      };
    case 'benri_jobs_state':
      return jobsEvent(msg);
    case 'terminal_data':
      return terminalDataEvent(msg);
    case 'terminal_error':
      return {
        subId: String(msg.subId ?? ''),
        kind: 'terminal',
        error: String(msg.error ?? 'Terminal stream failed'),
      };
    case 'benri_agent_state':
      return benriAgentStateEvent(msg);
    case 'agent_error':
      return {
        subId: String(msg.subId ?? ''),
        kind: 'agent',
        error: String(msg.error ?? 'Agent stream failed'),
      };
    case 'autopilot_state':
      return {
        subId: String(msg.subId ?? ''),
        kind: 'autopilot',
        autopilotRun:
          msg.run && typeof msg.run === 'object'
            ? relayAutopilotRun(msg.run as Message)
            : undefined,
        error: null,
      };
    case 'autopilot_error':
      return {
        subId: String(msg.subId ?? ''),
        kind: 'autopilot',
        error: String(msg.error ?? 'Autopilot stream failed'),
      };
    default:
      return null;
  }
}
