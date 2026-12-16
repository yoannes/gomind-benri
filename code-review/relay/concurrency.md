---
layer: concurrency
applies-to:
  - "relay/src/**/*.rs"
cross-refs: []
---

# Concurrency and cancellation

Prefer a single owner and message passing when that keeps state changes
ordered. Use shared mutable state only where concurrent access is required.

- Keep critical sections small. Copy the state needed for work, release the
  state lock, then perform blocking I/O, callbacks or joins. A dedicated
  output lock may span one frame write to prevent interleaving.
- Define a consistent acquisition order for locks that must be nested.
  Recheck assumptions before committing a result after releasing a lock.
- Bound queues and retained output. Choose an explicit response to overload,
  such as backpressure or rejection. Never silently drop required replies.
- Give each worker an owner, a shutdown signal and a way out of blocking
  waits. Stop accepting work before draining or canceling it. Account for
  the worker's exit even when it fails.

**Review check.** Pause a consumer until its queue fills, then request
shutdown. Verify that a blocked producer can exit and that shutdown does
not hold a lock the producer needs.
