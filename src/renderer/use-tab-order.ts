import { useLayoutEffect, useState } from 'react';

// Keep the latest data for known tabs, then append newly opened tabs in arrival order.
export function inTabOrder<T>(items: T[], order: string[], keyFor: (item: T) => string): T[] {
  const pending = new Map(items.map((item) => [keyFor(item), item]));
  const sorted: T[] = [];
  for (const key of order) {
    const item = pending.get(key);
    if (item) {
      sorted.push(item);
      pending.delete(key);
    }
  }
  return [...sorted, ...pending.values()];
}

export function useTabOrder(
  scope: string,
  workspaceIds: Set<string> | undefined,
  workspaceId: string | null | undefined
) {
  const [saved, setSaved] = useState(() => ({
    scope,
    orders: new Map<string | null, string[]>(),
  }));
  useLayoutEffect(() => {
    if (saved.scope !== scope || (!workspaceIds && saved.orders.size)) {
      setSaved({ scope, orders: new Map() });
      return;
    }
    if (!workspaceIds) return;
    const removed = [...saved.orders.keys()].filter((id) => id !== null && !workspaceIds.has(id));
    if (!removed.length) return;
    setSaved((prev) => {
      const orders = new Map(prev.orders);
      for (const id of removed) orders.delete(id);
      return { scope, orders };
    });
  }, [saved, scope, workspaceIds]);

  const order =
    saved.scope === scope && workspaceId !== undefined ? saved.orders.get(workspaceId) : undefined;
  function setOrder(keys: string[]) {
    if (workspaceId === undefined) return;
    setSaved((prev) => {
      if (prev.scope !== scope) return prev;
      const orders = new Map(prev.orders);
      if (keys.length) orders.set(workspaceId, keys);
      else orders.delete(workspaceId);
      return { scope, orders };
    });
  }
  return { order: order ?? [], setOrder };
}
