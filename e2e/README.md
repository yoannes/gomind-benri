# benri-e2e

End-to-end tests for Benri on the [e2e](https://e2e.com/docs) runner (`@e2e-dev/electron` + `e2e`).
This directory owns the E2E journeys, the hermetic local harness, coverage catalogs, and visual evidence reporting.

## Rules

1. All E2E journeys live here, in TypeScript:
   - `tests/relay/` (`target: relay`, `platform: api`): serial TS-to-Rust `benri-relay` contract journey against the real compiled native binary.
   - `tests/app/` (`target: app`, `platform: electron`): independent, feature-tagged Electron journeys driving the real built Benri UI, preload bridge, main process, and real compiled `benri-relay`.
2. Cover Happy and Sad cases for every in-scope flow. Assert observable UI state, persisted files, real Git worktrees, and wire contracts — not internal implementation details.
3. No seeding and no production test backdoors:
   - Create projects, connections, terminals, and workspaces through the UI or the local mock GoMind HTTP server.
   - Never add `if (process.env.E2E_TEST)` branches to production code.
   - Only pre-populate `electron.userDataDir` in explicit corrupt-file or migration recovery tests.
4. Boundary-only fakes:
   - Remote SSH hosts run via `stack/ssh-server.ts` (in-process loopback `ssh2` server on `127.0.0.1:0`) so Benri executes the real OpenSSH client and deploys the real compiled `benri-relay`.
   - GoMind OAuth/MCP runs via `stack/gomind-mock.ts` (`http://127.0.0.1:0` with real PKCE S256 verification).
   - Git repos are real temporary repos created with `stack/git-fixture.ts`.
   - Fake `orca` or CLI agent binaries go in the test host's temp `$HOME/.local/bin`.
5. Deterministic by default, zero retries (`retries: 0`). Prefer `screen.getByRole`, `getByLabel`, `getByText`, and `expect`. Use `agent.act` / `agent.assert` only where a deterministic step cannot express the check; blocking CI runs require zero model calls.
6. Every run isolates `electron.userDataDir`, client `HOME`, remote `HOME`, and ephemeral loopback ports so parallel workers and parallel worktrees never collide.

## Run

Build Benri and its native relay first from the repository root:

```sh
bun run build:relay
bun run build
bun install --ignore-scripts --cwd e2e
```

Then run E2E suites:

```sh
bash e2e/run.sh run                              # all suites (relay + app)
bash e2e/run.sh run --target relay               # TS <-> Rust relay binary contract only
bash e2e/run.sh run --target app                 # all Electron UI journeys
bash e2e/run.sh run --target app --tag projects  # one feature tag
bash e2e/run.sh run --target app --tag relay,gomind
```

On headless Linux (including CI), `run.sh` automatically wraps `e2e run` in `xvfb-run -a`.

## Artifacts

- Runner reports and Markdown step traces stay in `e2e/.e2e/` (gitignored).
- Visual evidence (`index.md`, per-test `.webm` videos, and per-step JPEG screenshots when `ffmpeg` is available) stays in `e2e/evidences/` (gitignored).

## Coverage catalogs

- [App test cases](app-tests.md) (`APP-001`…)
- [Relay contract cases](relay-tests.md) (`RELAY-001`…)

Catalogs track planned coverage and feature tags; they are not test run reports.
