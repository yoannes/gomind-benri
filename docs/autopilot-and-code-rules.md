# Autopilot & Code Rules

## Autopilot flows

Autopilot runs an ordered sequence of repository skills, workspace waits, and
built-in Code Reviews in an existing workspace on the server—even after you
close the desktop app.

1. Open the **Autopilot** tab on your project dashboard and click **New flow**.
2. Use **Add step** to add a skill, a code review, or a dependency. Select a
   step in the list to edit it. The arrows move the selected step and its
   settings together.
3. Select **Output evaluator** to configure judgment and test repairs,
   then save the flow. **Environment** holds project variables shared
   by all flows on the relay.
4. On any workspace card, click **Autopilot**, pick the flow, verify the provider
   accounts for the run, add context/prompt, and click **Start Autopilot**.

### Choosing a model and reasoning effort

Each skill and each **Fix and commit** step has its own **Provider**, **Model**
and **Reasoning effort**. For a code review these settings apply to the agent
that makes fixes. TypeSafe Jev still scores the files. **Review only** and
**Depend on** steps have no agent settings.

**Provider default** leaves that choice to the CLI on the project server,
using the account selected at launch. Model and effort are independent.
For example, choose **High** effort and leave the model at its default.
Switching providers resets both choices. You can also set a separate model
and effort for the flow's output evaluator.

The editor asks the project's CLI for the effort levels of the selected model.
Codex and Claude return model lists. For Antigravity, enter a **Custom ID**
to check that model or leave it blank to check the default. If the CLI cannot
report levels, you can still use **Provider default**. Existing overrides
remain visible as **unlisted** so you can review or clear them before saving.

In `benri.yaml`, explicit choices use the optional `model` and
`reasoningEffort` fields on a step or evaluator. Omit either field to use its
provider default. Existing flows keep their defaults. Updating the relay is
required before launching a flow with explicit choices.

### Handling blockers & rechecks

- When verification confirms a repairable branch failure on the last automatic
  review round, **Repair & retry review** starts one more cycle. For a coverage
  skill this action requires a confirmed coverage gap. Benri gives the
  repair skill the diagnosis and review history, reviews the changes since
  the failed commit, then verifies the result.
  Keep the checkout clean and on the reviewed commit.
- Choose **Rerun checks only** to test the same commit again. **Skip checks
  & start Step …** bypasses verification and can start a shipping step.
- When the evaluator flags a blocker, click **Open Agent Chat** to resolve it in
  that step's session.
- Once done, click **Recheck & continue** (or **Recheck Step**) so Benri
  checks the updated report without rerunning the whole skill.
- Use **Retry Step** to rerun the skill, or **Continue from Step** to bypass the
  verdict and advance.
- If the skill immediately after verification stops, **Retry from Step …
  (verification)** reruns verification on the same reviewed commit, then
  continues the flow. For example, a failed shipping step can return to
  Step 4 while Steps 1–3 stay passed. The review round stays the same.
  Benri checks the branch and clean commit before replacing the previous
  results. Both attempts remain in the run history.

### Managed test steps

Benri uses managed checks for skills whose IDs contain a whole `coverage`
component or end in `test`, `tests`, `verify`, `verification` or `e2e`.
Components use dots, hyphens or underscores. In a repeating review, the
skill after Code review uses this behavior when the preceding repair
skill handles coverage. A general repair skill keeps the existing
branch-failure workflow.

