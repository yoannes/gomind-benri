import { hasControlCharacters } from './control-characters';

export const githubOperations = ['fetch', 'push', 'create_pull_request'] as const;
type Operation = (typeof githubOperations)[number];

interface GitHubAgent {
  session: string;
  turn: string;
  approved: boolean;
}

export interface GitHubStatus {
  state: 'connected' | 'pending' | 'disconnected' | 'revoking' | 'mismatch';
  admin: boolean;
  repository: string;
  operations: Operation[];
  id: string;
  branch?: string;
  commit?: string;
  agents: GitHubAgent[];
}

export type GitHubResult<T = { number?: number }> =
  | { ok: true; data: T }
  | { ok: false; code: string; error: string };

export type GitHubPublish = {
  branch: string;
  commit: string;
  id: string;
} & (
  | { action: 'push' }
  | { action: 'pull'; title: string; base: string }
  | { action: 'approve' | 'withdraw'; session: string; turn: string }
);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hex(value: unknown, size: number): value is string {
  return typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value);
}

function agent(value: Record<string, unknown>) {
  return (
    typeof value.session === 'string' &&
    /^benri-agent-[a-zA-Z0-9_-]{1,64}$/.test(value.session) &&
    hex(value.turn, 32)
  );
}

export function validGitHubRepository(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}\/[a-zA-Z0-9._-]{1,100}$/.test(value) &&
    !/\/\.{1,2}$/.test(value)
  );
}

function branch(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9_+][a-zA-Z0-9._+/-]{0,239}$/.test(value) &&
    value !== 'HEAD' &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    value.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.lock'))
  );
}

export function validPublish(value: unknown): value is GitHubPublish {
  if (!object(value) || !hex(value.id, 32) || !branch(value.branch) || !hex(value.commit, 40))
    return false;
  switch (value.action) {
    case 'push':
      return true;
    case 'pull':
      return (
        branch(value.base) &&
        value.base !== value.branch &&
        typeof value.title === 'string' &&
        value.title.trim().length > 0 &&
        new TextEncoder().encode(value.title).length <= 240 &&
        !hasControlCharacters(value.title)
      );
    case 'approve':
    case 'withdraw':
      return agent(value);
    default:
      return false;
  }
}

function parseAgents(raw: unknown): GitHubAgent[] | null {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const agents: GitHubAgent[] = [];
  for (const item of raw) {
    if (
      !object(item) ||
      !agent(item) ||
      typeof item.session !== 'string' ||
      typeof item.turn !== 'string' ||
      typeof item.approved !== 'boolean'
    )
      return null;
    agents.push({ session: item.session, turn: item.turn, approved: item.approved });
  }
  return agents;
}

// Rebuild the renderer projection even when an older or untrusted relay sends extra fields.
export function githubStatus(raw: unknown, workspace: boolean): GitHubStatus | null {
  if (!object(raw)) return null;
  const { state, admin, repository, operations, id } = raw;
  if (
    state !== 'connected' &&
    state !== 'pending' &&
    state !== 'disconnected' &&
    state !== 'revoking' &&
    state !== 'mismatch'
  )
    return null;
  if (
    !validGitHubRepository(repository) ||
    typeof admin !== 'boolean' ||
    typeof id !== 'string' ||
    !Array.isArray(operations)
  )
    return null;
  if (!validGrant(state, id, operations)) return null;
  const base = { admin, repository, id, operations: githubOperations.slice(0, operations.length) };
  if (!workspace || state !== 'connected') return { state, ...base, agents: [] };
  const agents = parseAgents(raw.agents);
  if (!branch(raw.branch) || !hex(raw.commit, 40) || !agents) return null;
  return { state, ...base, branch: raw.branch, commit: raw.commit, agents };
}

function validGrant(state: string, id: string, operations: unknown[]) {
  if (state === 'disconnected') return id === '' && operations.length === 0;
  return (
    hex(id, 32) &&
    operations.length > 0 &&
    operations.length <= 3 &&
    operations.every((op, i) => op === githubOperations[i])
  );
}
