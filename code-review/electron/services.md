---
layer: services
applies-to:
  - "electron/services/**/*.ts"
  - "electron/main.ts"
cross-refs:
  - "../testing.md"
---

# Services

Give one service ownership of an operation and its mutable state. Reuse its
entry point for all callers so cancellation, authorization and cleanup stay
consistent. Extract a pure helper when a calculation can run without I/O.

- Pass dependencies at the boundary that owns them. Avoid importing UI state
  or creating another global client inside a request.
- After an asynchronous gap, confirm the result still belongs to the current
  operation before publishing it. In cleanup, remove an entry only if it
  still refers to that operation.
- Give long-running work an explicit stop path. Stop timers, cancel pending
  work and settle waiting callers on failure and shutdown.
- Surface failures to the caller that can recover. Attach operation context
  once and preserve the underlying cause.

**Example.** Request A ends after request B has replaced it under the same
key. An unconditional `pending.delete(key)` in A's `finally` loses B. Guard
the deletion with `pending.get(key) === requestA`.

## Result caching

- Keep keys, expiration and invalidation with the operation that owns the
  result. Include every input that affects visibility or meaning in both
  cache and in-flight request keys. Check current access even on a hit.
- Define how long a result can remain fresh and how expired entries are
  removed. Share concurrent loads only for the same key. Clear pending
  entries on success, failure and cancellation.
- Invalidate affected results after a write commits and when ownership
  changes. Prevent a read started before invalidation from repopulating
  the cache with stale data.
- Distinguish a miss from a cache failure. An optional cache can fall back
  to its source. Never cache a failed load as a valid result or discard a
  successful read because updating the cache failed.

**Review check.** Start a read, commit an update, then finish the old read.
The next caller must see the update or fetch a fresh value. Repeat with a
rejected update and verify that the proposed value never enters the cache.
