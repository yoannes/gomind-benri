---
layer: review
applies-to: []
cross-refs: []
---

# Code review standards

Use these rules to write and review a change. A rule belongs here if another
project using the same technology could adopt it. Keep feature behavior,
setup instructions and release procedures in the project documentation.

## Design principles

- **KISS (keep it simple).** Prefer the simplest implementation that handles
  the required cases, including failure and cleanup. Use direct control flow
  and make resource ownership explicit.
- **DRY (don't repeat yourself).** Give each decision one owner. Share a
  calculation when its callers must always agree. Keep similar code separate
  when the reasons for changing it are independent.
- **YAGNI (you aren't going to need it).** Require a current use case for
  each dependency, option, abstraction or extension point. Remove unused
  paths made obsolete by the change.

For example, if two callers must round a duration identically, share the
rounding function. Keep their display formats local. Introduce a configurable
formatter only when an actual caller needs one.

## Lint and type checks

Reject comments, annotations and attributes that silence diagnostics, even
for one line or a test. Fix the underlying issue. For example, narrow an
unknown value before accessing its properties. If the diagnostic is wrong,
bring a minimal reproduction to review before changing the shared rule.

## File layout

Prefer one primary named export per TypeScript module. Keep implementation
details private. Group shared types by the operation or resource they
describe so related contracts can change together.

Keep each file focused on one responsibility. Reassess the boundaries when
a file approaches **500 lines** or takes on a second responsibility,
whichever comes first. Keep tightly coupled code together even above that
size. Line count alone never justifies a split.

When adding functionality to a file that already mixes responsibilities,
extract the part you are extending in the same change. Leave unrelated
cleanup for later. Name the new module after its responsibility and move
the relevant tests with it. Avoid numbered parts and catch-all modules.

For example, if a connection manager also parses messages, put the parser
and its tests in their own files when adding a message format. Keep
connection setup, retries and shutdown together.

## Find the relevant rules

| Area | Start here |
| --- | --- |
| Across layers | [Architecture](architecture.md), [error handling](error-handling.md) and [logging](logging.md) |
| Electron | [Process boundaries, IPC, services, credentials, storage and commands](electron/README.md) |
| React | [Components, hooks, state and styling](frontend/README.md) |
| Shared TypeScript | [Contracts, validation and workflow logic](shared/README.md) |
| Rust | [Protocol, sessions, concurrency and safety](relay/README.md) |
| Verification | [Testing and regression evidence](testing.md) |

Read this page for every change. For each changed path, including the old path
of a move or deletion, use the YAML frontmatter to select the other pages.

1. Match `applies-to` against paths relative to the repository root. Use
   forward slashes. `*` stays in one path segment and `**/` spans zero or
   more directories. A match selects a page for consideration.
2. Read the index for each selected area and the matched pages. Use `layer`
   as the page identifier. Follow `cross-refs` relative to the declaring file
   once, without following further references. Read each page once.
3. Apply only the rules relevant to the changed behavior. Check the testing
   guidance even when a behavior change has no test diff.

When a module takes on a new responsibility, check which pages a change to
that file alone would select. Update the relevant `applies-to` patterns or
direct references if a rule would only appear alongside another file.

## Report findings

Report a problem the diff introduces or worsens. Cite the changed
`path:line` and the relevant rule, give a triggering input or sequence,
explain the observable consequence and suggest the smallest correction.
Group repeated symptoms of a single cause. Keep preferences and unrelated
cleanup out of blocking findings.

An example finding might read as follows.

> **`ExampleList.tsx:42` · [State ownership](frontend/state.md)**
>
> Select A, then B. If A finishes last, its response replaces B's rows while
> the heading still shows B. Check the current request ID before updating the
> rows and test both completion orders.

State what you checked and which risks remain unverified. If the outcome
depends on an unknown assumption, ask a focused question.
