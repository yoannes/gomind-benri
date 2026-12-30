import { hasControlCharacters } from './control-characters';
import type { TaskChatConversation } from './task-chat';
import type { ConnectionType, ProviderKind } from './types';

export const ASSISTANT_SETTINGS_SECTIONS = [
  'project',
  'server',
  'workspaces',
  'codeRules',
  'providers',
  'github',
  'gomind',
  'workflow',
  'relay',
] as const;

export type AssistantSettingsSection = (typeof ASSISTANT_SETTINGS_SECTIONS)[number];

export interface ProjectSettingsDraft {
  name?: string;
  connectionType?: ConnectionType;
  serverAddress?: string;
  sshUser?: string;
  sshPort?: number;
  repositoryPath?: string;
  gomindMcpUrl?: string;
  gomindCollection?: string;
}

export type AssistantAction =
  | { kind: 'open_add_project'; label: string; draft?: ProjectSettingsDraft }
  | {
      kind: 'open_project_settings';
      label: string;
      projectId?: string;
      section: AssistantSettingsSection;
    }
  | { kind: 'open_app_settings'; label: string }
  | { kind: 'open_manual'; label: string; file: string };

export interface LocalCliInstallPlan {
  supported: boolean;
  commandLabel: string;
  prereqError: string | null;
  externalUrl: string | null;
}

export interface LocalCliStatus {
  provider: ProviderKind;
  installed: boolean;
  binaryPath: string | null;
  loggedIn: boolean;
  accountLabel: string | null;
  statusText: string;
  install: LocalCliInstallPlan;
}

export interface AssistantStatusResult {
  clis: LocalCliStatus[];
  docsAvailable: boolean;
}

export interface AssistantManualDoc {
  file: string;
  title: string;
  summary: string;
}

export interface AssistantManualContent {
  file: string;
  title: string;
  markdown: string;
}

export interface AssistantViewContext {
  selectedProjectId: string | null;
  settingsOpen: boolean;
  settingsProjectId: string | null;
  settingsSection: AssistantSettingsSection | null;
}

export interface AssistantStreamEvent {
  turnId: string;
  text: string;
  tool: string | null;
}

export interface AssistantSetupEvent {
  runId: string;
  kind: 'install' | 'login';
  provider: ProviderKind;
  event: 'output' | 'completed' | 'error' | 'cancelled';
  chunk?: string;
  authUrl?: string;
  deviceCode?: string;
  needsCodeInput?: boolean;
  error?: string;
}

export type AssistantHistoryResult =
  | { ok: true; conversations: TaskChatConversation[]; sessionOnly: boolean }
  | { ok: false; code: 'corrupt' | 'unsupported' | 'unavailable' };

export interface AssistantSendRequest {
  turnId: string;
  conversationId: string | null;
  provider: ProviderKind;
  message: string;
  view: AssistantViewContext;
}

export type AssistantSendResult =
  | { ok: true; conversation: TaskChatConversation; sessionOnly: boolean }
  | {
      ok: false;
      code:
        | 'invalid'
        | 'busy'
        | 'cancelled'
        | 'unavailable'
        | 'not_installed'
        | 'not_logged_in'
        | 'failed'
        | 'full'
        | 'long';
      error: string;
    };

export type AssistantSetupResult = { ok: true; runId: string } | { ok: false; error: string };

const MAX_ACTIONS_PER_REPLY = 6;
const MAX_ACTION_JSON_BYTES = 4096;

export function isAssistantSettingsSection(value: unknown): value is AssistantSettingsSection {
  return (
    typeof value === 'string' && (ASSISTANT_SETTINGS_SECTIONS as readonly string[]).includes(value)
  );
}

/** Validates a relative Markdown doc filename inside the bundled docs directory. */
export function isSafeManualFile(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 160) return false;
  if (hasControlCharacters(value) || value.startsWith('/') || value.includes('\\')) return false;
  if (!value.endsWith('.md')) return false;
  const parts = value.split('/');
  if (parts.length > 4) return false;
  return parts.every(
    (part) =>
      part.length > 0 &&
      part !== '.' &&
      part !== '..' &&
      !part.startsWith('.') &&
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)
  );
}

function safeLine(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || hasControlCharacters(trimmed)) return undefined;
  return trimmed;
}

function safeHttpUrl(value: unknown): string | undefined {
  const url = safeLine(value, 512);
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function parsePort(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(num) || num < 1 || num > 65535) return undefined;
  return num;
}

