# Autopilot & Code Rules

## Autopilot flows

Autopilot runs an ordered sequence of repository skills, workspace waits, and
built-in Code Reviews in an existing workspace on the server—even after you
close the desktop app.

1. Open the **Autopilot** tab on your project dashboard and click **New flow**.
2. Use **Add step** to add a skill, a code review, or a dependency. Select a
   step in the list to edit it. The arrows move the selected step and its
   settings together.
3. Select **Output evaluator** to configure the agent that checks each skill's
   output, then save the flow. **Environment** holds project variables shared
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

- When verification confirms a branch failure on the last automatic review
  round, click **Repair & retry review** on the failed step. Benri gives the
  repair skill the diagnosis and review history, reviews the changes since
  the failed commit, then verifies the result. Each click starts one cycle.
  Keep the checkout clean and on the reviewed commit.
- Choose **Rerun checks only** to test the same commit again. **Skip checks
  & start Step …** bypasses verification and can start a shipping step.
- When the evaluator flags a blocker, click **Open Agent Chat** to resolve it in
  that step's session.
- Once done, click **Recheck & continue** (or **Recheck Step**) so the evaluator
  reviews the updated report without rerunning the whole skill.
- Use **Retry Step** to rerun the skill, or **Continue from Step** to bypass the
  verdict and advance.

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
- Set **Maximum review rounds** (`maxRounds: 2` or `3`) to repeat the
  preceding repair skill, Code review, and following verification skill when
  verification reports a confirmed branch failure.

### What changes on a repeat review

When Recovery commits a fix after a repeating Code review, Benri starts
the next round at the preceding repair skill. That skill runs on the
recovered commit and refreshes coverage. Code review includes the
Recovery fix and any additional repairs. Verification runs on the new
reviewed commit. A standalone review has no preceding repair skill and
restarts at Code review.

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
