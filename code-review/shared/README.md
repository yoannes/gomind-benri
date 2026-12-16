---
layer: shared-index
applies-to:
  - "src/shared/**/*.ts"
cross-refs: []
---

# Shared TypeScript

Shared code defines data and decisions that must agree across callers. Keep
dependencies pointing from runtime-specific adapters toward shared modules.

- Keep modules usable without a browser, an Electron process or Node.js
  globals. Pass ordinary values into computations. Keep I/O in the caller.
- Use one definition for a shared contract. Use type-only imports for
  dependencies needed only by the compiler.
- Keep a helper next to its sole consumer until another layer needs the same
  behavior or both sides already depend on the contract.
- Give public functions names that describe their result or effect. Include
  units in names when values could be confused, such as `timeoutMs`.

**Example.** A function that decides whether an item has expired can take
`expiresAtMs` and `nowMs`. Its caller reads the clock and schedules the
next check. A test can exercise the exact boundary without timers.

## Review by concern

- [Types and contracts](types.md) for input validation and compatibility
- [Workflow logic](workflows.md) for configuration and state transitions
