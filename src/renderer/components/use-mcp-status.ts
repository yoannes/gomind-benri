import { useEffect, useRef, useState } from 'react';
import type { AgentMessageResult } from '../../shared/types';
import { MCP_COMMAND, type McpStatusEvents } from './chat-mcp';

const STATUS_TIMEOUT_MS = 45_000;

interface CheckRequest {
  after: number;
  deadline: number;
}

type Check =
  | { kind: 'pending'; request: CheckRequest; delivered: boolean }
  | { kind: 'error'; request: CheckRequest; message: string };

interface StatusTarget {
  projectId: string;
  sessionId: string | null;
  status: McpStatusEvents;
  available: boolean;
  connected: boolean;
  working: boolean;
}

export function useMcpStatus({
  projectId,
  sessionId,
  status,
  available,
  connected,
  working,
}: StatusTarget) {
  const [check, setCheck] = useState<Check | null>(null);
  const current = useRef<CheckRequest | null>(null);
  const statusIndex = status.latest?.index ?? -1;
  const command = status.command;
  const fresh = Boolean(check && statusIndex >= check.request.after);

  useEffect(
    () => () => {
      current.current = null;
    },
    []
  );

  useEffect(() => {
    if (check?.kind !== 'pending') return;
    const { request } = check;
    const finish = (message?: string) => {
      if (current.current !== request) return;
      current.current = null;
      setCheck(message ? { kind: 'error', request, message } : null);
    };
    if (fresh) {
      finish();
      return;
    }
    if (!connected) {
      finish('The chat disconnected while checking MCP connections.');
      return;
    }
    if (check.delivered && !working && command?.replied && command.index >= request.after) {
      finish('Claude finished without reporting MCP status.');
      return;
    }
    const timer = setTimeout(
      () => finish('Claude hasn’t reported MCP status yet. Try refreshing when the chat is idle.'),
      request.deadline - Date.now()
    );
    return () => clearTimeout(timer);
  }, [check, command, connected, fresh, working]);

  async function refresh() {
    if (!sessionId || !available || current.current) return;
    const request = { after: status.entryCount, deadline: Date.now() + STATUS_TIMEOUT_MS };
    current.current = request;
    setCheck({ kind: 'pending', request, delivered: false });
    const result = await window.benri
      .sendAgentMessage({ projectId, sessionId, text: MCP_COMMAND, now: false })
      .catch(
        (): AgentMessageResult => ({
          ok: false,
          error: 'Could not confirm the MCP status request. Check the connection before retrying.',
        })
      );
    if (current.current !== request) return;
    if (result.ok) {
      setCheck({ kind: 'pending', request, delivered: true });
    } else {
      current.current = null;
      setCheck({ kind: 'error', request, message: result.error });
    }
  }

  return {
    refresh,
    checking: check?.kind === 'pending' && !fresh,
    error: check?.kind === 'error' && !fresh ? check.message : null,
  };
}
