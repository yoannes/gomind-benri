import { useEffect, useRef, useState } from 'react';
import type { OrcaAgentInfo, OrcaTerminalInfo, ProjectConfig } from '../shared/types';
import type { useSessionTabs } from './use-session-tabs';
import { type SessionRow, tabCloseAction } from './workspace-sessions';

export interface PendingCloseTerminal {
  projectId: string;
  terminal: OrcaTerminalInfo;
  workspaceName: string;
  /** The tab the close came from, if any. */
  row?: SessionRow;
}

export interface PendingCloseAgent {
  projectId: string;
  agent: OrcaAgentInfo;
  workspaceName: string;
  row: SessionRow;
  error: string | null;
}

type SessionTabs = ReturnType<typeof useSessionTabs>;
type CloseResult = { ok: boolean; busy?: boolean; error?: string };

/**
 * Closing a session from its tab stops it on the server, then drops the tab.
 * Terminals always confirm because Benri can't tell whether a command is
 * running. Chats confirm while the agent works; the relay checks again because
 * the snapshot can lag behind a turn that just started.
 */
export function useSessionClose(selectedProject: ProjectConfig | null, sessionTabs: SessionTabs) {
  const [pendingCloseTerminal, setPendingCloseTerminal] = useState<PendingCloseTerminal | null>(
    null
  );
  const [pendingCloseAgent, setPendingCloseAgent] = useState<PendingCloseAgent | null>(null);
  // Results arrive after later renders: read the current project and tabs,
  // and drop results for a project the user has since left.
  const current = useRef({ projectId: selectedProject?.id, sessionTabs });
  useEffect(() => {
    current.current = { projectId: selectedProject?.id, sessionTabs };
  });

  /**
   * Hides the tab before closing its session, so focus moves on and a second
   * click can't repeat the request. If the close fails, the tab comes back
   * while the project still lists its session; `reopened` says whether it did.
   */
  const closeWithTab = async (row: SessionRow | undefined, close: () => Promise<CloseResult>) => {
    if (row) sessionTabs.close(row.key);
    const res = await close().catch(
      (err: unknown): CloseResult => ({
        ok: false,
        error: err instanceof Error ? err.message : undefined,
      })
    );
    const tabs = current.current.sessionTabs;
    const reopened = !res.ok && row !== undefined && tabs.isListed(row.key);
    if (reopened) tabs.open(row);
    return { ...res, reopened };
  };

  /** Returns true when the tab closes now, false when a dialog opens instead. */
  const closeSessionTab = (row: SessionRow): boolean => {
    const projectId = selectedProject?.id;
    const action = tabCloseAction(row, sessionTabs.isListed(row.key));
    if (action.kind === 'hide' || !projectId) {
      sessionTabs.close(row.key);
      return true;
    }
    const { workspaceName } = row;
    if (action.kind === 'terminal') {
      setPendingCloseTerminal({ projectId, terminal: action.terminal, workspaceName, row });
      return false;
    }
    const { agent } = action;
    const pending: PendingCloseAgent = { projectId, agent, workspaceName, row, error: null };
    if (agent.state === 'working') {
      setPendingCloseAgent(pending);
      return false;
    }
    void closeWithTab(row, () =>
      window.benri.closeAgent(projectId, agent.sessionId ?? '', false)
    ).then((res) => {
      // A chat that left the project meanwhile has nothing left to close.
      if (!res.reopened || current.current.projectId !== projectId) return;
      setPendingCloseAgent(
        res.busy
          ? { ...pending, agent: { ...agent, state: 'working' } }
          : { ...pending, error: res.error ?? 'Could not close this chat.' }
      );
    });
    return true;
  };

  const handleConfirmCloseTerminal = async () => {
    const pending = pendingCloseTerminal;
    if (!pending || selectedProject?.id !== pending.projectId) {
      return { ok: false, error: 'No terminal selected.' };
    }
    const res = await closeWithTab(pending.row, () =>
      window.benri.closeTerminal(pending.projectId, pending.terminal.handle)
    );
    if (res.ok) {
      setPendingCloseTerminal((prev) => (prev === pending ? null : prev));
      if (!pending.row) sessionTabs.removeSession('terminal', pending.terminal.handle);
    }
    return res;
  };

  const handleConfirmCloseAgent = async () => {
    const pending = pendingCloseAgent;
    if (!pending || selectedProject?.id !== pending.projectId) {
      return { ok: false, error: 'No chat selected.' };
    }
    const res = await closeWithTab(pending.row, () =>
      window.benri.closeAgent(pending.projectId, pending.agent.sessionId ?? '', true)
    );
    if (res.ok) setPendingCloseAgent((prev) => (prev === pending ? null : prev));
    return res;
  };

  /** Hides the tab behind the open dialog and leaves its session running. */
  const closeTabOnly = (kind: 'terminal' | 'agent') => {
    const pending = kind === 'terminal' ? pendingCloseTerminal : pendingCloseAgent;
    if (pending?.row) sessionTabs.close(pending.row.key);
    if (kind === 'terminal') setPendingCloseTerminal(null);
    else setPendingCloseAgent(null);
  };

  /** Drops pending confirmations for sessions of a removed workspace. */
  const forgetSessions = (projectId: string, handles: Set<string>, sessionIds: Set<string>) => {
    setPendingCloseTerminal((prev) =>
      prev?.projectId === projectId && handles.has(prev.terminal.handle) ? null : prev
    );
    setPendingCloseAgent((prev) =>
      prev?.projectId === projectId && sessionIds.has(prev.agent.sessionId ?? '') ? null : prev
    );
  };

  return {
    pendingCloseTerminal,
    setPendingCloseTerminal,
    handleConfirmCloseTerminal,
    pendingCloseAgent,
    setPendingCloseAgent,
    handleConfirmCloseAgent,
    closeSessionTab,
    closeTabOnly,
    forgetSessions,
  };
}
