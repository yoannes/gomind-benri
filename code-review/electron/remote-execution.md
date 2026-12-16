---
layer: remote-execution
applies-to:
  - "electron/services/**/*.ts"
  - "relay/src/**/*.rs"
  - "scripts/**/*.sh"
cross-refs:
  - "../testing.md"
---

# Local and remote commands

Apply these rules where code starts a process or sends a command to another
host. Keep command construction separate from execution so argument handling
can be tested without contacting a host.

- Select a trusted executable and pass arguments as an array. Use the target
  program's end-of-options marker when supported. Reject ambiguous input
  when a value could be interpreted as an option.
- Prefer structured input over generated shell code. When a remote shell is
  required, use a fixed script and one reviewed quoting helper for that shell.
  Preserve argument boundaries at each parsing step.
- Verify the target and host identity. Pass only the environment and working
  directory the operation needs. Keep secrets out of command arguments.
- Bound captured output and waits. On timeout or cancellation, release owned
  resources and distinguish local termination from confirmed remote exit.
  Retry a write only when replay is safe or the first attempt provably
  had no effect.

**Review check.** Pass a single value containing spaces, a quote and a newline
through a fake transport. Assert the exact argument received at the far end.
Then lose the acknowledgement and verify that a write runs at most once.
