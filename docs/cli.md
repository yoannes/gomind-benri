# Track Autopilot work with the Benri CLI

Run `benri` on the project server. The desktop continues to use its relay
connection. Both clients use the same Rust executable and read the same
job records and Autopilot snapshots. A running skill can report progress
while the desktop is closed.

## Identify a run

Inside a Benri step or one of its jobs, run the following commands.

```sh
benri context --json
benri autopilot status --json
```

Use **`result.autopilot.runId`** to follow a run across steps, reconnects
and retries. Use **`runId`, `stepIndex`, `attempt`** together to identify
one execution of a step. The index starts at zero and attempts start at
one. Each retry gets its own session and starts with empty progress.
Rechecking a failed step archives the previous verdict while reusing the
step's chat session.

An example of the `result.autopilot` field follows.

```json
{
  "runId": "benri-auto-0123456789abcdef",
  "flowId": "review",
  "flowName": "Review",
  "stepIndex": 0,
  "skill": "review-checks",
  "attempt": 2,
  "role": "step"
}
```

Context also returns the project, worktree path, branch, session ID, shared
member ID, provider, job ID and supported features. Fields without a value
are null. An ordinary terminal has no bound Autopilot, even if a run is
active in the same workspace. Find the run explicitly to inspect it.

```sh
benri autopilot list --json
benri autopilot status "$run_id" --json
benri job list --run-id "$run_id" --json
```

The list includes up to 100 recent unarchived runs in your workspace.
An active step can inspect its own run and its own attempt's jobs.
A terminal can inspect your retained jobs across attempts in that workspace.

For a repeating Code review, `benri autopilot status --json` includes
`reviewRound` on the `code_review` entry in `result.steps`. Its `number`
starts at 1 and `limit` includes that first round. The `since` field in a
later round identifies the previous failed commit. A manual Code review
retry after a rebase omits `since` if that commit is no longer an ancestor
and uses the configured review base instead. After native review
passes, `reviewedHead` identifies the commit to verify. Use the run ID and
round number to match coverage and verification evidence. Retrying an
individual step increments its attempt while keeping the same round.

## Run a foreground command

```sh
benri job run --title "Dashboard checks" --request-id "$request_id" -- bun run check
benri job status --request-id "$request_id" --json
benri job list --json
benri job status "$job_id" --json
benri job stop "$job_id"
```

Choose a unique request ID per intended launch. Use up to 80 ASCII letters,
digits, dots, underscores or hyphens. If the reply is lost, look up that ID
before deciding what to do. Reusing an ID while its record exists returns
`already_started` or `request_conflict`. Benri never retries a launch.
The relay limits each job registry to 64 active jobs and 320 records in all.
Deleting a parent session removes its job history.

The command after `--` runs in the verified worktree with the
relay's environment and the parent agent's selected provider settings.
Shell aliases and local exports from the calling script are unavailable.
Use stdin for input. The CLI preserves stdout, stderr and the command's
exit status. It uses 125 for CLI errors, 126 or 127 for launch failures
and 130 for cancellation. A command can also return these codes itself.
Use job status for the recorded outcome, signal and cancellation reason.

