---
layer: ipc
applies-to:
  - "electron/main.ts"
  - "electron/preload.ts"
  - "src/renderer/global.d.ts"
  - "src/shared/types.ts"
cross-refs:
  - "../shared/types.md"
  - "../frontend/hooks.md"
---

# IPC and preload

Expose one typed method per allowed operation through
[contextBridge](https://www.electronjs.org/docs/latest/api/context-bridge).
Keep the channel name and transport inside preload. A method such as
`readSummary(id)` gives the caller a specific capability. A public
`invoke(channel, ...args)` gives it control over dispatch.

- In the main process, verify the sending frame and its expected origin or
  local document. Validate payload shape, sizes and identifiers at runtime.
- Resolve the target from trusted state. Verify the caller's right to use it
  before any side effect. A caller-supplied owner field is only input.
- Keep the shared signature, bridge method, registered handler and response
  shape consistent. Return serializable data and sanitized errors.
- Deliver events only to authorized subscribers. Pass the payload alone to
  renderer callbacks. Return a disposer that removes the exact listener
  installed for that subscription.

**Review check.** Subscribe twice, dispose one subscription and send a single
event. Exactly one callback should run. A revoked subscriber should receive
nothing.
