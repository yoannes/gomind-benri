import type { AgentTranscriptEntry, McpServerStatus } from '../../shared/types';

export const MCP_COMMAND = '/mcp';

export interface McpStatusEvents {
  entryCount: number;
  latest: { index: number; servers: McpServerStatus[] } | null;
  command: { index: number; replied: boolean } | null;
}

// Older relays include the command and its text reply alongside the structured
// status event. Keep the status available to the panel when opening saved chats.
export function splitMcpHistory(entries: AgentTranscriptEntry[]) {
  const history: AgentTranscriptEntry[] = [];
  const status: McpStatusEvents = { entryCount: entries.length, latest: null, command: null };
  let command: McpStatusEvents['command'] = null;
  let lastPrompt = -1;
  for (const [index, entry] of entries.entries()) {
    const user = entry.kind === 'message' && entry.role === 'user';
    if (user) {
      lastPrompt = index;
      command = null;
    }
    if (user && entry.text?.trim() === MCP_COMMAND) {
      command = { index, replied: false };
      status.command = command;
      continue;
    }
    if (entry.kind === 'mcp') {
      if (entry.servers) status.latest = { index, servers: entry.servers };
      command = null;
      continue;
    }
    if (command && entry.kind === 'message' && !entry.pending) {
      command.replied ||= Boolean(entry.text);
      continue;
    }
    history.push(entry);
  }
  return { history, status, mcpTurn: lastPrompt === status.command?.index };
}
