import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type TaskChatConversation,
  type TaskChatPending,
  type TaskChatTurn,
  taskMessageLimit,
  taskReplyLimit,
} from '../../src/shared/task-chat';
import { PROVIDER_KINDS } from '../../src/shared/types';
import type { SecretCipher } from './gomind-auth';

// Keep the whole task archive bounded, including when it crosses IPC on open.
const maxBytes = 4 * 1024 * 1024;
const maxConversations = 100;
const maxTurns = 200;

export interface TaskChatArchive {
  key: string;
  revision: string | null;
  conversations: TaskChatConversation[];
  pending: TaskChatPending | null;
  sessionOnly: boolean;
}

export class HistoryReadError extends Error {
  readonly code: 'corrupt' | 'unsupported';

  constructor(code: HistoryReadError['code']) {
    super(code);
    this.code = code;
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function validTurn(value: unknown): value is TaskChatTurn {
  if (!value || typeof value !== 'object') return false;
  const turn = value as Partial<TaskChatTurn>;
  return (
    Object.keys(turn).length === 4 &&
    validId(turn.id) &&
    typeof turn.question === 'string' &&
    !!turn.question.trim() &&
    turn.question.length <= taskMessageLimit &&
    typeof turn.reply === 'string' &&
    !!turn.reply.trim() &&
    turn.reply.length <= taskReplyLimit + 1 &&
    PROVIDER_KINDS.some((kind) => kind === turn.provider)
  );
}

function validConversation(value: unknown): value is TaskChatConversation {
  if (!value || typeof value !== 'object') return false;
  const chat = value as Partial<TaskChatConversation>;
  return (
    Object.keys(chat).length === 3 &&
    validId(chat.id) &&
    typeof chat.updatedAtMs === 'number' &&
    Number.isSafeInteger(chat.updatedAtMs) &&
    chat.updatedAtMs > 0 &&
    chat.updatedAtMs <= 8.64e15 &&
    Array.isArray(chat.turns) &&
    chat.turns.length > 0 &&
    chat.turns.length <= maxTurns &&
    chat.turns.every(validTurn) &&
    new Set(chat.turns.map((turn) => turn.id)).size === chat.turns.length
  );
}

function validate(value: unknown): asserts value is TaskChatConversation[] {
  if (
    !Array.isArray(value) ||
    value.length > maxConversations ||
    !value.every(validConversation) ||
    new Set(value.map((chat) => chat.id)).size !== value.length
  )
    throw new HistoryReadError('corrupt');
}

function validPending(value: unknown): value is TaskChatPending {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TaskChatPending>;
  const keys = Object.keys(item);
  if (keys.length < 5 || keys.length > 6) return false;
  if (item.gomindMcp !== undefined && typeof item.gomindMcp !== 'boolean') return false;
  return (
    validId(item.jobId) &&
    (item.conversationId === null || validId(item.conversationId)) &&
    typeof item.question === 'string' &&
    !!item.question.trim() &&
    item.question.length <= taskMessageLimit &&
    PROVIDER_KINDS.some((kind) => kind === item.provider) &&
    typeof item.startedAtMs === 'number' &&
    Number.isSafeInteger(item.startedAtMs) &&
    item.startedAtMs > 0 &&
    item.startedAtMs <= 8.64e15
  );
}

function decode(plain: string, key: string) {
  if (Buffer.byteLength(plain) > maxBytes) throw new HistoryReadError('corrupt');
  let data: unknown;
  try {
    data = JSON.parse(plain);
  } catch {
    throw new HistoryReadError('corrupt');
  }
  if (!data || typeof data !== 'object' || !('version' in data))
    throw new HistoryReadError('corrupt');
  if (data.version !== 1) throw new HistoryReadError('unsupported');
  if (!('key' in data) || data.key !== key || !('conversations' in data))
    throw new HistoryReadError('corrupt');
  validate(data.conversations);
  const rawPending = 'pending' in data ? data.pending : null;
  if (rawPending !== null && rawPending !== undefined && !validPending(rawPending)) {
    throw new HistoryReadError('corrupt');
  }
  return {
    conversations: data.conversations,
    pending: rawPending ?? null,
  };
}

function revision(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || !stat.size || stat.size > 2 * maxBytes)
    throw new HistoryReadError('corrupt');
  return JSON.stringify([stat.dev, stat.ino, stat.ctimeMs, stat.size]);
}

export function capacityError(chats: TaskChatConversation[], chat?: TaskChatConversation) {
  if (chat && chat.turns.length >= maxTurns) return 'long';
  // Reserve room for a full reply, including the worst case for JSON escaping.
  const reserve = 6 * (taskMessageLimit + taskReplyLimit) + 1024;
  if (
    (!chat && chats.length >= maxConversations) ||
    Buffer.byteLength(JSON.stringify(chats)) > maxBytes - reserve
  )
    return 'full';
  return null;
}

/** Files contain only encrypted, completed exchanges. Never persist the injected task prompt. */
export class TaskChatStore {
  private readonly directory: string;
  private readonly cipher: SecretCipher;
  private readonly unsaved = new Map<string, TaskChatArchive>();

