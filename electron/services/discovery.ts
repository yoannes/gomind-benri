import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SshConfigHost } from '../../src/shared/types';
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
