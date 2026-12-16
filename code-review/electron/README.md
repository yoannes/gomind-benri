---
layer: electron-index
applies-to:
  - "electron/**/*.ts"
cross-refs:
  - "../error-handling.md"
---

# Electron

Keep the main process responsible for privileged resources. The renderer
requests an operation through the preload bridge. The handler checks the
request, calls a service and returns only the data needed by the caller.

- Keep context isolation enabled and Node integration disabled in renderers.
  Restrict navigation, new windows and external URLs to approved destinations.
  See the [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security).
- Keep application startup and shutdown in the main entry point. Initialize
  dependencies before registering their consumers. Release each resource
  when its owning window or process ends.
- Keep synchronous work on the main thread small and bounded. Move expensive
  computation and blocking I/O off the event loop.
- Apply the [error handling rules](../error-handling.md) before a failure
  crosses the process boundary. Send only the fields the renderer needs
  to explain the problem and offer recovery.

## Review by operation

- [IPC and preload](ipc.md) for calls, responses and events
- [Services](services.md) for orchestration, caches and asynchronous work
- [Authentication](authentication.md) for credentials and identity changes
- [Storage](storage.md) for persistence and migrations
- [Remote execution](remote-execution.md) for commands and subprocesses
