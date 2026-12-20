import { useEffect, useRef, useState } from 'react';
import type { McpLoginRequest, McpLoginResult } from '../../shared/types';
import type { XtermViewHandle } from './XtermView';

type Action =
  | { kind: 'login'; name: string }
  | { kind: 'terminal'; name: string; attemptId: string; ready: boolean }
  | { kind: 'open-terminal'; name: string; message: string }
  | { kind: 'update' }
  | { kind: 'notice' | 'error' | 'relay-update'; message: string };

interface Attempt {
  id: string;
  unsubscribe?: () => void;
  ready?: boolean;
}

function loginFeedback(
  name: string,
  result: McpLoginResult,
  mode?: McpLoginRequest['mode']
): Action | null {
  if (!result.ok) {
    if (result.code === 'canceled') return null;
    if (result.code === 'open-terminal')
      return { kind: 'open-terminal', name, message: result.error };
    return {
      kind: result.code === 'relay-update' ? 'relay-update' : 'error',
      message: result.error,
    };
  }
  return {
    kind: 'notice',
    message:
      mode === 'terminal'
        ? 'Claude’s terminal closed. Refresh to verify the connection.'
        : `Sign-in finished for ${name}. Refresh to verify the connection.`,
  };
}

export function useMcpLogin(projectId: string, sessionId: string | null) {
  const [action, setAction] = useState<Action | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const terminal = useRef<XtermViewHandle | null>(null);
  const pendingOutput = useRef('');
  const busy = action?.kind === 'login' || action?.kind === 'terminal' || action?.kind === 'update';

  useEffect(
    () => () => {
      const current = attempt.current;
      attempt.current = null;
      pendingOutput.current = '';
      if (!current) return;
      current.unsubscribe?.();
      void window.benri.cancelMcpLogin(projectId, current.id);
    },
    [projectId]
  );

  function attachTerminal(view: XtermViewHandle | null) {
    terminal.current = view;
    if (view && pendingOutput.current) {
      view.write(pendingOutput.current);
      pendingOutput.current = '';
    }
  }

  function subscribeTerminal(current: Attempt, name: string) {
    current.unsubscribe = window.benri.onMcpTerminalOutput((event) => {
      if (event.attemptId !== current.id || attempt.current !== current) return;
      if (terminal.current) terminal.current.write(event.data);
      else pendingOutput.current = (pendingOutput.current + event.data).slice(-65536);
      if (!current.ready) {
        current.ready = true;
        setAction({ kind: 'terminal', name, attemptId: current.id, ready: true });
      }
    });
  }

  async function signIn(name: string, mode?: McpLoginRequest['mode']) {
    if (!sessionId || attempt.current || busy) return;
    const attemptId = crypto.randomUUID().replaceAll('-', '');
    const current: Attempt = { id: attemptId };
    attempt.current = current;
    if (mode === 'terminal') subscribeTerminal(current, name);
    setAction(
      mode === 'terminal'
        ? { kind: 'terminal', name, attemptId, ready: false }
        : { kind: 'login', name }
    );
    const result = await window.benri
      .startMcpLogin({
        projectId,
        sessionId,
        server: name,
        attemptId,
        mode,
      })
      .catch(
        (): McpLoginResult => ({
          ok: false,
          code: 'failed',
          error: 'Could not confirm sign-in. Refresh to check the connection.',
        })
      );
    current.unsubscribe?.();
    if (attempt.current !== current) return;
    attempt.current = null;
    pendingOutput.current = '';
    setAction(loginFeedback(name, result, mode));
  }

  async function updateRelay() {
    if (!sessionId || attempt.current || action?.kind !== 'relay-update') return;
    setAction({ kind: 'update' });
    try {
      const result = await window.benri.updateMcpRelay(projectId);
      if (!result.ok) {
        setAction({ kind: 'error', message: result.error });
        return;
      }
      setAction({
        kind: 'notice',
        message:
          result.state === 'ready'
            ? 'The relay is ready. Try signing in again.'
            : 'The relay is reconnecting. Try signing in when the chat is live.',
      });
    } catch {
      setAction({ kind: 'error', message: 'Check the project relay status before trying again.' });
    }
  }

  function cancel() {
    if (attempt.current) void window.benri.cancelMcpLogin(projectId, attempt.current.id);
  }

  function clearFeedback() {
    if (!busy) setAction(null);
  }

  return { action, busy, signIn, updateRelay, cancel, clearFeedback, attachTerminal };
}
