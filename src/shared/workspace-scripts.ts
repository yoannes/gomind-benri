import YAML from 'yaml';
import type { WorkspaceScriptsConfig } from './types';

const MAX_SCRIPT_BYTES = 32 * 1024;

export class WorkspaceScriptsError extends Error {}

function parseHookScript(raw: unknown, key: 'setup' | 'archive'): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new WorkspaceScriptsError(`workspaceCreate.${key} must be a string or null.`);
  }
  if (raw.includes('\0')) {
    throw new WorkspaceScriptsError(`workspaceCreate.${key} cannot contain NUL bytes.`);
  }
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return null;
  if (new TextEncoder().encode(normalized).byteLength > MAX_SCRIPT_BYTES) {
    throw new WorkspaceScriptsError(`workspaceCreate.${key} exceeds the 32 KB limit.`);
  }
  return normalized;
}

export function parseWorkspaceCreateScripts(
  create: Record<string, unknown>
): WorkspaceScriptsConfig {
  return {
    setup: parseHookScript(create.setup, 'setup'),
    archive: parseHookScript(create.archive, 'archive'),
  };
}

export type WorkspaceScriptsParseResult =
  { ok: true; scripts: WorkspaceScriptsConfig; runSetup: boolean } | { ok: false; error: string };

function parseCreateObject(rawCreate: unknown): {
  scripts: WorkspaceScriptsConfig;
  runSetup: boolean;
} {
  if (rawCreate === undefined || rawCreate === null) {
    return { scripts: { setup: null, archive: null }, runSetup: true };
  }
  if (typeof rawCreate !== 'object' || Array.isArray(rawCreate)) {
    throw new WorkspaceScriptsError('workspaceCreate must be a YAML object.');
  }
  const create = rawCreate as Record<string, unknown>;
  const flag = create.runSetup;
  if (flag !== undefined && typeof flag !== 'boolean') {
    throw new WorkspaceScriptsError('workspaceCreate.runSetup must be true or false.');
  }
  return {
    scripts: parseWorkspaceCreateScripts(create),
    runSetup: flag !== false,
  };
}

/**
 * Parse `workspaceCreate.setup`, `workspaceCreate.archive`, and
 * `workspaceCreate.runSetup` from any `benri.yaml`, including repositories
 * without a `gomind:` section.
 */
export function parseWorkspaceScriptsFromYaml(
  rawYaml: string | null | undefined
): WorkspaceScriptsParseResult {
  const trimmed = rawYaml?.trim() ?? '';
  if (!trimmed) {
    return { ok: true, scripts: { setup: null, archive: null }, runSetup: true };
  }
  let doc: unknown;
  try {
    doc = YAML.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid benri.yaml syntax: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: 'benri.yaml must be a YAML object.' };
  }
  const root = doc as Record<string, unknown>;
  try {
    return {
      ok: true,
      ...parseCreateObject(root.workspaceCreate),
    };
  } catch (err) {
    if (err instanceof WorkspaceScriptsError) {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}
