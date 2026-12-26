import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { SharedConnection, SharedDiscovery } from '../../shared/shared-relay';
import type { ConnectionTestResult, ProjectInput } from '../../shared/types';

type TestResult = ConnectionTestResult & { invitations?: 'pending' | SharedDiscovery };

async function testServer(input: ProjectInput): Promise<ConnectionTestResult> {
  try {
    return await window.benri.testConnection(input);
  } catch {
    return {
      ok: false,
      latencyMs: 0,
      hostname: null,
      os: null,
      containerRuntime: null,
      error: 'Could not test this connection. Check your SSH settings and try again.',
      details: [],
    };
  }
}

export function useConnectionTest(key: string) {
  const [attempt, setAttempt] = useState<{ key: string; result?: TestResult } | null>(null);
  const request = useRef<string | null>(null);

  const cancel = useCallback(() => {
    if (request.current) window.benri.cancelSharedDiscovery(request.current);
    request.current = null;
  }, []);

  useLayoutEffect(() => {
    setAttempt((current) => (current?.key === key ? current : null));
    return cancel;
  }, [key, cancel]);

  function dismissTest() {
    cancel();
    setAttempt(null);
  }

  async function test(input: ProjectInput, personalConnection?: SharedConnection) {
    cancel();
    const id = crypto.randomUUID();
    request.current = id;
    setAttempt({ key });
    const result = await testServer(input);
    if (request.current !== id) return;
    if (!result.ok || !personalConnection || result.os !== 'Linux') {
      request.current = null;
      setAttempt({ key, result });
      return result.ok;
    }

    // A grant lookup is optional. Show the SSH result immediately and keep personal setup usable.
    setAttempt({ key, result: { ...result, invitations: 'pending' } });
    const invitations = await window.benri
      .discoverSharedProjects(personalConnection, 'shared', id)
      .catch(() => ({ ok: false, error: 'Could not check for shared projects.' }) as const);
    if (request.current !== id) return;
    request.current = null;
    setAttempt({ key, result: { ...result, invitations } });
    return true;
  }

  return { testing: !!attempt && !attempt.result, testResult: attempt?.result, dismissTest, test };
}
