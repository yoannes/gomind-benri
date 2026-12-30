# Autopilot & Code Rules

## Autopilot flows

Autopilot runs an ordered sequence of repository skills, workspace waits, and
built-in Code Reviews in an existing workspace on the server—even after you
close the desktop app.

1. Open the **Autopilot** tab on your project dashboard and click **New flow**.
2. Add steps:
   - **Skill step:** Pick a repository skill (`.agents/skills/<name>/SKILL.md`),
     agent harness (`claude`, `codex`, or `agy`), and concrete expected output.
   - **Code review step:** Runs Benri's built-in rule-based branch review
     (optionally with automatic fix-and-commit passes).
3. Choose an **evaluator agent** for skill steps and save the flow.
4. On any workspace card, click **Autopilot**, pick the flow, verify the provider
   accounts for the run, add context/prompt, and click **Start Autopilot**.

### Handling blockers & rechecks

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

## Protecting `code-rules/` on Linux (Bubblewrap)

On Linux project servers, install the `bubblewrap` package (`/usr/bin/bwrap`
with user/mount namespace support). Benri runs every Linux agent and managed job
inside Bubblewrap with `code-rules/` mounted read-only—there is no unsandboxed
Linux fallback. Edit rules through **Project settings → Code Rules** so changes
are saved outside the agent process.
