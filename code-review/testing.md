---
layer: testing
applies-to:
  - "e2e/tests/**/*"
  - "tests/**/*"
  - "relay/**/*.rs"
cross-refs: []
---

# Testing

Choose the layer by the behavior to prove. Do not repeat a product journey in
every layer, and do not add a unit test per file.

- **App journeys (`e2e/tests/app/`, target `app`):** Default for user-facing
  features, UI controls, settings and forms, IPC wiring, persistence across
  restart, relay UI state, GoMind workflows and user-visible bug fixes. Group
  independent Electron journeys by feature tag (`projects`, `relay`,
  `terminals`, `workspaces`, `gomind`, `workflows`, `accounts`). Create state
  through the UI or local mock boundaries; do not seed state except in explicit
  corrupt-file or migration recovery tests.
- **Relay contract suite (`e2e/tests/relay/`, target `relay`):** Run a serial
  TypeScript contract journey against the real compiled native `benri-relay`
  binary. Assert raw wire field names, units, malformed input rejection,
  cancellation and per-owner isolation independently of round-trips.
- **Narrow tests (`tests/` and `relay/src/`):** Reserve for isolated pure
  transformations and invariants that E2E should not repeat — YAML, transcript
  and ANSI parsers, shell quoting and path-traversal checks, macOS bundle
  helpers and repository policy guards. Avoid mock-heavy service unit tests
  that mainly assert internal mock call arguments.

| What could break? | Evidence to prefer |
| --- | --- |
| A user flow, UI state or IPC boundary | An `app` E2E journey operating real controls and asserting visible state and disk or remote side effects |
| Relay wire format or detached PTY lifecycle | A `relay` E2E contract step against the real compiled `benri-relay` binary |
| A pure transformation or parser | Table-driven examples for ordinary, boundary and invalid inputs |
| A permission or cross-account check | Two independent identities, one denied operation and proof that no state changed |
| An asynchronous race or cancellation | Controlled completion order, cancellation and a late result |
| A stored format or corrupt file | A fixture from the prior or corrupt format, recovery or migration, `app.restart()` and a second load |

## Isolation and determinism

- Fake only external boundaries: loopback `ssh2` server (`127.0.0.1:0`), local
  mock GoMind HTTP/OAuth server, temporary Git repositories and fake CLI
  scripts in temporary `$HOME/.local/bin`. Never add `E2E_TEST` branches to
  production code or contact live credentials, accounts or hosts.
- Prefer deterministic accessibility locators (`screen.getByRole`,
  `getByLabel`, `getByText`, `expect`). Use `agent.act` and `agent.assert`
  only where a deterministic step cannot express the check; blocking CI runs
  require zero model calls and zero retries (`retries: 0`).
- Synchronize on observable UI or protocol events. Bound waits and clean up
  servers, files, listeners and child processes even after an assertion fails.
- Never weaken an assertion, skip a test or add retries just to turn a run
  green. Compare intent against both the implementation and the test, fix the
  side that disagrees and prune obsolete, duplicate or tautological tests when
  behavior changes.
- Coverage catalogs (`e2e/app-tests.md`, `e2e/relay-tests.md`) track planned
  cases, not run reports. Report the actual targets, tags and commands run.

## Contract tests

- Use the production encoder and consumer parser where each runs. When
  runtimes differ, exercise both against the same representative fixture or
  live binary. Avoid a second schema or a test-only copy of the parser.
- Check the raw wire format independently of the round trip. Assert the
  field names, units and omission rules that other consumers rely on.
  Two implementations can agree on the same mistake.
- Assert the decoded values, target identity and observable state changes.
  Verify persisted effects by reading them back. Exercise malformed input
  and confirm that rejection leaves state unchanged.

**Example.** For a request to create a terminal, check that the relay accepts
`{"type":"benri_terminal_create","worktreePath":...}`, emits
`{"type":"rpc_result","ok":true,"result":{"handle":"benri-term-..."}}`, streams
`terminal_data` with raw PTY output and rejects a relative path without creating
a session directory on disk.
