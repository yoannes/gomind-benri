import { hasControlCharacters } from './control-characters';

export interface SharedProfile {
  gitName: string;
  gitEmail: string;
  editor: string;
  timezone: string;
}

export interface SharedServer {
  installed: boolean;
  admin: boolean;
  permitted: boolean;
  ready: boolean;
  checkoutReady: boolean;
  members: string[];
  personalRelay: 'absent' | 'active' | 'idle' | 'unverified' | 'required';
}

export type SharedSetupResult = { ok: true; server: SharedServer } | { ok: false; error: string };

export type PersonalCleanupResult = { ok: true; removed: boolean } | { ok: false; error: string };

export interface WorkspacePresence {
  online: boolean;
  viewing: string[];
  terminals: string[];
  agents: string[];
}

export interface SharedEvent {
  id: string;
  time: number;
  workspace: string;
  member: string | null;
  action:
    | 'created'
    | 'opened'
    | 'terminal'
    | 'agent'
    | 'head'
    | 'archiving'
    | 'archived'
    | 'archiveFailed'
    | 'pushApproved'
    | 'pushCanceled'
    | 'pushed'
    | 'pushSkipped'
    | 'pushFailed'
    | 'pullRequest';
  commit: string | null;
}

export interface SharedActivity {
  member: string;
  people: Record<string, WorkspacePresence>;
  events: SharedEvent[];
  locked: string[];
}

function text(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 4096 &&
    !hasControlCharacters(value)
  );
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validSharedProfile(value: unknown): value is SharedProfile {
  if (!object(value) || Object.keys(value).length !== 4) return false;
  const { gitName, gitEmail, editor, timezone } = value;
  return (
    text(gitName) &&
    !/[<>]/.test(gitName) &&
    new TextEncoder().encode(gitName).length <= 256 &&
    text(gitEmail) &&
    /^[^<>\s@]+@[^<>\s@]+$/.test(gitEmail) &&
    new TextEncoder().encode(gitEmail).length <= 256 &&
    [editor, timezone].every((v) => typeof v === 'string' && /^[a-zA-Z0-9_./+-]{0,80}$/.test(v))
  );
}

function paths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 4096 && value.every(text);
}

function person(value: unknown): value is WorkspacePresence {
  return (
    object(value) &&
    typeof value.online === 'boolean' &&
    paths(value.viewing) &&
    paths(value.terminals) &&
    paths(value.agents)
  );
}

function event(value: unknown): value is SharedEvent {
  return (
    object(value) &&
    text(value.id) &&
    text(value.workspace) &&
    typeof value.time === 'number' &&
    value.time >= 0 &&
    value.time <= 8640000000000 &&
    (value.member === null || text(value.member)) &&
    (value.commit === null || text(value.commit)) &&
    typeof value.action === 'string' &&
    [
      'created',
      'opened',
      'agent',
      'terminal',
      'head',
      'archiving',
      'archived',
      'archiveFailed',
      'pushApproved',
      'pushCanceled',
      'pushed',
      'pushSkipped',
      'pushFailed',
      'pullRequest',
    ].includes(value.action)
  );
}

export function sharedActivity(raw: unknown): SharedActivity | null {
  if (
    !object(raw) ||
    !text(raw.member) ||
    !object(raw.people) ||
    !paths(raw.locked) ||
    !Array.isArray(raw.events) ||
    raw.events.length > 250 ||
    !raw.events.every(event)
  )
    return null;
  const people: Record<string, WorkspacePresence> = {};
  for (const [name, state] of Object.entries(raw.people)) {
    if (!text(name) || !person(state) || name === '__proto__') return null;
    people[name] = {
      online: state.online,
      viewing: state.viewing,
      terminals: state.terminals,
      agents: state.agents,
    };
  }
  return {
    member: raw.member,
    locked: raw.locked,
    people,
    events: raw.events.map(({ id, time, workspace, member, action, commit }) => ({
      id,
      time,
      workspace,
      member,
      action,
      commit,
    })),
  };
}
