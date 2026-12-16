---
layer: authentication
applies-to:
  - "electron/main.ts"
  - "electron/services/**/*auth*.ts"
  - "electron/preload.ts"
cross-refs:
  - "storage.md"
  - "ipc.md"
  - "../testing.md"
---

# Authentication and credentials

Keep secrets in the privileged process. Return the minimum status the UI
needs. Exclude access tokens, refresh tokens and client secrets from events,
logs, error messages and diagnostic snapshots.

- Bind each sign-in attempt to its initiating identity and expected callback.
  Reject unexpected, canceled and already consumed responses.
- Persist credentials only when the OS provides suitable key protection.
  Treat a fixed-key fallback as unavailable. Check the actual provider and
  handle encryption failures even after an availability check succeeds.
  See [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage).
- If a session can continue in memory, make its lifetime clear. Exclude its
  secrets from every write, including refreshes, migrations and temporary
  files. Preserve existing ciphertext when a key store is temporarily locked.
- Coordinate concurrent refreshes for the same identity. Commit rotated
  credentials together. Invalidate outstanding work on sign-out or identity
  replacement before awaiting remote revocation.

**Review check.** Delay a refresh, sign out, then finish the refresh. Confirm
that the old identity stays signed out in memory and after a restart.