  constructor(storageDir: string, cipher: SecretCipher) {
    this.directory = path.join(storageDir, 'task-chats');
    this.cipher = cipher;
  }

  private file(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new HistoryReadError('corrupt');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.directory).isDirectory()) throw new HistoryReadError('corrupt');
    return path.join(this.directory, `${key}.enc`);
  }

  async load(identity: string): Promise<TaskChatArchive> {
    const key = createHash('sha256').update(identity).digest('hex');
    const unsaved = this.unsaved.get(key);
    if (unsaved) return unsaved;
    const file = this.file(key);
    const stamp = revision(file);
    if (!stamp)
      return { key, revision: null, conversations: [], pending: null, sessionOnly: false };
    const handle = await fs.promises.open(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    let encrypted: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 2 * maxBytes) throw new HistoryReadError('corrupt');
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead !== stat.size) throw new HistoryReadError('corrupt');
      encrypted = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
    const { conversations, pending } = decode(await this.cipher.decrypt(encrypted), key);
    if (revision(file) !== stamp) throw new Error('Task history changed');
    return { key, revision: stamp, conversations, pending, sessionOnly: false };
  }

  async save(
    archive: TaskChatArchive,
    conversations: TaskChatConversation[],
    current: () => boolean,
    pending: TaskChatPending | null = null
  ): Promise<TaskChatArchive | null> {
    const { key } = archive;
    const removing = conversations.length < archive.conversations.length;
    validate(conversations);
    if (pending !== null && !validPending(pending)) throw new HistoryReadError('corrupt');
    const payload = pending
      ? { version: 1, key, conversations, pending }
      : { version: 1, key, conversations };
    const plain = JSON.stringify(payload);
    if (Buffer.byteLength(plain) > maxBytes) throw new Error('Task history full');
    const hasContent = conversations.length > 0 || pending !== null;
    try {
      const encrypted = hasContent ? await this.cipher.encrypt(plain) : null;
      if (hasContent && !encrypted) throw new Error('Secure storage unavailable');
      if (!current()) return null;
      const stamp = await this.replace(archive, encrypted, current);
      this.unsaved.delete(key);
      return { key, revision: stamp, conversations, pending, sessionOnly: false };
    } catch {
      if (!current() || (removing && archive.revision)) return null;
      // A successful answer should remain available through navigation even if
      // the keychain locks. Never replace the previous file with plaintext.
      const next = { ...archive, conversations, pending, sessionOnly: true };
      this.unsaved.set(key, next);
      return next;
    }
  }

  private async replace(
    archive: TaskChatArchive,
    encrypted: string | null,
    current: () => boolean
  ) {
    const file = this.file(archive.key);
    const temp = `${file}.${randomUUID()}.tmp`;
    const handle = encrypted ? await fs.promises.open(temp, 'wx', 0o600) : null;
    try {
      if (handle && encrypted) {
        try {
          await handle.writeFile(encrypted);
        } finally {
          await handle.close();
        }
      }
      // One foreground writer. Recheck identity and file after all async work.
      if (!current() || revision(file) !== archive.revision)
        throw new Error('Task history changed');
      if (handle) fs.renameSync(temp, file);
      else if (archive.revision) fs.unlinkSync(file);
      return revision(file);
    } catch (error) {
      if (handle) await fs.promises.rm(temp, { force: true });
      throw error;
    }
  }
}
