// Adapted from Bruno Delorence's Chat Panel and Thinking Trace (MIT, see THIRD_PARTY_NOTICES.md).

import type { AgentTranscriptEntry } from '../../shared/types';

export type ChatTool = { key: string; name: string; state: string };
type Message = { type: 'message' | 'update'; key: string; role: string; text: string };
type ToolGroup = { type: 'tools'; key: string; items: ChatTool[] };
type Turn = { key: string; prompt?: string; blocks: (Message | ToolGroup)[] };

function messageRole(entry: AgentTranscriptEntry) {
  if (entry.kind === 'question' || entry.kind === 'approval') return entry.kind;
  return entry.role || 'assistant';
}

function isAssistantReply(entry: AgentTranscriptEntry, role: string) {
  if (entry.kind !== 'message' || role !== 'assistant') return false;
  return !['blocked', 'waiting', 'failed', 'error', 'interrupted'].includes(entry.state ?? '');
}

// Active requests stay next to the composer. Their running tool trace adds
// no information until the agent resolves the request.
function historyEntries(entries: AgentTranscriptEntry[]) {
  const waiting = entries.some((entry) => entry.kind === 'question' && entry.pending);
  return entries.filter((entry) => {
    if (entry.pending) return false;
    return !(
      waiting &&
      entry.kind === 'tool' &&
      entry.state === 'running' &&
      entry.name === 'ask_question'
    );
  });
}

function addTool(turn: Turn, entry: AgentTranscriptEntry) {
  const previous = turn.blocks.at(-1);
  const items = previous?.type === 'tools' ? previous.items : [];
  if (!items.length) {
    turn.blocks.push({
      type: 'tools',
      key: `tools:${turn.key}:${previous?.key ?? 'start'}`,
      items,
    });
  }
  const name = entry.name || 'tool';
  items.push({
    key: `${name}:${items.length}`,
    name,
    state: entry.state || 'completed',
  });
}

function summarize(turn: Turn) {
  const updates = turn.blocks.filter((block) => block.type === 'update').length;
  const groups = turn.blocks.filter((block) => block.type === 'tools');
  const tools = groups.flatMap((group) => group.items);
  // Show a lone tool group directly. Keep its key so an open list stays
  // open when a new update or another batch arrives and adds a disclosure.
  const nested = groups.length > 1 || updates > 0;
  const keys = tools.length || updates ? [turn.key, ...groups.map((group) => group.key)] : [];
  return { ...turn, updates, tools, nested, keys };
}

export type ChatTurn = ReturnType<typeof summarize>;

export function chatTurns(entries: AgentTranscriptEntry[]) {
  // The relay can return a rolling window that starts mid-turn, without message IDs.
  // Anchor a turn to its prompt so streamed replies never reset its disclosure.
  const seen = new Map<string, number>();
  const nextKey = (prefix: string) => {
    const occurrence = seen.get(prefix) ?? 0;
    seen.set(prefix, occurrence + 1);
    return `${prefix}:${occurrence}`;
  };
  let turn: Turn = { key: 'start', blocks: [] };
  const turns = [turn];
  let latest: Message | undefined;
  for (const entry of historyEntries(entries)) {
    if (entry.kind === 'tool') {
      addTool(turn, entry);
      continue;
    }
    const role = messageRole(entry);
    const key = nextKey(`${role}:${entry.queueId || entry.text?.slice(0, 80) || ''}`);
    if (role === 'user') {
      turn = { key, prompt: entry.text || undefined, blocks: [] };
      turns.push(turn);
      latest = undefined;
      continue;
    }
    if (!entry.text?.trim()) continue;
    const message: Message = { type: 'message', key, role, text: entry.text };
    // Providers share no final-answer flag. Only a newer assistant message
    // can demote the previous one, even when tools or an interruption follow.
    if (isAssistantReply(entry, role)) {
      if (latest) latest.type = 'update';
      latest = message;
    }
    turn.blocks.push(message);
  }
  return turns.filter((item) => item.prompt || item.blocks.length).map(summarize);
}