function parseDraft(raw: unknown): ProjectSettingsDraft | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const draft: ProjectSettingsDraft = {};
  const name = safeLine(obj.name, 120);
  if (name) draft.name = name;
  if (obj.connectionType === 'ssh' || obj.connectionType === 'tailscale') {
    draft.connectionType = obj.connectionType;
  }
  const serverAddress = safeLine(obj.serverAddress, 256);
  if (serverAddress) draft.serverAddress = serverAddress;
  const sshUser = safeLine(obj.sshUser, 64);
  if (sshUser) draft.sshUser = sshUser;
  const sshPort = parsePort(obj.sshPort);
  if (sshPort) draft.sshPort = sshPort;
  const repo = safeLine(obj.repositoryPath, 512);
  if (repo?.startsWith('/')) draft.repositoryPath = repo;
  const gomindMcpUrl = safeHttpUrl(obj.gomindMcpUrl);
  if (gomindMcpUrl) draft.gomindMcpUrl = gomindMcpUrl;
  const gomindCollection = safeLine(obj.gomindCollection, 128);
  if (gomindCollection) draft.gomindCollection = gomindCollection;
  return Object.keys(draft).length > 0 ? draft : undefined;
}

function parseSingleAction(raw: string): AssistantAction | null {
  if (raw.length > MAX_ACTION_JSON_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const label = safeLine(obj.label, 80);
  if (!label) return null;

  if (obj.kind === 'open_add_project') {
    return { kind: 'open_add_project', label, draft: parseDraft(obj.draft) };
  }
  if (obj.kind === 'open_project_settings' && isAssistantSettingsSection(obj.section)) {
    const projectId = safeLine(obj.projectId, 128);
    return { kind: 'open_project_settings', label, projectId, section: obj.section };
  }
  if (obj.kind === 'open_app_settings') {
    return { kind: 'open_app_settings', label };
  }
  if (obj.kind === 'open_manual' && isSafeManualFile(obj.file)) {
    return { kind: 'open_manual', label, file: obj.file };
  }
  return null;
}

/** Extracts validated `~~~benri-action` JSON blocks from an assistant reply. */
export function parseAssistantReply(reply: string): { text: string; actions: AssistantAction[] } {
  const actions: AssistantAction[] = [];
  const text = reply.replace(
    /^~~~benri-action[ \t]*\r?\n([\s\S]*?)^~~~[ \t]*\r?$/gm,
    (_, body: string) => {
      if (actions.length < MAX_ACTIONS_PER_REPLY) {
        const action = parseSingleAction(body.trim());
        if (action) actions.push(action);
      }
      return '';
    }
  );
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), actions };
}

