import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { projectTarget } from '../../src/shared/project-target';
import type {
  ContainerInfo,
  ContainerRuntimeStatus,
  GomindTaskInfo,
  HostMetrics,
  ProjectConfig,
  ProjectSnapshot,
  ProjectTasksSnapshot,
  WorkspaceInfo,
} from '../../src/shared/types';

const CACHE_VERSION = 1;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const DEBOUNCE_MS = 1_500;

type CacheKind = 'snapshot' | 'tasks';
type FileKey = `${string}:${CacheKind}`;

interface CacheEnvelope {
  version: number;
  projectId: string;
  scopeHash: string;
  data: unknown;
}

type ReadOutcome =
  | { status: 'ok'; envelope: CacheEnvelope }
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'unsupported' };

interface PendingWrite {
  filePath: string;
  text: string;
  gen: number;
  timer: NodeJS.Timeout | null;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function projectSnapshotScopeKey(
  project: ProjectConfig,
  ownerUserId: string | null
): string {
  return JSON.stringify([projectTarget(project), ownerUserId ?? '']);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isContainerRuntime(value: unknown): value is ContainerRuntimeStatus {
  if (!isRecord(value)) return false;
  const runtime = value.runtime;
  return (
    typeof value.available === 'boolean' &&
    (runtime === null || runtime === 'docker' || runtime === 'podman') &&
    (value.error === null || typeof value.error === 'string')
  );
}

function isHostMetrics(value: unknown): value is HostMetrics {
  return isRecord(value) && typeof value.hostname === 'string' && typeof value.os === 'string';
}

function isContainerInfo(value: unknown): value is ContainerInfo {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string';
}

function isWorkspaceInfo(value: unknown): value is WorkspaceInfo {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.path === 'string' &&
    Array.isArray(value.terminals) &&
    Array.isArray(value.agents) &&
    Array.isArray(value.ports) &&
    isStringArray(value.linkedContainerIds)
  );
}

function isTaskInfo(value: unknown): value is GomindTaskInfo {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.subject === 'string' &&
    typeof value.title === 'string'
  );
}

function hasValidProjectFields(raw: Record<string, unknown>, projectId: string): boolean {
  if (raw.projectId !== projectId || typeof raw.fetchedAt !== 'string') return false;
  if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs)) return false;
  if (!isContainerRuntime(raw.containerRuntime)) return false;
  if (raw.host !== null && !isHostMetrics(raw.host)) return false;
  if (!Array.isArray(raw.containers) || !raw.containers.every(isContainerInfo)) return false;
  if (raw.projectContainerIds !== null && !isStringArray(raw.projectContainerIds)) return false;
  return Array.isArray(raw.workspaces) && raw.workspaces.every(isWorkspaceInfo);
}

function hasValidProjectCollections(raw: Record<string, unknown>): boolean {
  if (!Array.isArray(raw.orphanTerminals) || !Array.isArray(raw.allPorts)) return false;
  if (!isStringArray(raw.warnings)) return false;
  if (raw.autopilotRuns !== undefined && !Array.isArray(raw.autopilotRuns)) return false;
  if (raw.projectChats !== undefined && !Array.isArray(raw.projectChats)) return false;
  if (
    raw.gitWorktrees !== undefined &&
    (!isRecord(raw.gitWorktrees) ||
      (raw.gitWorktrees.error !== null && typeof raw.gitWorktrees.error !== 'string'))
  ) {
    return false;
  }
  return true;
}

function isCachedProjectSnapshot(raw: unknown, projectId: string): raw is ProjectSnapshot {
  return isRecord(raw) && hasValidProjectFields(raw, projectId) && hasValidProjectCollections(raw);
}

function parseCachedProjectSnapshot(raw: unknown, projectId: string): ProjectSnapshot | null {
  if (!isCachedProjectSnapshot(raw, projectId)) return null;
  return {
    ...raw,
    projectId,
    connected: false,
    stale: true,
    connectionError: null,
    overallHealth: 'loading',
    relay: null,
  };
}

function isCachedTasksSnapshot(raw: unknown, projectId: string): raw is ProjectTasksSnapshot {
  if (!isRecord(raw)) return false;
  if (raw.projectId !== projectId || raw.configured !== true) return false;
  if (typeof raw.fetchedAt !== 'string' || !raw.fetchedAt) return false;
  if (raw.collection !== null && typeof raw.collection !== 'string') return false;
  if (!isRecord(raw.config) || !Array.isArray(raw.tasks) || !raw.tasks.every(isTaskInfo)) {
    return false;
  }
  return (
    raw.parentReferences === undefined ||
    (Array.isArray(raw.parentReferences) && raw.parentReferences.every(isTaskInfo))
  );
}

