import type { JSONContent } from '@tiptap/react';
import type { AgentMessageResult, AgentTranscriptEntry } from '../../shared/types';

interface Outgoing {
  id: string;
  queueId?: string;
  text: string;
  draftDoc?: JSONContent;
  status: 'sending' | 'queued' | 'accepted';
  /** Number of identical earlier user messages in the rolling transcript. */
  seen: number;
}

export interface ChatDraft {
  text: string;
  doc?: JSONContent;
  sending?: string;
  error?: string;
  outgoing: Outgoing[];
}

export type ChatAction =
  | { type: 'edit'; text: string; doc?: JSONContent }
  | { type: 'send'; id: string; text: string; entries: AgentTranscriptEntry[] }
  | { type: 'receipt'; id: string; result: AgentMessageResult }
  | { type: 'transcript'; entries: AgentTranscriptEntry[] }
  | { type: 'dismiss'; id: string };

export const emptyDraft: ChatDraft = { text: '', outgoing: [] };

function normalized(text: string) {
  return text.replaceAll('\r\n', '\n').trim();
}

// Match local receipts once when the snapshot arrives. A later send of the
// same text is a new message and must not replace an earlier queued message.
export function queuedReceipts(draft: ChatDraft, queued: string[]) {
  const counts = new Map<string, number>();
  for (const text of queued) {
    const key = normalized(text);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set(
    draft.outgoing.flatMap(({ id, text }) => {
      const key = normalized(text);
      const count = counts.get(key);
      if (!count) return [];
      counts.set(key, count - 1);
      return [id];
    })
  );
}

function userCounts(entries: AgentTranscriptEntry[]) {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text) continue;
    const key = normalized(entry.text);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

// Steering can deliver identical prompts out of order. Use Benri's queue ID
// when available and count text echoes for Orca, older workers and early echoes.
function reconcile(draft: ChatDraft, entries: AgentTranscriptEntry[]): ChatDraft {
  if (!draft.outgoing.length) return draft;
  const delivered = new Set(
    entries.filter((entry) => entry.role === 'user').map((entry) => entry.queueId)
  );
  const counts = userCounts(entries);
  const remaining = new Map(counts);
  const outgoing = draft.outgoing.flatMap((item) => {
    if (item.queueId && !delivered.has(item.queueId)) return [item];
    const key = normalized(item.text);
    const count = remaining.get(key) ?? 0;
    if (!item.queueId && count <= item.seen) return [{ ...item, seen: counts.get(key) ?? 0 }];
    remaining.set(key, count - 1);
    return [];
  });
  return { ...draft, outgoing };
}

export function updateDraft(draft: ChatDraft, action: ChatAction): ChatDraft {
  switch (action.type) {
    case 'edit':
      return { ...draft, text: action.text, doc: action.doc, error: undefined };
    case 'send': {
      const { id, text, entries } = action;
      return {
        text: '',
        doc: undefined,
        sending: id,
        outgoing: [
          ...draft.outgoing,
          {
            id,
            text,
            draftDoc: draft.doc,
            status: 'sending',
            seen: userCounts(entries).get(normalized(text)) ?? 0,
          },
        ],
      };
    }
    case 'receipt': {
      const { id, result } = action;
      if (draft.sending !== id) return draft;
      const sent = draft.outgoing.find((item) => item.id === id);
      if (!sent) return { ...draft, sending: undefined };
      if (!result.ok) {
        return {
          text: sent.text,
          doc: sent.draftDoc,
          error: result.error,
          outgoing: draft.outgoing.filter((item) => item.id !== id),
        };
      }
      return {
        text: '',
        doc: undefined,
        outgoing: draft.outgoing.map((item) =>
          item.id === id
            ? { ...item, status: result.queued ? 'queued' : 'accepted', queueId: result.queueId }
            : item
        ),
      };
    }
    case 'transcript':
      return reconcile(draft, action.entries);
    case 'dismiss':
      return { ...draft, outgoing: draft.outgoing.filter((item) => item.id !== action.id) };
  }
}
