---
layer: sessions
applies-to:
  - "relay/src/sessions.rs"
  - "relay/src/accounts.rs"
  - "relay/src/main.rs"
  - "electron/services/**/*relay*.ts"
cross-refs:
  - "concurrency.md"
  - "../testing.md"
---

# Sessions and process ownership

Model the lifetime of a session separately from the lifetime of each client
attached to it. Give creation, attachment, detachment and termination defined
effects on the underlying resources.

- Bind a handle to its authenticated owner and scope. Check access on each
  operation, including reads, subscriptions and cleanup. A matching handle
  alone grants no authority.
- On disconnect, release the client's subscriptions. Terminate a child only
  when the owning lifecycle calls for it. Make repeated cleanup safe.
- Prevent stale handles from targeting a replacement process. Keep a stable
  resource identity across callbacks and check it before destructive actions.
- Reap owned children and close pipes on completion. Cover partial startup
  failures where only some resources were acquired.

**Review check.** Disconnect a client, attach a replacement and deliver the
old client's delayed cleanup. The new attachment must remain live. Repeat
with a different identity and verify that unauthorized access is rejected.
