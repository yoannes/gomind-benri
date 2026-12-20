import { useCallback, useEffect, useRef, useState } from 'react';
import type { GitHubResult, GitHubStatus } from '../../shared/github';

const unknown = 'Could not confirm the result. Check GitHub before trying again.';

export function useGitHub(id: string, workspace?: string) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('refresh');
  const generation = useRef(0);
  const connecting = useRef(false);
  const running = useRef(false);

  const load = useCallback(
    async (n: number) => {
      const result = await window.benri.githubStatus(id, workspace).catch(() => null);
      if (generation.current !== n) return;
      setStatus(result?.ok ? result.data : null);
      if (!result?.ok) setError((previous) => previous || result?.error || unknown);
      setBusy('');
      running.current = false;
    },
    [id, workspace]
  );

  const refresh = useCallback(() => {
    if (running.current) return;
    setError('');
    setNotice('');
    setBusy('refresh');
    running.current = true;
    void load(++generation.current);
  }, [load]);

  useEffect(() => {
    refresh();
    return () => {
      generation.current++;
      running.current = false;
      if (connecting.current) void window.benri.githubCancel(id);
    };
  }, [id, refresh]);

  async function act(action: string, send: () => Promise<GitHubResult>, success: string) {
    if (running.current) return;
    const n = ++generation.current;
    running.current = true;
    connecting.current = action === 'connect';
    setBusy(action);
    setError('');
    setNotice('');
    const result = await send().catch(() => null);
    if (generation.current !== n) return;
    connecting.current = false;
    if (result?.ok) {
      setNotice(result.data.number ? `Pull request #${result.data.number} opened.` : success);
    } else setError(result?.error || unknown);
    await load(n);
  }

  return { status, error, notice, busy, refresh, act };
}
