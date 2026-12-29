import type { AutopilotEnvEntry, AutopilotEnvWriteEntry } from '../../shared/autopilot';

export interface EnvDraft {
  key: string;
  name: string;
  value: string;
  secret: boolean;
  keepExisting: boolean;
  wasSecret: boolean;
}

export function makeEnvDraft(name = '', secret = false): EnvDraft {
  return {
    key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    value: '',
    secret,
    keepExisting: false,
    wasSecret: false,
  };
}

export function snapshotToEnvDrafts(entries: AutopilotEnvEntry[]): EnvDraft[] {
  return entries.map((entry, idx) => ({
    key: `saved-${idx}-${entry.name}`,
    name: entry.name,
    value: entry.secret ? '' : (entry.value ?? ''),
    secret: entry.secret,
    keepExisting: entry.secret && entry.hasValue,
    wasSecret: entry.secret && entry.hasValue,
  }));
}

export function envDraftsToWriteEntries(drafts: EnvDraft[]): AutopilotEnvWriteEntry[] {
  return drafts
    .filter((row) => row.name.trim() !== '' || row.value !== '' || row.keepExisting)
    .map((row) => ({
      name: row.name.trim(),
      secret: row.secret,
      ...(row.keepExisting ? { keepExisting: true } : { value: row.value }),
    }));
}
