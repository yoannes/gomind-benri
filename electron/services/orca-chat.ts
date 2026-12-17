import type {
  AgentMessageResult,
  AgentQuestion,
  AgentTranscriptEntry,
  AgentTranscriptResult,
} from '../../src/shared/types';
import { asArray, asRecord, asString, normalizeAgentState, parseOrcaEnvelope } from './orca-values';
import type { ExecResult } from './ssh';

export function parseAgentDelivery(response: ExecResult, sessionId: string): AgentMessageResult {
  // Process errors can contain the entire private draft. Only use a parsed receipt.
  const envelope = parseOrcaEnvelope(response.stdout || response.stderr, true);
  const result = asRecord(envelope.result);
  const receipt = asRecord(result?.receipt);
  const target = asString(receipt?.orcaSessionId);
  const unconfirmed = 'Delivery unconfirmed. Check the conversation before sending again.';
  if (target && target !== sessionId.replace(/^orca_session_id:/, '')) {
    return { ok: false, error: unconfirmed };
  }
  if (!response.ok || !envelope.ok || result?.accepted === false || result?.status === 'refused') {
    return { ok: false, error: envelope.error || asString(result?.message) || unconfirmed };
  }
  // Current Orca puts the disposition inside an accepted receipt. Older CLIs
  // instead returned accepted/queued flags or a top-level queued status.
  if (result?.status === 'accepted' && receipt) {
    if (receipt.delivery === 'admitted_queued') return { ok: true, queued: true };
    if (receipt.delivery === 'admitted_submitted') return { ok: true, queued: false };
    return { ok: false, error: unconfirmed };
  }
  const queued = result?.queued === true || result?.status === 'queued';
  if (!queued && result?.accepted !== true && result?.status !== 'accepted') {
    return { ok: false, error: unconfirmed };
  }
  return { ok: true, queued };
}

function questionOption(raw: unknown): AgentQuestion['options'] {
  const option = asRecord(raw);
  const label = asString(raw) ?? asString(option?.label);
  if (!label) return [];
  const description = asString(option?.description);
  return [description ? { label, description } : { label }];
}

export function questionItems(raw: unknown): AgentQuestion[] {
  return asArray(raw)
    .slice(0, 32)
    .flatMap((item) => {
      const row = asRecord(item);
      const question = asString(row?.question);
      if (!question) return [];
      return [{ question, options: asArray(row?.options).slice(0, 64).flatMap(questionOption) }];
    });
}

function transcriptEntry(item: unknown): AgentTranscriptEntry[] {
  const r = asRecord(item);
  if (!r) return [];
  const text = asString(r.text) ?? asString(r.content);
  const kind = asString(r.kind) ?? (text ? 'message' : 'tool');
  const entry: AgentTranscriptEntry = {
    kind,
    role: asString(r.role),
    text,
    name: asString(r.name) ?? asString(r.toolName),
    state: asString(r.state) ?? asString(r.status),
  };
  if (kind === 'question' || kind === 'approval') {
    entry.pending = r.pending === true;
    const questions = questionItems(r.questions ?? [{ question: text, options: r.options }]);
    if (questions.length && (r.questions || r.options)) {
      entry.questions = questions;
      entry.text ??= questions.map((q) => q.question).join('\n');
    }
  }
  return [entry];
}

export function parseAgentTranscriptJson(sessionId: string, raw: string): AgentTranscriptResult {
  const env = parseOrcaEnvelope(raw);
  const result = asRecord(env.result);
  const items = result?.entries ?? result?.messages;
  if (!env.ok || !Array.isArray(items)) {
    return {
      ok: false,
      sessionId,
      kind: null,
      agent: null,
      source: null,
      state: 'unknown',
      limited: false,
      entries: [],
      error: env.error ?? 'Could not parse agent transcript',
    };
  }

  const entries = items.slice(-100).flatMap(transcriptEntry);
  const pending = entries.filter((entry) => entry.pending);
  // Orca omits the turn state while a question or approval is outstanding.
  const state = pending.some((entry) => entry.kind === 'approval')
    ? 'blocked'
    : pending.length
      ? 'waiting'
      : normalizeAgentState(result?.state);
  return {
    ok: true,
    sessionId: asString(result?.orcaSessionId) ?? sessionId,
    kind: asString(result?.kind),
    agent: asString(result?.agent),
    source: asString(result?.source),
    state,
    limited: Boolean(result?.limited) || items.length > 100,
    entries,
    error: null,
  };
}