/** Strips ANSI CSI/OSC escape sequences so terminal output can be parsed and displayed cleanly. */
export function stripAnsiCodes(input: string): string {
  const esc = String.fromCharCode(0x1b);
  const bel = String.fromCharCode(0x07);
  const osc = new RegExp(`${esc}\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\)`, 'g');
  const csi = new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]`, 'g');
  return input.replace(osc, '').replace(csi, '');
}

/** Extracts sign-in URL, device code, and code-paste hints from CLI login output. */
export function extractAuthHints(
  provider: ProviderKind,
  raw: string
): { authUrl: string | null; deviceCode: string | null; needsCodeInput: boolean } {
  const clean = stripAnsiCodes(raw);
  const urlMatch = clean.match(/https:\/\/[^\s"'<>)\]]+/i);
  const authUrl = urlMatch ? urlMatch[0].replace(/[.,;:]+$/, '') : null;
  const codeMatch = clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
  const deviceCode = codeMatch ? codeMatch[1] : null;
  const low = clean.toLowerCase();
  const needsCodeInput =
    (provider === 'claude' && low.includes('paste code')) ||
    (provider === 'antigravity' && low.includes('authorization code'));
  return { authUrl, deviceCode, needsCodeInput };
}

function extractEmail(text: string): string | null {
  const match = text.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  return match ? match[1] : null;
}

function parseClaudeAuthJson(
  combined: string
): { loggedIn: boolean; accountLabel: string | null; statusText: string } | null {
  try {
    const parsed = JSON.parse(combined) as Record<string, unknown>;
    if (typeof parsed.loggedIn !== 'boolean') return null;
    const email = nonEmptyString(parsed.email)?.trim() ?? null;
    const method = nonEmptyString(parsed.authMethod)?.trim() ?? null;
    const label = email ?? method;
    const statusText = parsed.loggedIn
      ? email
        ? `Signed in as ${email}`
        : 'Signed in'
      : 'Not signed in';
    return { loggedIn: parsed.loggedIn, accountLabel: label, statusText };
  } catch {
    return null;
  }
}

function parseClaudeAuth(
  exitCode: number | null,
  combined: string
): { loggedIn: boolean; accountLabel: string | null; statusText: string } {
  const fromJson = parseClaudeAuthJson(combined);
  if (fromJson) return fromJson;
  const low = combined.toLowerCase();
  const signedOut =
    low.includes('not logged in') || low.includes('logged out') || low.includes('not signed in');
  const signedInHint =
    low.includes('logged in') || low.includes('signed in') || low.includes('authenticated');
  const loggedIn = exitCode === 0 && !signedOut && signedInHint;
  const email = extractEmail(combined);
  const statusText = loggedIn ? (email ? `Signed in as ${email}` : 'Signed in') : 'Not signed in';
  return { loggedIn, accountLabel: email, statusText };
}

/** Parses `claude auth status`, `codex login status`, and `agy login --status` output. */
export function parseCliAuthStatus(
  provider: ProviderKind,
  exitCode: number | null,
  stdout: string,
  stderr: string
): { loggedIn: boolean; accountLabel: string | null; statusText: string } {
  const combined = stripAnsiCodes(`${stdout}\n${stderr}`).trim();
  if (provider === 'claude') return parseClaudeAuth(exitCode, combined);
  const low = combined.toLowerCase();
  const signedOut =
    low.includes('not logged in') ||
    low.includes('not signed in') ||
    low.includes('logged out') ||
    low.includes('no credentials');
  const loggedIn =
    exitCode === 0 &&
    !signedOut &&
    (low.includes('logged in') || low.includes('signed in') || low.includes('authenticated'));
  const email = extractEmail(combined);
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim()) ?? '';
  return {
    loggedIn,
    accountLabel: email,
    statusText: loggedIn
      ? email
        ? `Signed in as ${email}`
        : firstLine.slice(0, 120) || 'Signed in'
      : 'Not signed in',
  };
}

export interface ParsedLocalStreamChunk {
  textDelta?: string;
  textSnapshot?: string;
  toolName?: string;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseClaudeContentBlocks(content: unknown[]): ParsedLocalStreamChunk | null {
  const texts: string[] = [];
  let toolName: string | undefined;
  for (const item of content) {
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      texts.push(block.text);
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      toolName = block.name;
    }
  }
  if (texts.length === 0 && !toolName) return null;
  return {
    textSnapshot: texts.length > 0 ? texts.join('') : undefined,
    toolName,
  };
}

function parseClaudeStreamObj(obj: Record<string, unknown>): ParsedLocalStreamChunk | null {
  if (obj.type === 'assistant') {
    const message = asRecord(obj.message);
    if (Array.isArray(message?.content)) return parseClaudeContentBlocks(message.content);
  }
  if (obj.type === 'result') {
    const text = nonEmptyString(obj.result);
    if (obj.is_error === true) return { error: text ?? 'Claude returned an error.' };
    if (text) return { textSnapshot: text };
  }
  if (obj.type === 'error') {
    const err = asRecord(obj.error);
    return {
      error: nonEmptyString(err?.message) ?? nonEmptyString(obj.message) ?? 'Claude error.',
    };
  }
  return null;
}

function parseCodexItem(item: Record<string, unknown>): ParsedLocalStreamChunk | null {
  if (item.type === 'agent_message') {
    const text = nonEmptyString(item.text);
    return text ? { textSnapshot: text } : null;
  }
  if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
    const name = nonEmptyString(item.tool) ?? nonEmptyString(item.name) ?? 'Read';
    return { toolName: name };
  }
  return null;
}

function parseCodexStreamObj(obj: Record<string, unknown>): ParsedLocalStreamChunk | null {
  if (obj.type === 'item.completed' || obj.type === 'item.updated' || obj.type === 'item.started') {
    const item = asRecord(obj.item);
    return item ? parseCodexItem(item) : null;
  }
  if (obj.type === 'turn.failed' || obj.type === 'error') {
    const err = asRecord(obj.error);
    return {
      error: nonEmptyString(err?.message) ?? nonEmptyString(obj.message) ?? 'Codex failed.',
    };
  }
  return null;
}

function parseAgyStepUpdate(step: Record<string, unknown>): ParsedLocalStreamChunk | null {
  const delta = nonEmptyString(step.text_delta) ?? nonEmptyString(step.delta);
  if (delta) return { textDelta: delta };
  const text = nonEmptyString(step.text) ?? nonEmptyString(step.content);
  if (text) return { textSnapshot: text };
  const tool = nonEmptyString(step.tool_name) ?? nonEmptyString(step.tool);
  return tool ? { toolName: tool } : null;
}

function parseAgyStreamObj(obj: Record<string, unknown>): ParsedLocalStreamChunk | null {
  const step = asRecord(obj.step_update);
  if (step) return parseAgyStepUpdate(step);
  if (obj.type === 'assistant' || obj.type === 'result' || obj.type === 'error') {
    return parseClaudeStreamObj(obj);
  }
  const text = nonEmptyString(obj.text) ?? nonEmptyString(obj.response);
  return text ? { textSnapshot: text } : null;
}

/** Parses one NDJSON output line emitted by local `claude`, `codex`, or `agy` CLIs. */
export function parseLocalCliStreamLine(
  provider: ProviderKind,
  line: string
): ParsedLocalStreamChunk | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const obj = asRecord(parsed);
  if (!obj) return null;
  if (provider === 'claude') return parseClaudeStreamObj(obj);
  if (provider === 'codex') return parseCodexStreamObj(obj);
  return parseAgyStreamObj(obj);
}
