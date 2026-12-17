import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { blockedCommand } from './command';
import { policyReason, protection } from './lint-policy';

const readTools = new Set(['read', 'read_file', 'grep', 'glob', 'ls', 'find', 'list_directory']);
const fileField =
  /^(?:paths?|files?|filepath|filename|notebookpath|source|destination|from|to|src|dst|target|rename|oldpath|newpath|targetfile)$/;

// A new file may be inside a symlinked directory. Resolve its nearest existing parent.
function physicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = dirname(path);
    if (path === parent) throw error;
    return join(physicalPath(parent), basename(path));
  }
}

function locked(raw: string, cwd: string) {
  const path = resolve(
    cwd,
    raw
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .replaceAll('\\', '/')
  );
  return protection(path) || protection(physicalPath(path));
}

function patchTargets(text: string, cwd: string) {
  const headers =
    /^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |MV |(?:---|\+\+\+) )(.*)$|^\[([^\]#]+)#[\da-f]+\]$/gim;
  for (const match of text.matchAll(headers)) {
    if (locked(match[1] ?? match[2], cwd)) return policyReason;
  }
}

function inspectField(key: string, value: string, cwd: string, patch: boolean) {
  if (fileField.test(key) && locked(value, cwd)) return policyReason;
  if (/^(?:input|patch|patchtext)$/.test(key) || (patch && key === 'command')) {
    return patchTargets(value, cwd);
  }
  if (/^(?:command|cmd|code|chars)$/.test(key)) {
    return blockedCommand(value, cwd, key === 'code');
  }
}

function inspect(value: unknown, cwd: string, patch: boolean, key = ''): string | undefined {
  if (typeof value === 'string') return inspectField(key, value, cwd, patch);
  if (!value || typeof value !== 'object') return;
  const list = Array.isArray(value);
  if (list && (key === 'command' || key === 'cmd'))
    return blockedCommand(value.join(' '), cwd, false);
  for (const [field, item] of Object.entries(value)) {
    const child = list ? key : field.replaceAll('_', '').toLowerCase();
    const denial = inspect(item, cwd, patch, child);
    if (denial) return denial;
  }
}

export function guard(tool: string, input: unknown, cwd: string) {
  try {
    const name = tool.toLowerCase();
    if (readTools.has(name)) return;
    const patch = name === 'apply_patch';
    if (patch && typeof input === 'string' && input.startsWith('***'))
      return patchTargets(input, cwd);
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    if (!data || typeof data !== 'object') throw new Error('Missing tool input');
    const directory = data.workdir ?? data.working_directory ?? data.cwd ?? '.';
    return inspect(data, resolve(cwd, directory), patch);
  } catch {
    return 'Cannot verify this tool request. Check the tool input and target path.';
  }
}

function decision() {
  try {
    const event = JSON.parse(readFileSync(0, 'utf8'));
    if (!event.tool_name || !('tool_input' in event)) throw new Error('Missing tool event');
    return guard(event.tool_name, event.tool_input, event.cwd ?? process.cwd());
  } catch {
    return 'Cannot verify this tool event. Check the hook configuration.';
  }
}

function response(runtime: string, denial?: string) {
  if (runtime === 'cursor') {
    if (!denial) return { permission: 'allow' };
    const result: Record<string, string> = { permission: 'deny' };
    result.user_message = denial;
    result.agent_message = denial;
    return result;
  }
  if (runtime !== 'codex' && runtime !== 'claude') {
    throw new Error('Expected codex, claude or cursor');
  }
  // An empty response leaves all other permission checks in force.
  if (!denial) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denial,
    },
  };
}

if (import.meta.main) {
  process.stdout.write(JSON.stringify(response(process.argv[2], decision())));
}
