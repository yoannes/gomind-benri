import type { ProviderKind } from './types';

export const taskMessageLimit = 4000;
export const taskReplyLimit = 32_000;
// Only this many exchanges from the selected conversation go into an agent prompt.
export const taskChatHistoryLimit = 6;

export interface TaskChatTurn {
  id: string;
  question: string;
  provider: ProviderKind;
  reply: string;
}

export interface TaskChatConversation {
  id: string;
  updatedAtMs: number;
  turns: TaskChatTurn[];
}
