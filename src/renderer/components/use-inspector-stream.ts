import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { InspectorStreamEvent, InspectorSubscribeRequest } from '../../shared/types';

const MAX_BUFFERED_LINES = 2000;

export function useOutputLines() {
  const [lines, setLines] = useState<string[]>([]);
  const scrollRef = useRef<HTMLPreElement>(null);
  const following = useRef(true);

  const followOutput = useCallback(() => {
    following.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (lines.length && following.current) followOutput();
  }, [lines, followOutput]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  function receiveLines(event: InspectorStreamEvent) {
    const incoming = event.lines ?? [];
    if (event.reset) setLines(incoming.slice(-MAX_BUFFERED_LINES));
    else if (incoming.length) setLines((prev) => [...prev, ...incoming].slice(-MAX_BUFFERED_LINES));
  }

  return { lines, clear: () => setLines([]), scrollRef, onScroll, followOutput, receiveLines };
}

export function useInspectorStream(
  request: InspectorSubscribeRequest | null,
  enabled: boolean,
  receive: (event: InspectorStreamEvent) => void
) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [connection, setConnection] = useState<{
    request: InspectorSubscribeRequest;
    subId: string;
  } | null>(null);
  const onData = useEffectEvent(receive);

  useEffect(() => {
    setConnection(null);
    if (!enabled) return;
    if (!request) {
      setError('This agent has no Orca session ID yet.');
      setLoading(false);
      return;
    }
    const subId = crypto.randomUUID();
    const subscription = { request, subId };
    let cancelled = false;
    setLoading(true);
    setError(null);

    const unsubscribe = window.benri.onInspectorStream((event) => {
      if (cancelled || event.subId !== subId || event.kind !== request.kind) return;
      if (event.jobs !== undefined) {
        onData(event);
        return;
      }
      setLoading(false);
      setUpdatedAt(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
      setError(event.error);
      if (event.error) {
        setConnection(null);
        return;
      }
      setConnection(subscription);
      if (event.source) setSource(event.source);
      onData(event);
    });

    void window.benri.subscribeInspector({ ...request, subId }).catch(() => {
      if (cancelled) return;
      setLoading(false);
      setConnection(null);
      setError(
        'Could not connect to the live session. Check the project connection and try again.'
      );
    });

    return () => {
      cancelled = true;
      unsubscribe();
      void window.benri.unsubscribeInspector(subId);
    };
  }, [request, enabled]);

  // Switching modes can mount a new input before the previous effect cleans up.
  const subId = enabled && connection?.request === request ? connection.subId : null;
  return { subId, loading, error, updatedAt, source };
}
