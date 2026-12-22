import { projectTarget } from './project-target';
import type {
  GomindAuthStatus,
  GomindTaskInfo,
  OrcaWorkspaceInfo,
  ProjectConfig,
  ProviderKind,
} from './types';

export const taskMessageLimit = 4000;
export const taskReplyLimit = 32_000;
// Only this many exchanges from the selected conversation go into an agent prompt.
export const taskChatHistoryLimit = 6;

export interface TaskChatView {
  projectId: string;
  workspaceId: string;
  viewId: string;
  scope: string;
}

export interface TaskChatRequest extends TaskChatView {
  /** A null ID explicitly starts a new conversation. */
  conversationId: string | null;
  provider: ProviderKind;
  message: string;
}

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

export interface TaskChatPending {
  jobId: string;
  conversationId: string | null;
  question: string;
  provider: ProviderKind;
  startedAtMs: number;
  gomindMcp?: boolean;
}

export type TaskChatHistoryResult =
  | {
      ok: true;
      conversations: TaskChatConversation[];
      pending?: TaskChatPending | null;
      sessionOnly: boolean;
    }
  | { ok: false; code: 'changed' | 'unavailable' | 'unsupported' | 'corrupt' };

export type TaskChatResult =
  | { ok: true; conversation: TaskChatConversation; sessionOnly: boolean }
  | {
      ok: false;
      code: 'invalid' | 'changed' | 'account' | 'checkout' | 'busy' | 'failed' | 'full' | 'long';
    };

export interface TaskChatUpdateEvent {
  scope: string;
  conversations: TaskChatConversation[];
  pending: TaskChatPending | null;
  sessionOnly: boolean;
  error?: Extract<TaskChatResult, { ok: false }>['code'];
}

// Live requests bind to the settings revision and sign-in. History survives
// reauthentication and settings edits as long as the owner and target match.
export function taskChatScope(
  project: ProjectConfig,
  workspace: OrcaWorkspaceInfo,
  task: GomindTaskInfo,
  collection: string,
  auth: GomindAuthStatus,
  sharedOwner?: string | null,
  lifetime: 'view' | 'history' = 'view'
) {
  return JSON.stringify([
    lifetime === 'view' ? [project.updatedAt, auth.clientId] : projectTarget(project),
    project.id,
    project.createdAt,
    workspace.id,
    workspace.repoId,
    workspace.path,
    workspace.branch,
    workspace.kind,
    auth.mcpUrl,
    auth.user?.id,
    auth.user?.orgId,
    sharedOwner,
    collection,
    task.id,
    task.subject,
  ]);
}
