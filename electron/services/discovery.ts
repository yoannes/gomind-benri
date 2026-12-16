import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OrcaSavedEnvironment, SshConfigHost } from '../../src/shared/types';
import { execLocal } from './ssh';

export function parseSshConfigAliases(content: string): {
  aliases: string[];
  includes: string[];
} {
  const aliases = new Set<string>();
  const includes: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const match = line.match(/^([A-Za-z]+)\s+(.+)$/);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const tokens = match[2].trim().split(/\s+/).filter(Boolean);
    if (directive === 'include') includes.push(...tokens);
    if (directive !== 'host') continue;
    for (const token of tokens) {
      // Skip wildcard and negated patterns.
      if (!/[*?]|^!/.test(token)) aliases.add(token);
    }
  }

  return { aliases: Array.from(aliases), includes };
}

export function parseSshConfigOutput(
  alias: string,
  stdout: string,
  checkFileExists: (p: string) => boolean = (p) => fs.existsSync(p)
): SshConfigHost {
  let hostName = alias;
  let user: string | null = null;
  let port: number | null = null;
  const identityFiles: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^([^ ]+) +(.+)$/);
    if (!match) continue;
    const value = match[2].trim();
    switch (match[1].toLowerCase()) {
      case 'hostname':
        hostName = value;
        break;
      case 'user':
        user = value;
        break;
      case 'identityfile':
        identityFiles.push(value);
        break;
      case 'port': {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed > 0) port = parsed;
        break;
      }
    }
  }

  const homeDir = os.homedir();
  const expandTilde = (p: string) => (p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p);

  // `ssh -G` emits default identity paths (~/.ssh/id_rsa etc.) even if absent; pick the first existing one
  const existingIdentity = identityFiles.find((f) => checkFileExists(expandTilde(f))) ?? null;

  return {
    alias,
    hostName,
    user,
    port,
    identityFile: existingIdentity,
  };
}

function sshIncludeFiles(inc: string, sshDir: string): string[] {
  const expanded = inc.startsWith('~/')
    ? path.join(os.homedir(), inc.slice(2))
    : path.isAbsolute(inc)
      ? inc
      : path.join(sshDir, inc);
  if (!expanded.includes('*')) return [expanded];
  const dir = path.dirname(expanded);
  const pattern = path.basename(expanded);
  const regex = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`
  );

  try {
    return fs
      .readdirSync(dir)
      .filter((entry) => regex.test(entry))
      .map((entry) => path.join(dir, entry));
  } catch {
    return [];
  }
}

function collectSshAliasesFromFile(filePath: string, visited: Set<string>): string[] {
  const resolved = path.resolve(filePath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) return [];
  visited.add(resolved);

  let content = '';
  try {
    content = fs.readFileSync(resolved, 'utf8');
  } catch {
    return [];
  }

  const { aliases, includes } = parseSshConfigAliases(content);
  const all = new Set(aliases);
  const sshDir = path.join(os.homedir(), '.ssh');

  for (const included of includes.flatMap((inc) => sshIncludeFiles(inc, sshDir))) {
    for (const alias of collectSshAliasesFromFile(included, visited)) all.add(alias);
  }

  return Array.from(all);
}

export async function listSshConfigHosts(): Promise<{
  hosts: SshConfigHost[];
  error: string | null;
}> {
  const configPath = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(configPath)) {
    return { hosts: [], error: null };
  }

  try {
    const aliases = collectSshAliasesFromFile(configPath, new Set());
    const resolved = await Promise.all(
      aliases.map(async (alias): Promise<SshConfigHost> => {
        const res = await execLocal('ssh', ['-G', alias], 5000);
        if (!res.ok) {
          return { alias, hostName: alias, user: null, port: null, identityFile: null };
        }
        return parseSshConfigOutput(alias, res.stdout);
      })
    );

    resolved.sort((a, b) => a.alias.localeCompare(b.alias));
    return { hosts: resolved, error: null };
  } catch (err) {
    return {
      hosts: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function environmentRows(parsed: Record<string, unknown> | unknown[]): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  const result = parsed.result ?? parsed;
  if (Array.isArray(result)) return result;
  const row = result as Record<string, unknown>;
  if (Array.isArray(row.environments)) return row.environments;
  return Array.isArray(row.items) ? row.items : [];
}

function savedEnvironment(item: unknown): OrcaSavedEnvironment | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const firstText = (...values: unknown[]) =>
    values.find((v): v is string => typeof v === 'string' && !!v) ?? null;
  const id = firstText(rec.id, rec.environmentId, rec.name);
  if (!id) return null;
  return {
    id,
    name: firstText(rec.name) ?? id,
    address: firstText(rec.address, rec.url, rec.host),
  };
}

export function parseOrcaEnvironmentsJson(raw: string): {
  environments: OrcaSavedEnvironment[];
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { environments: [], error: null };

  const start = trimmed.indexOf('{');
  const arrStart = trimmed.indexOf('[');
  const jsonStart =
    start !== -1 && arrStart !== -1 ? Math.min(start, arrStart) : Math.max(start, arrStart);
  if (jsonStart === -1) {
    return { environments: [], error: trimmed.slice(0, 200) };
  }

  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown> | unknown[];
    if (!Array.isArray(parsed) && parsed && typeof parsed.ok === 'boolean' && !parsed.ok) {
      const errObj = parsed.error as Record<string, unknown> | undefined;
      const msg =
        (typeof errObj?.message === 'string' ? errObj.message : null) ??
        'Failed to list Orca environments';
      return { environments: [], error: msg };
    }

    const environments = environmentRows(parsed)
      .map(savedEnvironment)
      .filter((e): e is OrcaSavedEnvironment => e !== null);
    return { environments, error: null };
  } catch (err) {
    return {
      environments: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listOrcaEnvironments(): Promise<{
  environments: OrcaSavedEnvironment[];
  error: string | null;
}> {
  const res = await execLocal('orca', ['environment', 'list', '--json'], 8000);
  if (!res.ok && !res.stdout) {
    return { environments: [], error: res.error ?? 'Orca CLI not available' };
  }
  return parseOrcaEnvironmentsJson(res.stdout || res.stderr);
}