On Linux the supervisor applies [Bubblewrap](../README.md#protect-code-rules-on-linux)
to each job. An agent and its nested jobs share `$TMPDIR` for the duration of
that turn. Use it to exchange temporary files. Each sandbox has its own
`/tmp` and `/run`, so host sockets such as Docker's may be unavailable.

Use foreground processes that stay in their process group. The supervisor
stops the group if the caller disconnects, the session ends, the run is
cancelled or access is revoked. Closing a desktop view only unsubscribes
it. Benri shows jobs under their parent terminal, agent or Autopilot step.
You can stop an individual job there. Standalone SSH jobs have no parent
tab. Use the CLI to inspect or stop them. Shared activity shows which
workspaces have running jobs.

## Required checks and optional probes

On managed test steps, Benri recognizes common test runners automatically.
Use `--check` for required scripts, including wrappers, and `--probe` for
optional diagnostics. Put either flag before the command separator.

```sh
benri job run --check --title "Required suite" -- ./scripts/run-suite
benri job run --probe --title "Reproduce timeout" -- go test -run TestTimeout
```

Probes remain in Jobs and use the same browser queue. A probe cannot
replace a required rerun. Rerun the same command and selectors. For
browser jobs the numeric worker count may change. The relay compares
the clean Git commit at launch and completion.

Benri asks the agent to end its report with a single line like this.

```text
BENRI_CHECKS {"status":"complete","required":2,"summary":"Both required suites ran. Screenshots recorded."}
```

For managed verification in round 2 or later, the prompt supplies a
`verification` object with `runId`, `round`, `head` and, when applicable,
`manualAttempt`. Include it in the final JSON object after confirming the
required evidence for that round. Cite the matching tracker record in
`summary` when the project requires one. Earlier job results on the same
commit can still count, but an earlier round's report cannot confirm the
new round.

`required` counts distinct outermost required commands, including failures.
For example, a single `--check` wrapper that launches 11 jobs reports
`"required":1`. Nested jobs remain visible in Jobs. Benri includes their
unresolved failures in the repair file. Rerun the same wrapper after a
repair. A standalone rerun of one child cannot clear the wrapper's failure.
Jobs launched by an optional `--probe` stay outside the count.

Use `needs_input` for a permission or decision and `blocked` for incomplete
work. The relay reads the actual job exits. It checks the count and requires
at least one job for verification. A coverage audit can report zero when
no checks apply.

## Queue Playwright E2E suites

`benri job run` automatically queues recognized browser E2E commands, including
retries. The relay advertises `playwrightQueue` in `benri context --json`.
Use a fresh request ID for each intended launch.

```sh
benri job run --title "Browser tests" -- bunx playwright test
benri job run --title "Dashboard E2E" -- bash e2e/run.sh run --target dashboard
benri job run --title "App tests" -- npm run test:e2e
```

The default is **one suite at a time** across projects, worktrees and members
using the same relay host account. Jobs start in arrival order. Other host
logins with independent home directories have separate queues. Each suite
keeps its own Playwright worker settings.

Benri reads the command arguments. It recognizes `playwright test` directly
and through common package runners, `e2e run`, `e2e/run.sh run` and common
package scripts such as `test:e2e` and `e2e:dashboard`. Full and mixed suites
take a slot. Explicit API-only or relay-only targets, test listings, builds
and unit tests run independently. Job titles have no effect.

Benri does not inspect project files or intercept commands outside
`benri job run`. For a custom script or complex shell command that hides
the browser launcher, use `benri job run --title "Browser tests" --resource playwright -- ./custom-suite`.
If a script launches its own Benri jobs, queue only the browser command
inside it. A second reservation under a job holding a slot returns
`nested_resource` to prevent deadlock.

The job list shows queue position, the host limit and a **Stop** action.
The CLI remains connected while waiting. The suite starts its own timers
only after admission. Allow for queue time in any outer command deadline.
Stopping a waiting job removes it without launching the command. The relay
checks workspace identity and permissions again before launch. The host
accepts up to 128 Playwright reservations including active suites, subject
to each registry's existing job limit.

### Set the host limit

The relay host account can put an integer from 1 through 16 in
`~/.local/share/benri/playwright/limit`. A missing file selects 1.
Invalid settings block admission. To allow two concurrent suites, run
the following as the host account in a trusted terminal.

```sh
dir="$HOME/.local/share/benri/playwright"
mkdir -p -m 700 "$dir"
printf '2\n' > "$dir/limit.new" && mv "$dir/limit.new" "$dir/limit"
```

Waiting jobs pick up changes automatically. Lowering the limit lets
existing jobs finish before another suite starts.

### Inspect saved resource logs

Use `benri job list --json` or `benri job status "$job_id" --json` for the
`playwright` summary. Compare `waitMs` with `runMs`, the number of suites
active at arrival and admission, peak one-minute host load and online CPU
count. Linux also reports peak CPU use, peak I/O wait and minimum available
RAM in MiB. Unavailable readings are null. These are host-wide observations.
Other processes can contribute to high load.

The relay writes private JSON Lines on the project host at enqueue, start
and completion, and about every 10 seconds while waiting or running.
Queue samples are excluded from run peaks. The event records contain an
opaque job ID, Unix time in seconds, numeric readings, queue details and
outcome. They omit commands, titles, paths, identities and test output.

- Personal projects use `~/.local/share/benri/playwright-logs/events.jsonl`.
- Shared projects use `playwright-logs/events.jsonl` under each member's
  project storage directory on the host.

At 4 MiB the current file rotates to `previous.jsonl`, replacing the previous
generation. The logs survive session deletion. Archive the files locally
before rotation to retain a longer history. A write failure sets
`logIncomplete` and preserves the command's exit status.

## Report progress

Only the current step and its managed children can send updates.

```sh
benri autopilot progress --stage verification --completed 9 --total 11 \
  --message "Checking dashboard build" --json
```

The relay checks the live session, member, run and attempt. A progress
command cannot select a run. The latest report for each stage appears in
the desktop with a timestamp and count. Use up to 32 stage names of 64
bytes each, messages of up to 320 bytes and nonnegative counts with
`completed <= total` and `total > 0`. Keep secrets out of titles and
messages. Job history stores metadata and a digest for duplicate detection.
The job registry does not save command arguments or output.

Progress is informational. A report of 100% cannot advance a step.
The normal exit checks and evaluator still decide the outcome. If a
report fails, handle it separately from the underlying work. Existing
scripts must call these commands to display stages and managed jobs.

## Connect from a script or SSH

New Benri terminals and agent turns receive `benri` on their initial
`PATH`. Use `"$BENRI_CLI_COMMAND"` if a shell startup script changes it.
The relay also sets `BENRI_SESSION_ID`, `BENRI_WORKTREE_PATH` and, where
applicable, `BENRI_AUTOPILOT_RUN_ID`, `BENRI_AUTOPILOT_STEP_INDEX`,
`BENRI_AUTOPILOT_ATTEMPT` and `BENRI_JOB_ID`. Treat these as hints.
Use the verified context for decisions. Keep the session environment
private. Stale connections fail closed. Evaluators have no CLI access.

[Shared project setup and join](shared-relay.md) save the approved host
identity and Git profile under each login and create `~/.local/bin/benri`
when the name is free. If the name is already taken, use
`~/.local/share/benri-host/benri`. No shell startup file is changed.
Use the checkout path visible to the host. With multiple saved projects
supply `--project`. The workspace defaults to that checkout.

```sh
benri --version
benri --project /srv/demo --workspace /srv/worktrees/feature context --json
```

The host verifies the SSH member through the existing local socket. Shared
commands still run as the host account. Only invite people you trust with
that account's files and credentials.

On an existing installation, the host can open **Project settings → Server → Relay**
and choose **Update relay** when jobs are idle to upload the bundled binary,
restart the shared relay listener and save the previous version as
`relay.previous`. Alternatively, applying team access with the current
member list stages the new relay without stopping a running listener, and
reopening the project as the host activates it once the old listener stops.
Guests can join with the updated desktop to install their CLI profile. Start
fresh terminals or agent turns after the upgrade. Check `context --json` for
server capabilities.

With `--json`, queries and progress return a single object with `version`
set to 1, `ok` and either `result` or `code` and `error`. For `job run`,
place any output-format flags after `--` so the child handles them.
