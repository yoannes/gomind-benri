import type { AgentState, TerminalStatus } from '../../src/shared/types';
export type AnyRecord = Record<string, unknown>;

export function asRecord(v: unknown): AnyRecord | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as AnyRecord) : null;
}

export function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

export function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function asTimestampSecs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v >= 1e11 ? v / 1000 : v;
  }
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) {
      return num >= 1e11 ? num / 1000 : num;
    }
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed / 1000;
    }
  }
  return null;
}

export function agentUpdatedAtSecs(raw: AnyRecord): number | null {
  const mainAgent = asRecord(raw.mainAgent);
  const activity = asRecord(raw.activity);
  const wait = asRecord(raw.agentWait);
  return (
    asTimestampSecs(raw.updatedAt) ??
    asTimestampSecs(raw.lastActivityAt) ??
    asTimestampSecs(raw.stateStartedAt) ??
    asTimestampSecs(wait?.updatedAt) ??
    asTimestampSecs(wait?.stateStartedAt) ??
    asTimestampSecs(mainAgent?.stateStartedAt) ??
    asTimestampSecs(activity?.sortAt)
  );
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function parseOrcaEnvelope(
  raw: string,
  requireReceipt = false
): {
  ok: boolean;
  result: unknown;
  error: string | null;
  errorCode: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, result: null, error: null, errorCode: null };

  // Find first JSON object or array in case warnings were printed before JSON
  const jsonStart = trimmed.search(/[[{]/);

  if (jsonStart === -1) {
    return {
      ok: false,
      result: null,
      error: requireReceipt ? null : trimmed.slice(0, 300),
      errorCode: null,
    };
  }

  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
    const rec = asRecord(parsed);
    if (rec && typeof rec.ok === 'boolean') {
      if (!rec.ok) {
        const errObj = asRecord(rec.error);
        const errorCode = asString(errObj?.code);
        const msg =
          asString(errObj?.message) ??
          asString(rec.error) ??
          errorCode ??
          'Orca CLI returned ok=false';
        return { ok: false, result: rec.result ?? null, error: msg, errorCode };
      }
      return { ok: true, result: rec.result ?? rec, error: null, errorCode: null };
    }
    return { ok: !requireReceipt, result: parsed, error: null, errorCode: null };
  } catch {
    return {
      ok: false,
      result: null,
      error: requireReceipt ? null : trimmed.slice(0, 300),
      errorCode: null,
    };
  }
}

export function normalizeTerminalStatus(raw: unknown): TerminalStatus {
  const s = (asString(raw) ?? '').toLowerCase();
  if (s === 'running' || s === 'live' || s === 'active' || s === 'open') return 'running';
  if (s === 'exited' || s === 'closed' || s === 'stopped' || s === 'dead') return 'exited';
  return 'unknown';
}

export function normalizeAgentState(raw: unknown): AgentState {
  const s = (asString(raw) ?? '').toLowerCase();
  if (s === 'working' || s === 'running' || s === 'busy' || s === 'thinking') return 'working';
  if (s === 'waiting' || s === 'waiting_for_input' || s === 'needs_input') return 'waiting';
  if (s === 'blocked' || s === 'permission' || s === 'approval') return 'blocked';
  if (s === 'idle' || s === 'ready' || s === 'tui-idle') return 'idle';
  if (s === 'done' || s === 'completed' || s === 'finished') return 'done';
  if (s === 'exited' || s === 'closed' || s === 'dead') return 'exited';
  return 'unknown';
}

export function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || p;
}

function cleanBranch(raw: string | null): string | null {
  if (!raw) return null;
  return raw.replace(/^refs\/heads\//, '');
}

export function extractRepoIdFromWorktreeId(worktreeId: string | null): string | null {
  if (!worktreeId) return null;
  const idx = worktreeId.indexOf('::');
  return idx > 0 ? worktreeId.slice(0, idx) : null;
}

export function worktreeRows(result: unknown) {
  const record = asRecord(result);
  const rows = Array.isArray(result) ? result : (record?.worktrees ?? record?.items);
  return Array.isArray(rows) ? rows : null;
}

export function worktreeLink(raw: AnyRecord, fallbackId = '') {
  const path = asString(raw.path) ?? asString(raw.worktreePath) ?? asString(raw.cwd) ?? '';
  const id =
    asString(raw.id) ?? asString(raw.worktreeId) ?? asString(raw.folderId) ?? (path || fallbackId);
  const repoId = asString(raw.repoId) ?? extractRepoIdFromWorktreeId(id);
  const branch = cleanBranch(asString(raw.branch) ?? asString(asRecord(raw.git)?.branch));
  const name =
    asString(raw.displayName) ?? asString(raw.name) ?? branch ?? (path ? basename(path) : id);
  const issueRef =
    asString(raw.linearIssue) ??
    asString(raw.linkedLinearIssue) ??
    asString(raw.issue) ??
    asString(asRecord(raw.linkedItems)?.linearIssue) ??
    (asNumber(raw.issue) !== null ? `#${raw.issue}` : null);
  return { id, repoId, name, branch, path, issueRef };
}

export function firstString(...values: unknown[]) {
  for (const value of values) {
    const text = asString(value);
    if (text !== null) return text;
  }
  return null;
}