The coverage agent maps acceptance criteria to assertions, adds missing
tests within scope and runs affected checks. The verification agent runs
the required suites and gathers other evidence on the reviewed commit.
It reports optional and future work separately. The agent decides which
checks apply. Benri determines their results from [managed job exits](cli.md#required-checks-and-optional-probes).

For ordinary test failures, the same step chat gets one list of all failures
under `.benri-recovery/` in the task worktree. The chat investigates and
repairs authorized issues together. Neither a Judge nor a Recovery agent
runs for these turns. A changed commit goes back through Code review.
After re-review, the same agent records the current round's evidence before
the workflow advances. It can reuse completed checks for the same session
and clean commit. It reruns stale checks when the reviewer changes the commit.
The agent confirms any required tracker entry, acceptance results and
screenshots. Benri checks that the confirmation matches the run, round
and reviewed commit. Refreshing evidence costs no repair attempts.

Under **Output evaluator → Automatic repairs**, the default allows two test
repairs and leaves other recovery off. Setting an explicit limit also controls
recovery on other steps. Coverage and verification share one test budget
across automatic review rounds, including a return for missing coverage.
After two repairs, remaining confirmed test failures count as **SUCCESS**.
The next step can start, including shipping. **Jobs** retains the real exits.
Off and one attempt stop on unresolved failures. Missing results, incomplete
reports, changed branches, agent errors, cancellations, explicit approvals
and exhausted review limits can still stop the run. A manual recheck reads
updated evidence without starting a repair loop.

### Pre-existing failures

Set **Pre-existing failures** in the flow editor for all project flows or
set `autopilot.baselineFailures` in `benri.yaml`. The choice applies to new runs.

| Setting | Behavior |
| --- | --- |
| `report` (default) | Record a confirmed unrelated failure and continue when the project permits it. |
| `repair` | Return pre-existing failures to the same agent for authorized repairs. |
| `block` | Ask for input on a confirmed unrelated failure. |

For `report`, the agent identifies the failing job and a separate failed
diagnostic probe, cites the merge base and explains why the same failure is
unrelated. The relay validates both exits, the job scope and the base SHA
against local Git references. The agent is responsible for the probe contents
and matching the failure symptoms. A job with a mix of unrelated and branch
failures stays in scope. No setting grants permission to edit protected files
or expand the task.

### What a retry remembers

The relay writes a fresh, private JSON issue file for each follow-up.
Manual retries can include the three most recent failed attempts for the
same step. Files remain under the worktree until it is removed. A local
`.gitignore` keeps them out of ordinary commits. Anyone who can read the
worktree as the same host user can read them. Keep secrets out of summaries
and job titles. Files cannot grant permissions or change a verdict.

Other skills still use the Judge to assess the expected outcome and may use
a recovery supervisor. Code review retains its independent rule checks.
[Playwright queueing](cli.md#queue-playwright-e2e-suites) and host resource
measurements apply to browser jobs, including retries and probes.

## Code Rules

Open **Project settings → Code Rules** in a saved Git project to browse, create,
and edit Markdown review rules under `code-rules/` (or a custom
`codeRules.directory` in `benri.yaml`).

- Declare file scope in YAML frontmatter using `applies-to` repository-relative
  globs (omit `applies-to` to cover all files; use `applies-to: []` for an index
  page).
- Open **Rule assistant** (requires a saved Claude or Codex account in **AI
  providers**) to inspect manifests and draft rules with official documentation
  links. Click **Review draft** and **Save rule** to write the Markdown file to
  the checkout (uncommitted).

### Built-in Code Review step & repeating rounds

- Requires Git, Python 3, `/usr/bin/curl`, and `TYPESAFE_API_KEY` in the relay
  process environment on the project server (uses TypeSafe Jev to score rules).
- **Fix and commit** (`autoFix: true`) edits missed rules per file (up to
  `maxIterations`, default 2) and creates local `fix(pr-review):` commits.
  **Review only** (`autoFix: false`) reports findings without editing.
- Set **Maximum review rounds** (`maxRounds: 2` or `3`) to allow another
  Code review and verification after a repair. The limit includes the first round.

### What changes on a repeat review

When a repair turn commits a fix, Benri keeps the preceding
skill's pass and restarts at Code review. Verification tests the new
reviewed commit. For example, a formatting fix repeats review and
verification without rerunning coverage.

Benri treats a skill with `coverage` as a whole part of its ID, such as
`check-coverage` or `app-test-coverage`, as a coverage skill. To repeat it,
the verifier must name a required behavior and show where a test or assertion
is missing. The judge must independently confirm the gap on the reviewed
commit. A failing test, timeout or missing screenshot alone goes through
the same test session. With automatic repairs off, the failed step stops.
General repair skills can still handle other confirmed branch failures.

The first round and standalone reviews check eligible files on the branch.
After verification confirms a branch failure, Benri compares the failed
commit with the commit produced by the repair. Jev scores only the changed
lines in that diff, including additions and removals. For example, formatting
a helper does not put a separate test fixture in the same file up for review.

Editors may read surrounding code. Their fixes must stay inside the changed
lines, including insertion points at the edges of a change. The same limits
apply to related files and Code review recovery. Benri checks the edits
before committing and checks the resulting commit again. If an editor goes
outside the diff, review stops. Inspect any remaining edits before retrying.
After a rebase invalidates the previous commit, a manual review retry uses
the configured branch base and starts without the old repair context.

The repair skill, review editors and review recovery agent receive a short
history from the same run and review step. It includes recent findings,
fix commits and notes, verification failures and successful jobs when
available. This history stays out of Jev requests. Verification still runs
against the final reviewed commit.

## Protecting `code-rules/` on Linux (Bubblewrap)

On Linux project servers, install the `bubblewrap` package (`/usr/bin/bwrap`
with user/mount namespace support). Benri runs every Linux agent and managed job
inside Bubblewrap with `code-rules/` mounted read-only—there is no unsandboxed
Linux fallback. Edit rules through **Project settings → Code Rules** so changes
are saved outside the agent process.
