# Contributing to Benri

You can work on Benri with a standalone checkout. The automated checks use
local fixtures, so you can run them without a GoMind account, a remote server
or an Orca installation.

## Pick a change

Search [existing issues](https://github.com/yoannes/gomind-benri/issues)
before opening one. For a bug, include steps, expected and actual behavior,
the Benri version or commit, and the affected platform. For a larger change,
describe the user problem and proposed behavior first. Small fixes and
documentation improvements can go straight to a pull request.

Follow the [code of conduct](CODE_OF_CONDUCT.md). Use the
[private reporting instructions](SECURITY.md) for security concerns.

## Set up a checkout

Fork the repository, clone your fork and create a branch from `main`.
Use Git, [Bun](https://bun.sh/), Node.js 22.12 or later, a native build
toolchain and [Rust via rustup](https://rustup.rs/) on Linux or macOS 13
or later. CI uses Bun 1.3.14 and stable Rust. Keep the committed `bun.lock`,
`e2e/bun.lock` and `relay/Cargo.lock`.

`bun install` installs the Lefthook pre-push hook in a Git checkout.
Run `bun run hooks:install` to reinstall it. Make sure Git can find Bun,
Cargo, Clippy and rustfmt on `PATH`, including when you push from an editor.

## Checks

Run these from the Benri root for code changes. CI runs the same sequence
on Linux, plus the E2E suite in a separate job.

```sh
bun install --frozen-lockfile
bun install --frozen-lockfile --ignore-scripts --cwd e2e
rustup component add clippy rustfmt
bunx --no-install lefthook validate
bun run lint
bun run typecheck
(cd relay && cargo test --locked)
bun run build:relay
bun test
bun run build
bun run test:e2e
```

Before each push, Lefthook runs five read-only checks in parallel.

| Command | What it checks |
| --- | --- |
| `bun run lint:suppressions` | Reports forbidden directives by file and line, including in new files before staging. |
| `bun run lint:biome` | Biome checks lint rules, formatting and import order. |
| `bun run lint:unused` | Knip finds unused files, exports and dependencies. |
| `bun run lint:rust` | rustfmt checks formatting and Clippy checks all relay targets, including tests, with the locked dependencies. |
| `bun run typecheck` | TypeScript checks the renderer, Electron processes, scripts and E2E harness/tests. |

`bun run lint` runs the first four checks. `bun run check` runs all five
even with no outgoing commits. Linter warnings fail the checks.

**Fix diagnostics at the source.** Inline suppressions are forbidden,
including in tests. This covers Biome line, range and file ignores,
`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, and the Knip exemptions
`@public`, `@beta` and `@alias`. Rust attributes such as `allow`, `expect`
and `rustfmt::skip` are also forbidden, including inside `cfg_attr`.
If a rule reports a false positive, share a minimal example for review.

Biome and Clippy enforce a **cognitive complexity limit of 15 per function**.
Use early returns for invalid inputs and extract helpers around distinct
decisions or operations. Clippy permits `unwrap()` only in tests.

Use `bun run lint:fix` for safe Biome fixes or `bun run format` to apply
Biome and rustfmt formatting. Both commands write files, so review the diff.

`build:relay` uses rustup to add the Linux x86_64 and aarch64 musl targets
when missing. On macOS it also builds the native relay. Run it before the
first Bun test, app build or E2E run, and again after relay changes. A parser
test loads the Linux x86_64 binary from disk, and E2E tests execute the native
relay binary directly.

- For focused E2E runs, use `bash e2e/run.sh run --target relay` or
  `bash e2e/run.sh run --target app --tag projects` (see [e2e/README.md](e2e/README.md)).
- For narrow unit iteration, try `bun test tests/workflow.test.ts` or
  `(cd relay && cargo test --locked sessions::tests)`.
- For UI work, run `bun run dev` after building the relay. Inspect the
  changed view, including empty and error states. Restart the dev command
  after changing the Electron main process or preload.
- For documentation alone, check links, paths and examples. Describe the
  checks you ran and any platform you could not verify.

## Agent guards

Open Benri as the project root with Bun on `PATH`. Review the project
hooks before enabling them. In Codex, trust the project and review the
hook with [`/hooks`](https://developers.openai.com/codex/hooks/#review-and-trust-hooks).
Restart existing sessions after changing hook configuration.

Codex, Claude Code, Cursor and OMP use the same
[read-only policy](AGENTS.md#read-only-lint-policy). The hooks inspect
file targets, patch headers and literal command text. They depend on
the client loading them and cannot see every indirect write. Run
`bun test tests/agent-guards.test.ts` to check the adapters and policy.

The required `Desktop and relay` check uses the base commit's lint policy
to protect lint configurations, suppression checks, review standards, the E2E
harness and the guards themselves. The repository policy below also applies to
manifest and lockfile updates by maintainers and Dependabot.

## Protected repository files

CI checks both sides of a rename and rejects changes outside this list
for pull requests and pushes from accounts other than the repository owner.

| Allowed work | Scope |
| --- | --- |
| App and relay | TypeScript, TSX, CSS and HTML in `src/`, TypeScript in `electron/` and Rust in `relay/src/` |
| E2E tests | E2E specs (`e2e/tests/**/*.e2e.ts`) and coverage catalogs (`e2e/app-tests.md`, `e2e/relay-tests.md`) |
| Narrow tests | TypeScript and TSX in `tests/` and Rust in `relay/tests/`, except the policy tests |
| Documentation | `README.md` and Markdown, PNG, JPEG, GIF and WebP files in `docs/` |
| Versions | Forward version updates in `package.json`, `bun.lock`, `relay/Cargo.toml` and `relay/Cargo.lock` |

Only regular, non-executable files qualify. Hidden files, agent instructions,
lint rules, scripts, workflows, E2E harness/config (`e2e/e2e.config.ts`,
`e2e/run.sh`, `e2e/stack/`, `e2e/package.json`, `e2e/tsconfig.json`,
`e2e/README.md`), ownership and repository policies remain protected. For
example, changing `AGENTS.md`, redirecting the `CLAUDE.md` symlink, editing
`e2e/e2e.config.ts`, adding a workflow or modifying `.github/CODEOWNERS` fails
the check.

Version updates must preserve direct dependency names, range operators,
registries, build settings, scripts and trust settings. Lockfiles may add,
remove or re-resolve transitive registry packages, prune unused entries from
`trustedDependencies`, and update package metadata while keeping registry
sources, valid checksums and forward direct-dependency versions. A changed
package checksum requires a version bump. Updates that add or remove direct
dependencies or change workflow pins need a separate maintainer decision.
Discuss those changes before preparing a patch.

The `Desktop and relay` job runs the comparison during `bun test`. A separate
`Protected files` job loads its workflow and checker from `main` on pull
requests. It inspects Git entries and parses version files without running
proposed code. It can catch a PR that removes the test step. The initial
installation adds the complete checker and updates this guide together.
Subsequent changes to those files are blocked.

Run `bun test tests/protected-files.test.ts tests/version-updates.test.ts`
to exercise the policy. To compare committed changes locally, run
`bun scripts/check-protected-files.ts "$(git merge-base origin/main HEAD)" "$(git rev-parse HEAD)"`.

## Maintainer access

- Keep coding sessions separate from maintainer credentials. Give agents
  a disposable checkout with no access to the owner's GitHub login, SSH
  agent, signing keys or release secrets. Use a separate identity with
  minimal access if an agent needs to propose a branch.
- After the first successful run, require `Protected files`,
  `Desktop and relay` and `E2E (Relay and Electron)` from GitHub Actions on
  `main`. Apply the rules to administrators and keep force pushes and branch
  deletion disabled.
- Review the actual diff, including dependency changes. Allowed source and
  test files can execute code. Once an independent reviewer is available,
  [require pull request reviews](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
  and dismiss stale approvals after changes. Keep approval, administration,
  release tags and [signing](RELEASING.md#configure-signing-once) under
  human control.

## Make the change

- Use the [code review standards](code-review/README.md) for the layers you
  touch. When proposing a new rule, include a concrete example that would
  apply to another project using the same technology.
- Follow the existing [architecture and safety rules](AGENTS.md#follow-the-existing-boundaries).
  Reuse the current service and permission checks. Keep Git and Orca
  behavior independent where they differ.
- Prefer E2E journeys in `e2e/tests/` (`app` and `relay` targets) over adding
  unit tests per file. Use `tests/` or inline Rust tests only for isolated
  parsers, security invariants and policy guards. Test the failure path as well
  as the successful action.
- Keep the diff focused. Include lockfile changes with the dependency or
  relay version change that caused them. Leave generated output out of Git.
- Use a disposable host and account for any manual remote checks. A project
  connection can install software on the host, and a skill can run commands
  or update tasks. Never share real project files, logs or terminal history.

## Open a pull request

Target `main`. Explain the problem, the change and how a reviewer can verify
it. Link the issue if there is one. Include a redacted screenshot (or E2E
evidence) for visible changes and call out workflow, protocol or saved-data
compatibility concerns. Review every line you submit, including generated code.

GitHub requires the `Protected files`, `Desktop and relay` and
`E2E (Relay and Electron)` checks to pass on a branch that is up to date
with `main`. If `main` advances, update your branch and wait for CI to
run again. This also applies to Dependabot pull requests.

By submitting a contribution you agree to license your original work under
the [MIT License](LICENSE). Only contribute material you have permission to
share. For adapted code or assets, include the source, license and required
credits in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