function parseCachedTasksSnapshot(raw: unknown, projectId: string): ProjectTasksSnapshot | null {
  if (!isCachedTasksSnapshot(raw, projectId)) return null;
  return {
    ...raw,
    projectId,
    syncing: false,
    stale: true,
    error: null,
  };
}

function sanitizeProjectForDisk(snapshot: ProjectSnapshot): ProjectSnapshot {
  return {
    ...snapshot,
    connected: false,
    stale: true,
    connectionError: null,
    overallHealth: 'loading',
    relay: null,
  };
}

function sanitizeTasksForDisk(snapshot: ProjectTasksSnapshot): ProjectTasksSnapshot {
  return {
    ...snapshot,
    syncing: false,
    stale: true,
    error: null,
  };
}

function readEnvelopeFile(filePath: string): ReadOutcome {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    return { status: 'corrupt' };
  }
  if (!stat) return { status: 'missing' };
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CACHE_BYTES) {
    return { status: 'corrupt' };
  }
  let rawText: string;
  try {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const openStat = fs.fstatSync(fd);
      if (!openStat.isFile() || openStat.size > MAX_CACHE_BYTES) return { status: 'corrupt' };
      const buf = Buffer.alloc(openStat.size);
      const bytesRead = fs.readSync(fd, buf, 0, openStat.size, 0);
      if (bytesRead !== openStat.size) return { status: 'corrupt' };
      rawText = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { status: 'corrupt' };
  }
  return decodeEnvelope(rawText);
}

function decodeEnvelope(rawText: string): ReadOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: 'corrupt' };
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'number') return { status: 'corrupt' };
  if (parsed.version !== CACHE_VERSION) return { status: 'unsupported' };
  if (
    typeof parsed.projectId !== 'string' ||
    typeof parsed.scopeHash !== 'string' ||
    !('data' in parsed)
  ) {
    return { status: 'corrupt' };
  }
  return {
    status: 'ok',
    envelope: {
      version: parsed.version,
      projectId: parsed.projectId,
      scopeHash: parsed.scopeHash,
      data: parsed.data,
    },
  };
}

