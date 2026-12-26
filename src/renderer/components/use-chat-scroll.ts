// Adapted from Bruno Delorence's Chat Panel (MIT, see THIRD_PARTY_NOTICES.md).

import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export function useChatScroll(active: boolean) {
  const list = useRef<HTMLElement>(null);
  const following = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const trackPosition = useCallback(() => {
    const el = list.current;
    if (!el) return;
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setShowJump(!following.current);
  }, []);

  const inspectActivity = useCallback(() => {
    // Keep the clicked row in view when the trace grows below it.
    following.current = false;
  }, []);

  useLayoutEffect(() => {
    const el = list.current;
    if (!active || !el) return;
    const follow = () => {
      if (following.current) el.scrollTop = el.scrollHeight;
      else trackPosition();
    };
    follow();
    // Resizing the composer or window should keep the last reply in view.
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [active, trackPosition]);

  const jumpToLatest = () => {
    following.current = true;
    setShowJump(false);
    const el = list.current;
    if (!active || !el) return;
    el.scrollTop = el.scrollHeight;
  };

  return { list, trackPosition, inspectActivity, showJump, jumpToLatest };
}
