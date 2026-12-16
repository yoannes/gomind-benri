---
layer: relay-index
applies-to:
  - "relay/**/*.rs"
  - "relay/Cargo.toml"
  - "electron/services/**/*relay*.ts"
cross-refs: []
---

# Rust services and relays

Keep transport, request handling and resource ownership separate. Parse
external data at the edge, pass typed values into the operation and encode
the outcome in the transport adapter.

- Keep modules private by default. Expose the smallest interface that lets
  another module perform its job without reaching into mutable internals.
- Give each resource one owner. Borrow for temporary access and transfer
  ownership explicitly when work outlives the caller. Clone only when an
  independent value or a longer lifetime is needed.
- Return `Result` for recoverable failures and `Option` for expected absence.
  Add context where it becomes meaningful and preserve errors needed for
  recovery. Keep a failed request from terminating unrelated work.
- Keep dispatch short. Parse and authorize once per request, then delegate
  to a handler with a clear completion or cancellation path.

## Review by concern

- [Protocol](protocol.md) for framing, compatibility and reconnection
- [Sessions](sessions.md) for ownership and process lifetime
- [Storage](../electron/storage.md) for file replacement and migrations
- [Concurrency](concurrency.md) for synchronization and backpressure
- [Safety](safety.md) for operating system interfaces and unsafe code