function writeAtomicSync(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

async function writeAtomicAsync(filePath: string, text: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(tmp, filePath);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Lightweight local disk cache for last known project and task snapshots. */
export class SnapshotCache {
  private readonly directory: string;
  private readonly debounceMs: number;
  private readonly pending = new Map<FileKey, PendingWrite>();
  private readonly writing = new Map<FileKey, Promise<void>>();
  private readonly generations = new Map<FileKey, number>();
  private readonly lastWritten = new Map<FileKey, string>();
  private readonly unsupported = new Set<FileKey>();

  constructor(storageDir: string, debounceMs = DEBOUNCE_MS) {
    this.directory = path.join(storageDir, 'snapshot-cache');
    this.debounceMs = Math.max(0, debounceMs);
  }

  private fileKey(projectId: string, kind: CacheKind): FileKey {
    return `${sha256Hex(projectId)}:${kind}`;
  }

  private filePath(projectId: string, kind: CacheKind): string {
    return path.join(this.directory, `${sha256Hex(projectId)}.${kind}.json`);
  }

  loadProjectSnapshot(projectId: string, scopeKey: string): ProjectSnapshot | null {
    const data = this.loadEntry(projectId, 'snapshot', scopeKey);
    return data ? parseCachedProjectSnapshot(data, projectId) : null;
  }

  loadTasksSnapshot(projectId: string, scopeKey: string): ProjectTasksSnapshot | null {
    const data = this.loadEntry(projectId, 'tasks', scopeKey);
    return data ? parseCachedTasksSnapshot(data, projectId) : null;
  }

  saveProjectSnapshot(projectId: string, scopeKey: string, snapshot: ProjectSnapshot): void {
    if (!snapshot.connected || snapshot.stale) return;
    this.scheduleWrite(projectId, 'snapshot', scopeKey, sanitizeProjectForDisk(snapshot));
  }

  saveTasksSnapshot(projectId: string, scopeKey: string, snapshot: ProjectTasksSnapshot): void {
    if (!snapshot.configured || !snapshot.fetchedAt || snapshot.error || snapshot.syncing) return;
    if (snapshot.stale) return;
    this.scheduleWrite(projectId, 'tasks', scopeKey, sanitizeTasksForDisk(snapshot));
  }

  deleteProjectSnapshot(projectId: string): void {
    this.deleteEntry(projectId, 'snapshot');
  }

  deleteTasksSnapshot(projectId: string): void {
    this.deleteEntry(projectId, 'tasks');
  }

  deleteProject(projectId: string): void {
    this.deleteEntry(projectId, 'snapshot');
    this.deleteEntry(projectId, 'tasks');
  }

  prune(activeProjectIds: Iterable<string>): void {
    const activeHashes = new Set<string>();
    for (const id of activeProjectIds) activeHashes.add(sha256Hex(id));
    let entries: string[];
    try {
      entries = fs.readdirSync(this.directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      const match = /^([a-f0-9]{64})\.(snapshot|tasks)\.json$/.exec(entry);
      if (!match || activeHashes.has(match[1])) continue;
      const key: FileKey = `${match[1]}:${match[2] as CacheKind}`;
      this.cancelPending(key);
      this.lastWritten.delete(key);
      this.unsupported.delete(key);
      try {
        fs.rmSync(path.join(this.directory, entry), { force: true });
      } catch {
        // Best-effort cleanup of stale cache files.
      }
    }
  }

  flush(): void {
    for (const [key, entry] of [...this.pending.entries()]) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(key);
      if (
        this.generations.get(key) !== entry.gen ||
        this.unsupported.has(key) ||
        this.lastWritten.get(key) === entry.text
      ) {
        continue;
      }
      try {
        writeAtomicSync(entry.filePath, entry.text);
        this.lastWritten.set(key, entry.text);
      } catch {
        // Best-effort cache write on shutdown.
      }
    }
  }

  private loadEntry(projectId: string, kind: CacheKind, scopeKey: string): unknown | null {
    const key = this.fileKey(projectId, kind);
    const outcome = readEnvelopeFile(this.filePath(projectId, kind));
    if (outcome.status === 'unsupported') {
      this.unsupported.add(key);
      return null;
    }
    if (outcome.status !== 'ok') return null;
    const { envelope } = outcome;
    if (envelope.projectId !== projectId || envelope.scopeHash !== sha256Hex(scopeKey)) {
      return null;
    }
    return envelope.data;
  }

  private bumpGeneration(key: FileKey): number {
    const next = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, next);
    return next;
  }

  private scheduleWrite(projectId: string, kind: CacheKind, scopeKey: string, data: unknown): void {
    const key = this.fileKey(projectId, kind);
    if (this.unsupported.has(key)) return;
    const text = JSON.stringify({
      version: CACHE_VERSION,
      projectId,
      scopeHash: sha256Hex(scopeKey),
      data,
    });
    if (Buffer.byteLength(text, 'utf8') > MAX_CACHE_BYTES) return;
    if (this.lastWritten.get(key) === text && !this.pending.has(key)) return;

    const filePath = this.filePath(projectId, kind);
    const existing = this.pending.get(key);
    if (existing?.timer) clearTimeout(existing.timer);

    const gen = this.bumpGeneration(key);
    const entry: PendingWrite = { filePath, text, gen, timer: null };
    entry.timer = setTimeout(() => {
      if (this.pending.get(key) === entry) {
        this.pending.delete(key);
        void this.commitAsync(key, filePath, text, gen);
      }
    }, this.debounceMs);
    this.pending.set(key, entry);
  }

  private async commitAsync(
    key: FileKey,
    filePath: string,
    text: string,
    gen: number
  ): Promise<void> {
    const previous = this.writing.get(key);
    const run = (async () => {
      if (previous) await previous.catch(() => {});
      if (this.generations.get(key) !== gen || this.unsupported.has(key)) return;
      if (this.lastWritten.get(key) === text) return;
      try {
        await writeAtomicAsync(filePath, text);
        if (this.generations.get(key) === gen) this.lastWritten.set(key, text);
      } catch {
        // Optional cache writes must never disrupt live updates.
      }
    })();
    this.writing.set(key, run);
    try {
      await run;
    } finally {
      if (this.writing.get(key) === run) this.writing.delete(key);
    }
  }

  private cancelPending(key: FileKey): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(key);
  }

  private deleteEntry(projectId: string, kind: CacheKind): void {
    const key = this.fileKey(projectId, kind);
    this.cancelPending(key);
    const gen = this.bumpGeneration(key);
    this.lastWritten.delete(key);
    this.unsupported.delete(key);
    const filePath = this.filePath(projectId, kind);
    const inFlight = this.writing.get(key);
    const removeFile = () => {
      if (this.generations.get(key) !== gen) return;
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore missing/unremovable cache files.
      }
    };
    if (inFlight) {
      void inFlight.finally(removeFile);
      return;
    }
    removeFile();
  }
}
