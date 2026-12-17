import { useCallback, useEffect, useState } from 'react';

interface TurnAction {
  turnId?: string;
  queueId?: string;
  error?: string;
}

export function useAgentTurn(projectId: string, sessionId: string | null, turnId?: string) {
  const [action, setAction] = useState<TurnAction | null>(null);
  const current = action?.turnId === turnId ? action : null;
  const pending = current?.error ? null : current;

  const fail = useCallback((request: TurnAction, error: string) => {
    setAction((prev) => (prev === request ? { ...request, error } : prev));
  }, []);

  // The relay acknowledges the request before the provider exits. Keep the
  // action disabled until a new turn arrives, with a way out if updates stall.
  useEffect(() => {
    if (!pending?.queueId) return;
    const timeout = setTimeout(() => {
      fail(pending, 'Waiting for the agent to stop. Check live updates before trying again.');
    }, 12000);
    return () => clearTimeout(timeout);
  }, [pending, fail]);

  async function steer(queueId: string) {
    if (pending || !turnId || !sessionId) return;
    const request = { projectId, sessionId, turnId, queueId };
    setAction(request);
    try {
      const result = await window.benri.steerBenriAgent(request);
      if (!result.ok) fail(request, result.error);
    } catch {
      fail(request, 'Could not confirm the interruption. Check the conversation and queue.');
    }
  }

  async function stop() {
    if (pending || !sessionId) return;
    const request = { turnId };
    setAction(request);
    try {
      const result = await window.benri.stopBenriAgent(projectId, sessionId);
      if (result.ok) setAction((prev) => (prev === request ? null : prev));
      else fail(request, 'Could not stop the agent. Check live updates.');
    } catch {
      fail(request, 'Could not confirm the agent stopped. Check live updates.');
    }
  }

  return { steer, stop, busy: !!pending, steering: pending?.queueId, error: current?.error };
}
