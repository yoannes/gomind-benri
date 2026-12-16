---
layer: storage
applies-to:
  - "electron/services/**/*store*.ts"
  - "electron/services/**/*auth*.ts"
  - "electron/services/**/*-file.ts"
  - "relay/src/accounts.rs"
  - "relay/src/sessions.rs"
cross-refs:
  - "../shared/types.md"
  - "../testing.md"
---

# Storage and migrations

Define the persisted fields explicitly. Keep runtime handles, transient state
and caches out of stored records. Validate data when reading it, even when
the application originally wrote it.

- Distinguish missing data, unreadable data, corrupt data and an unsupported
  version. A failed read must never cause a later save to replace valid data
  with defaults.
- Resolve paths inside an authorized location. Account for traversal and
  symbolic links when another party can influence a path.
- For file replacement, write a restricted temporary file in the destination
  directory, finish the write and atomically replace the destination. Clean
  up owned temporary files on failure. Serialize competing writers or detect
  conflicts before committing.
- Make migrations safe to repeat. Validate the converted record before
  replacing the original. Preserve recoverable data if conversion fails.
  Report a failed save accurately to callers.

**Review check.** Interrupt a write just before replacement. Reopen the store
and verify that the previous complete record is still readable. Repeat a
successful migration and check that the second pass leaves the data intact.
