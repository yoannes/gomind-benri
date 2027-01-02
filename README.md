# ![Benri](docs/benri-header.png)

Benri is an open-source desktop app for building software with AI agents on a remote server. Designers and engineers can work on the same issue, test the same code and review the same live preview.

**Our goal is for Benri to be the only agent you need to talk to.** You describe the outcome and decide what to ship. Benri coordinates the agents that implement, test and review the change, then brings you the results and any decisions that need your input.

Today, you can [share a workspace](docs/shared-relay.md) and [coordinate agents with Autopilot](#coordinate-agents-with-autopilot). Teams can also use [GoMind as a shared context database](#keep-a-task-up-to-date-in-gomind) to keep decisions and progress with each task. Connecting GoMind is optional.

![Benri dashboard showing the Atlas project, remote host metrics, Git worktrees and containers](docs/dashboard.png)

*The dashboard above uses simulated data.*

## How design and engineering work together

Use one dedicated VM for a trusted team. Give independent tasks separate workspaces. When design and engineering are working on the same issue, share one workspace and start with a task that explains the problem, the desired behavior and how to check it.

> **Keep the search query when a request fails.** Today a timeout looks like an empty result. Show “Try again” and keep the query. Retrying should run the same search. Show “No results” only when a successful search returns zero matches.

1. A **designer** opens the task workspace, asks an agent to build the error state and checks it in the project's preview.
2. An **engineer** opens the same workspace in a separate session, sees the designer's uncommitted changes, fixes the API error handling and runs the tests.
3. The **designer** triggers a timeout in the same preview, tries the button and adjusts the wording. Neither teammate needs to push, pull or start a second preview to try the other's changes.

Each person connects with their own SSH login and Git identity. The [shared relay](docs/shared-relay.md#hand-off-work) runs their sessions under the SSH account that shared the project. Check **Team activity** before taking over. Everyone shares one staging area, so take turns committing and use **Review staged changes** to see what will go into each commit.

When the branch is ready, [publish with the Benri GitHub App](docs/shared-relay.md#connect-github). Git keeps each person's commit authorship. You can also approve a single agent turn to push its branch after you close your laptop.

## What you need

Connect to a Git checkout over **SSH** or **Tailscale**. You can monitor worktrees without a GoMind account or a container runtime. Add integrations as you need them.

| To see or do this | What you need |
| --- | --- |
| Find branches and worktrees, including ones created outside Benri | Git on the server and the absolute path to a checkout |
| Share a worktree and an existing preview with trusted teammates | A [shared Linux relay](docs/shared-relay.md#set-up-the-first-project) and a personal SSH login for each teammate |
| Fetch, push or open a pull request on GitHub | [Connect the GitHub App](docs/shared-relay.md#connect-github) once per shared checkout. No GoMind account or personal access token is required. |
| Run a sequence of agent skills | A connected relay, the project's skills, the agent CLIs used by the flow and [Bubblewrap on Linux](#protect-code-rules-on-linux) |
| Inspect container health, resource usage, restarts, ports and live logs | Access to Docker or Podman on the server |
| Link tasks to worktrees and create workspaces from tasks | A GoMind collection and a [task workflow](#map-a-projects-task-workflow) |

## Install on Apple Silicon

Download the `Benri-<version>-arm64.dmg` from [GitHub Releases](https://github.com/yoannes/gomind-benri/releases), open it and drag **Benri** to **Applications**. If there is no published build yet, [run from source](#run-from-source).

Signed builds check GitHub for updates at launch. Choose **Download** to get an update, then **Restart and Install** when your work is saved. **Later** leaves Benri running. Use **Benri → Check for Updates…** to check again or finish installing a downloaded update. This requires public access to the releases. Development and unsigned builds skip these checks.

## Run from source

On Linux or macOS 13 or later, install Git, Bun, Node.js 22.12 or later, a native build toolchain and Rust via rustup. See the [setup guide](CONTRIBUTING.md#set-up-a-checkout) for details. Run these commands from the repository root.

```bash
bun install --frozen-lockfile
bun run build:relay
bun start
```

For development, use `bun run dev` in place of `bun start` for renderer hot reload. Rebuild the relay after Rust changes. The build includes Linux x86_64 and ARM64 relays. On macOS it also includes a relay for the build machine's architecture.

## Choose a theme

Open **Settings** next to **Auto-sync** at the bottom of the sidebar. Under **Appearance**, select a preview to apply the theme immediately to every project, including open chats and terminals. Benri remembers your choice on this device. Select **Benri Dark** to restore the default.

## Connect a repository

> [!IMPORTANT]
> **Test connection** checks access without installing the relay. By default, **Add project** connects to the server and installs or updates `benri-relay` under `~/.local/share/benri/` on the remote account. Only add a host you have permission to manage. Read the [security notes](SECURITY.md#before-connecting-a-project) first.

To share one worktree and preview with trusted teammates, follow the [shared Linux relay setup](docs/shared-relay.md). The host chooses a server, opens **Project** and enables **Share or join a Linux project**, then picks the repository, adds teammates by SSH username and clicks **Set up project**. Setup needs no sudo or permission changes. Teammates add a project with their own SSH login and click **Test connection** to see projects shared with them. Choose **Review & join**, confirm your Git identity and click **Join project**. **Every member can use the host’s files and credentials, even outside the project.** Use a dedicated development VM with trusted teammates.

1. Click **Add Your First Project**. Under **Server**, choose **SSH** or **Tailscale** and enter the connection details. You can use an SSH config alias or select a Tailscale peer.
2. Under **Workspaces**, enter the absolute path of the checkout on the server.
3. Click **Test connection** to check the server and Git access. Once the test succeeds, click **Add project**. The dashboard lists linked worktrees on the next refresh.

Here is a fictional SSH project. Replace these values with your own.

| Field | Example |
| --- | --- |
| Project name | `Atlas` |
| Server address | `devbox.example.test` |
| Username | `dev` |
| Git repository on the server | `/srv/git/atlas` |

Benri runs `git worktree list --porcelain -z` on each refresh. Each project tracks one repository, including worktrees created outside Benri.

**Upgrading from Orca** — Benri reuses the saved checkout path for a remote project. If you used a paired environment or monitored multiple repositories, enter the server path under **Workspaces** and add a project for each additional repository. Existing Git worktrees remain available. Benri does not import external sessions or run Orca setup and archive hooks. Older `workspaceCreate.provider` and `runSetup` settings in `benri.yaml` have no effect.

## Manage code rules

Open **Project settings → Code Rules** in a saved Git project. Benri looks for Markdown files under `code-rules/` on the project server. The file browser needs Python 3.7 or later on that server. You can browse, create and edit rules without a GoMind collection or an AI account.

To use a different folder, add the following optional section to `benri.yaml`. The repository `benri.yaml` takes precedence over the fallback copy saved in Benri.

```yaml
codeRules:
  directory: docs/review
```

Each rule can declare its scope in YAML frontmatter. For example, a rule for React components might start with the following lines.

```markdown
---
applies-to:
  - "ui/src/**/*.tsx"
---
# Form labels

Give every input an accessible label.
```

Patterns are relative to the repository root. Omit `applies-to` to cover all files. Use `applies-to: []` for an index page that matches none. Expand the match count to see example paths from the checkout.

For help drafting, save a Claude or Codex account in **AI providers** and open **Rule assistant**. The agent can inspect project files and search public documentation. Ask it to suggest rules for the stack or check an existing rule. Review the detected versions, scope and cited recommendations before saving. Benri checks for a documentation link. The agent is responsible for choosing the official source.

**Review draft** opens a proposal in the editor. **Save rule** writes one Markdown file to the displayed checkout and leaves it uncommitted. If a file changed elsewhere, copy your draft and refresh before reconciling the changes. **Clear chat** removes the conversation from Benri and keeps all saved rules.

### Protect code rules on Linux

Install the `bubblewrap` package on the Linux project server. The relay needs `/usr/bin/bwrap` and permission to create user and mount namespaces. Benri checks this at launch and has no unsandboxed Linux fallback. An older shared relay must be updated before starting agents. Stop and restart any agents or Autopilot runs that were already active during the upgrade.

Every new Linux agent runs in Bubblewrap, including Autopilot steps, evaluators, chat prompts and commands started by `benri job run`. Work agents can edit the checkout and use Git. Benri mounts the checkout's `code-rules/` read-only, creating an empty directory if needed. Use ordinary files and directories there. Symbolic links, hard links and trees over 4,096 entries prevent launch.

To update a rule, open **Project settings → Code Rules**, edit it or review an assistant draft, and click **Save rule**. The assistant only reads the checkout. Benri saves the approved file outside the agent process.

This first policy protects the literal `code-rules/` directory. A custom `codeRules.directory` changes the Settings location only. Keep repository hooks and CI checks for Git changes, other rules paths and edits made outside Benri. Interactive terminals and macOS project servers retain their existing access. The sandbox allows network access and can read host files, so continue using a dedicated account.

## Remove the remote relay

These steps apply only to the personal relay. [Shared projects](docs/shared-relay.md#manage-access) use a separate installation.

Saved projects reconnect when Benri opens and can reinstall the relay. Deleting a project disconnects it but leaves remote files and detached sessions in place.

1. Finish any sessions you no longer need. Remove projects that use the same server account from each Benri client, or quit those clients before uninstalling.
2. In a shell on the **remote server**, signed in as that account, remove the executable and its checksum.

```sh
rm -f "$HOME/.local/share/benri/benri-relay" "$HOME/.local/share/benri/benri-relay.sha256"
```

This leaves `~/.local/share/benri/users/` and `~/.local/share/benri/sessions/` intact. They can contain private account credentials and session history. Review them separately before deleting any data.

## Recover saved projects

Benri keeps project settings in `projects.json` in its desktop app data directory. If Benri cannot read the file or validate the project list, it stops before opening the dashboard and shows the file path. If you edit or restore the file while the dashboard is open, restart Benri to load your changes before saving.

- Check the permissions or restore a known good backup, then click **Retry**.
- Choose **Show File and Quit** to locate the file. Keep a copy before editing it. To start with an empty list, move the file out of the app data directory and reopen Benri.

## Check a workspace

Select a workspace in the sidebar to open its **Overview** tab. When a GoMind task is linked, the sidebar shows the task title and keeps the workspace name in its label and tooltip. The working tree shows the branch and changed files. Ahead and behind counts use the checkout's local view of its upstream.

**Branch commits** shows everything added since the branch started, including merge commits and the individual commits they brought in. Use **Older** and **Newer** to browse five commits at a time. Task chat gets the latest five. Merging the branch back into `main` leaves its history visible.

Benri reads the starting commit from the branch's local Git reflog. If the creation entry is unavailable or the checkout started from an existing remote branch of the same name, Benri estimates the split by following the first parent of each commit on the branch and on `main` or the locally cached `origin/main`. The panel identifies estimates and reports when it can't find a starting point. On `main` or a detached checkout, **Recent commits** shows the latest five commits. Refreshing the panel doesn't fetch from a Git remote.

If the [task workflow](#map-a-projects-task-workflow) links a GoMind task, the tab also shows its details, parent or subtasks, dependencies and up to three recent comments. To display a description, map `gomind.fields.description` to the corresponding predicate in your collection. It supports the same `predicate` and `locale` options as `title`. Map `gomind.fields.parent` (for example `predicate: parent`) to show parent and subtask context on workspace cards, the sidebar, Overview, **No workspace** and Task Chat.

Choose **Ask agent** in the lower right of Overview to discuss the linked task. Task chat requires a connected relay and a saved project account under **AI providers**. Use the agent menu below the message box to switch between saved project agents before or between questions. Select **Manage AI providers** to set up another agent. Each reply shows which agent answered.

Choose **New** to start a separate conversation about the same task. Use **History** to resume a chat by its first question or delete it with the trash button. When you return to the workspace, **Ask agent** opens the conversation with the most recent reply. Closing the popup keeps drafts and pending questions active. Leaving Overview discards drafts and stops waiting for pending replies.

Benri encrypts completed exchanges on this device using the operating system’s secure storage. History is separate for each GoMind user, project, workspace and task. If secure storage is unavailable or a save fails, a warning tells you that recent changes will be lost when you quit Benri. Benri keeps up to 100 conversations per task and 200 replies per conversation, with a 4 MiB storage limit per task. It asks you to make room before reaching that limit.

Switching agents keeps your draft and sends nothing until you submit your next question. The selected agent receives the task details, available recent comments, a Git summary when available and up to six recent exchanges from the **current conversation**, including replies from other agents. Long messages are shortened. Benri asks the agent to stay on this task and answer without making changes.

Open a session from the list or start one from the header. Switching back to **Overview** leaves your sessions running.

## Keep a task up to date in GoMind

If your team uses GoMind, [link the task to its workspace](#map-a-projects-task-workflow). On the workspace card, change the task status as work moves forward. Open **Comments** to read recent updates and, when the workflow allows it, post a handoff. Include what changed, why the team chose it, what you verified and what still needs attention.

> We found that returning an empty list on timeout hid service outages. The API now reports the error and the UI keeps the query. Tests passed for both a timeout and a successful search with no matches. Design still needs to check the retry button on a narrow screen.

### How agents will use shared context

We plan to have Benri draft updates at milestones, such as a design decision, a failed check or a handoff. Each update should link to the work or test result that supports it. The team can review the draft and decide what to save in GoMind.

When the next task starts, Benri should look up relevant decisions and past failures in GoMind and show agents the original context. An agent working on search suggestions could then see why the team stopped treating timeouts as empty results and reuse the same test cases.

## GoMind sign-ins

Benri uses the operating system’s secure storage to encrypt each project's GoMind access token, refresh token and OAuth client secret. If encryption is unavailable, the sign-in stays in memory until you quit Benri. Project settings indicate when you need to sign in again after restarting.

On first launch after upgrading, Benri replaces previously unencrypted credentials with encrypted ones where possible. Otherwise it removes them from disk and keeps the current session in memory. If you suspect someone accessed an old copy or backup, revoke the affected authorization and reconnect.

## Map a project's task workflow

Benri supports different task structures within GoMind collections. Each project's `benri.yaml` defines how to recognize a work item, find its fields, group its statuses and link it to a checkout. The YAML keys are Benri's interface. The values come from the project's conventions.

**Settings → Task workflow → Draft with AI** uses the selected collection's schema, index, sample entities and repository notes. The agent receives a blank mapping and a guide to each setting. It infers which entities represent work items and which are related records. Review the draft before saving, especially the status and comment mappings. **Load example** shows one possible workflow for manual editing.

For example, a collection might store work under `story:dept/webLogin`, use a field named `phase` and track no comments.

```yaml
version: 1
gomind:
  collection: board
  indexSubject: guide:board
  entityType: story
  taskIdPattern: '^story:dept/(.+)$'
  fields:
    title: summary
    status:
      predicate: phase
      label: Stage
    assignee:
      predicate: assigned_to
      label: Owner
    comments: false
    updatedAt: false
  statuses:
    queued: [Proposed, Ready]
    active: [Building]
    done: [Shipped]
  statusLabels:
    Ready: Ready to start
    Building: In Progress
  writes:
    changeStatusPredicate: false
workspaceLink:
  branchPattern: "feature/{id}"
  namePattern: "{id}"
workspaceCreate:
  allowedStatuses: [Ready]
  statusAfterCreate: null
  skill:
    arguments: "{id}"
```

This maps the ID to `webLogin` and the branch to `feature/webLogin`. The first capture group preserves the ID's case. Use `{id_lower}` or `{id_upper}` only where the project needs a case conversion. Benri uses the original subject for updates.

Add an optional `label` to any enabled field in `gomind.fields` to choose its display name on cards, in workspace details and in filters. In this example Benri shows **Stage** and **Owner** while GoMind still uses `phase` and `assigned_to`. Use a single line of text. Omit `label` or leave it blank to keep Benri's usual wording. Shorthand mappings such as `title: summary` still work.

Use `gomind.statusLabels` to give individual status values display names. Here Benri shows **In Progress** wherever the task status is `Building`. Keys match without regard to case, including statuses found only on synced GoMind tasks. Missing or blank labels keep the original spelling. Search accepts both the display name and the original value. Workflow rules, saved filters and GoMind updates keep using the original values.

- Map your collection's status names under `gomind.statuses`. Missing groups are empty, including when the whole mapping is absent. By default, queued and active statuses allow automatic actions on creation, and terminal statuses populate `attention.staleStackStatuses`. An explicit empty list disables the corresponding behavior.
- **Stale workspaces** groups workspaces whose task status appears in `attention.staleStackStatuses`. Statuses mapped to `gomind.statuses.done` qualify even without running containers. Other listed statuses require a running container. Active agents, Autopilot runs and requests for input take priority.
- **Tasks without a workspace** shows synced tasks with a status and no matching checkout. The default list omits statuses in `gomind.statuses.done` and `attention.hideUnlinkedStatuses`. New GoMind statuses appear automatically. To find a completed or hidden task for workspace creation, choose **View all**, clear filters and search by ID or title.
- With explicit `gomind.fields`, include the optional fields your project uses. Omitted or disabled optional mappings are skipped. Set `gomind.writes.changeStatusPredicate` only for compatible JSON history and map `updatedAt` only for a writable date.
- Set `gomind.fields.comments` to `false` to disable comments. For linked records, set `comments.subjectPattern` to `null` for read-only access or a pattern such as `"thread:{id}/{index}"` to generate numbered subjects. The legacy pattern is `"comment:{id}-{index}"`. Set unsupported author, creation or backlink predicates to `false`.

## Create a workspace from a task

The project **Overview** previews up to three open tasks without a workspace. Your assignments appear first, with numbered priorities ordered from P0 upward. **Mine** limits the cards to your assignments and remembers your choice for this project.

Use **All statuses** to choose one or more statuses for both the preview and the full list. The filter lists visible workflow statuses in YAML order, including those with zero tasks, followed by additional names found on synced tasks without a workspace. Benri remembers your selection on this device for each project, GoMind collection and account. Select **All statuses** again to clear the saved filter. To search tasks, select **View all** or open **No workspace** from the **Workspaces** tab.

Click a card to open the task page. You can read the full description and recent comments, check related tasks and change the status. **Back to tasks** returns to your place in the list. Use **Details** on the card for a quick preview.

On the task page, **Task chat** replaces **Project chat** and shows the task ID. The agent receives the task details and recent comments without a Git summary. Benri runs the agent in the verified project checkout and asks it to stay focused on the task. This conversation history is separate from project chat and from chat in a workspace created later.

Click **Create workspace** on the card or task page in any status. Once Benri finds the matching checkout, the task moves to the worktree list.

Benri reads `benri.yaml` at the repository root when present. Otherwise it uses the fallback workflow saved in **Settings → Task workflow**. The following example uses a workflow with lowercase branch names.

```yaml
gomind:
  collection: board
  statuses:
    queued: [todo]
    active: [in_progress]

workspaceLink:
  namePattern: "{id}"
  branchPattern: "{id_lower}"

workspaceCreate:
  enabled: true
  worktreeRoot: ../worktrees
  allowedStatuses: [todo, in_progress]
  baseBranch: null
  statusAfterCreate: null
  skill:
    enabled: true
    default: null
    arguments: "{id_lower}"
    agent: claude
    autoRun: false
```

Task `EX-110` creates branch `ex-110` at `/srv/git/worktrees/EX-110` for the example checkout above. The new branch starts at the checkout's `HEAD` unless you set `baseBranch`. Use an absolute or repository-relative `worktreeRoot` and a single directory name for `namePattern`. Benri leaves existing branches and directories untouched.

Benri uses `workspaceLink` to name the workspace and branch and to link the checkout back to its task after refresh.

Set `workspaceCreate.enabled: false` to disable task workspace creation. The `allowedStatuses` list controls automatic status changes and skill launches only. It defaults to the mapped queued and active statuses. Use `[]` to disable both automatic actions. Completed tasks, unmapped statuses and statuses outside the list keep their current status and require an explicit choice to run a skill. To change the status automatically after a confirmed creation, set `statusAfterCreate` to a value from `gomind.statuses`.

## Run a skill in a task workspace

Open the arrow next to **Create workspace** and choose **Create & run skill…**. Pick a skill, agent and account, edit the arguments and review the prompt before starting. For an existing task workspace, choose **+ → Run skill** in the session bar or **Run skill** on its dashboard card. Both skip workspace creation and any configured status transition.

The picker closes immediately and a notice shows the launch progress. If you launch from **+** and wait, Benri selects the new session tab when it's ready. If you keep working, the session opens in the background.

After a confirmed launch, the picker remembers the skill, agent and account locally for this project, GoMind user and collection. Each new task gets fresh arguments from the workflow. Canceling or failing to start leaves the saved choices unchanged. Changing the project server or repository clears them. Automatic launches always use the workflow settings.

Benri reads `.agents/skills/<name>/SKILL.md` in the selected repository on the project server. It verifies the workspace and branch, uses the existing workspace copy when available, and copies a missing skill directory with a local Git exclude entry. A skill can change files, run commands or update a task. Review the selected skill and its arguments before running it.

Set `workspaceCreate.skill.default` to the skill directory name to preselect it when no saved choice is available. For example, `default: start-task` with `arguments: "{id_lower}"` produces `start-task ex-110` for EX-110. The arguments also support `{id}` and `{id_upper}`. Leave `statusAfterCreate: null` when the skill handles its own status changes or waits for setup. An explicit status transition runs before the agent starts.

- With `autoRun: false`, the primary button only creates a workspace. With `autoRun: true` and a default skill, it shows **Create & run** for mapped open statuses in `workspaceCreate.allowedStatuses`. **Create workspace only** remains in the menu. Set `skill.enabled: false` to hide all skill entry points.
- In **shared mode**, select your account under **AI providers** for each agent you use. Choose **Create & run skill…** to launch with your account through the shared relay. Server defaults are available only in personal mode.
- **Server default** uses the server's configuration for Claude, Codex or Antigravity. Choosing a Benri account uses that account's provider configuration. Linux launches require the relay. For a direct SSH launch on macOS, keep the desktop connected for the duration of the run.

If startup fails, **Retry skill** targets the existing checkout. If prompt delivery is uncertain, inspect the workspace before sending another request. Benri never automatically repeats a launch.

## Retry a Claude turn after a usage limit

When Claude reports a reset time in a Benri chat, the project relay retries the interrupted turn once in the same workspace and Claude profile. The composer shows the scheduled time and a **Cancel retry** button. Switching tabs or quitting the desktop app leaves the server timer running. For regular chats with a reset time in the error message, choose **Retry at reset**, or choose **Retry now** to try immediately. If an Autopilot step ends before it can retry, its **Retry step** action is available in the run view.

## Sign in to an MCP server in Claude

In a Benri Claude chat, including an Autopilot step, enter `/mcp` or choose **MCP** in the composer to open the floating panel. Choose **Sign in** beside the server that needs access. Check the site shown in the confirmation, choose **Open browser** and approve access. Return to the panel and choose **Refresh** to check the connection. The chat keeps your unsent draft when you use the panel.

The relay runs `claude mcp login --no-browser` in the chat’s workspace with its original Claude profile. Benri handles the browser callback on this computer and returns it to Claude over the relay. Claude stores the sign-in on the project server. Other profiles and Benri’s GoMind connection have separate sign-ins. A project server and a Claude.ai connector can also require separate approvals.

If the personal relay is too old for MCP sign-in, choose **Update relay** and try **Sign in** again after the chat reconnects. For older shared relays, Benri runs a temporary sign-in process through the authenticated project bridge. That path needs Python 3 on the host. When running from source, run `bun run build:relay` to refresh the bundled binaries.

If browser sign-in fails to start or Claude presents a different link, choose **Open Claude** to use its interactive `/mcp` menu in the same workspace and profile. Select the server and choose **Authenticate**. Open the link Claude displays and, if the browser cannot load the redirect page, paste its address back into Claude. Close the terminal and choose **Refresh**. Benri keeps this terminal out of chat history.

## Coordinate agents with Autopilot

Autopilot runs an ordered sequence of repository skills, workspace waits and built-in code reviews in an existing workspace.

1. Open **Autopilot → New flow** in the project. Choose the steps and the agents that should run them. For example, have one agent implement the retry behavior and another run the regression tests.
2. Give each skill step a concrete expected output. For the test step, ask for the results of the timeout, retry and empty search cases. Choose an evaluator agent and save the flow.
3. On the workspace card, choose **Autopilot** and select the flow. Check the account shown for each provider. In personal mode, choose **Server default** to use the same MCP configuration as a Server default chat in that workspace. A named Benri account has its own sign-ins. Shared projects require named accounts.
4. Add the task and any relevant decisions under **Initial prompt / context**, then click **Start Autopilot**. Account choices apply to this run, including the evaluator and retries. They leave project settings unchanged.

The relay runs the steps in order on the server, even if you close Benri. After a skill finishes successfully, the judge checks the agent's report against the expected outcome. It relies on the reported evidence, so include a test step for behavior you need to verify. If the judge finds a blocker, resolve it in **Open Agent Chat** and have the agent report the result. Once the chat finishes, **Recheck & continue** (or **Recheck Step** on the last step) asks the judge to review the updated report from that chat, ignoring bare `/mcp` sign-in turns. Benri verifies the workspace and chat have not changed; a pass advances the run without rerunning the skill. **Retry Step** runs the skill again, and **Continue from Step** bypasses the verdict and starts the next step.

### Review a branch with Code Rules

Open **Autopilot → New flow** and set the first step’s type to **Code review**, or choose **Add code review** in an existing flow. Put review after a step that leaves its implementation committed and before your tests. It works without a repository skill, GoMind account or separate workflow file.

The project server needs Git, Python 3, `/usr/bin/curl` and `TYPESAFE_API_KEY` in the environment of the relay process. Configure the key on the host and restart the relay. An export in a terminal that the relay never starts won’t reach it. Keep the key out of the repository, prompts and `benri.yaml`. The relay sends matching source files and rule text to [TypeSafe Jev](https://docs.typesafe.ai/api/system-one). Only enable the step for code you can share with that service.

A minimal review flow in the existing `benri.yaml` looks like this.

```yaml
autopilot:
  flows:
    - id: branch-review
      name: Branch review
      steps:
        - type: code_review
          harness: codex
          autoFix: true
          maxIterations: 2
```

- **Scope.** Commit the Markdown rules in the selected worktree’s `code-rules/` folder or the folder chosen by `codeRules.directory`. Benri reads their `applies-to` scopes at launch and verifies their hashes against the reviewed commit. Start a new run if you change the rules. Each review needs a clean, attached branch.
- **Base branch.** Set `baseBranch` to a branch name to override the default. With an origin, Benri uses the branch recorded by `origin/HEAD`, falling back to `main`. Personal relays fetch the base first. On shared projects, refresh the remote references through the project bridge before review. Without an origin, the default is the primary checkout’s branch.
- **Selection.** Benri compares the merge base to the current commit. On the base branch with no commits ahead it reviews the last commit. It skips deleted files, submodules, rule files, protected lint configuration, generated lockfiles, translation catalogs, images, fonts and files touched only by prior `fix(pr-review):` commits. Sensitive paths, unexpected binaries and symbolic links block review. These filters cannot detect every secret.
- **Scoring.** Jev judges whether each rule applies and whether the file follows it. Benri flags a rule when the first probability is at least 0.5 and the second is below 0.5. Up to 20 requests run at once. A missing or invalid score stops the run. Benri makes the decision directly, without a skill evaluator.
- **Fix and commit** is the default. One editor handles all missed rules for its file. Up to six editors work at once. Requests for related files wait until the first queue drains and run only with disjoint edit paths. Benri rescores the assigned rules after the first edit and sends remaining misses to a fresh editor. `maxIterations` allows one to three editing passes and defaults to two. The last allowed edit is left unscored and labeled in the report.
- **Review only** sets `autoFix: false`. Findings stop the flow without launching editors or creating commits. No coding agent account is needed for this step in that mode.

Expand the review in the run view to inspect files, rules, editor chats and local `fix(pr-review):` commits. A linked task supplies the commit’s `Task` trailer. Benri checks the branch, commit and allowed paths before committing. If review stops, inspect any remaining edits before retrying. The step leaves testing, tracker updates, publishing and deployment to separate actions.

### Repeat review after failed checks

Set **Maximum review rounds** in the flow editor or add `maxRounds` to a `code_review` step. The limit includes the first round and defaults to 1. Use 2 or 3 to allow another review and verification after a repair. Choose **Fix and commit** and use skills that are safe to repeat. Keep preparation, publishing and deployment outside those three steps. Repeating reviews cannot share a skill step.

```yaml
steps:
  - type: skill
    harness: claude
    skill: check-coverage
  - type: code_review
    harness: claude
    autoFix: true
    maxIterations: 2
    maxRounds: 3
  - type: skill
    harness: claude
    skill: verify
```

The coverage skill checks the ticket against the tests. Verification runs on the reviewed commit. Benri reads [managed test results](docs/autopilot-and-code-rules.md#managed-test-steps) directly and returns all failures to the same agent. A repair commit repeats Code review and verification. A confirmed missing test or assertion also repeats coverage after the Judge checks the evidence.

The default allows two automatic test repairs across review rounds. After both repairs, Benri records remaining test failures in Jobs, marks the step **SUCCESS** and continues, including to shipping. Choose **Off** or **1 attempt** to stop on outstanding failures. [Project settings for pre-existing failures](docs/autopilot-and-code-rules.md#pre-existing-failures) control how to handle confirmed unrelated problems.

If you rebase after Code review, choose **Retry from Step … (Code review)** on the failed verification step. When the previous round’s commit is no longer an ancestor of the branch, Benri reviews the branch again from its configured base. Verification then runs on the new reviewed commit.

Passing verification advances immediately. Missing evidence, approval requests, cancellations and exhausted review rounds stop the run. If the verifier and judge confirm a coverage gap on the last round, **Repair & retry review** starts one more repair with the diagnosis and review history. Benri reviews the new diff and verifies the resulting commit. Another confirmed failure stops for your decision again.

**Rerun checks only** tests the same commit again. A manual retry keeps the automatic round limit in place. `maxIterations` still limits edits per file within each round. The standalone Code review flow needs no repair or verification skills when using the default single round.

## Remove a workspace

Confirming removal closes the dialog and runs removal in the background while showing a progress notice and disabling actions on that workspace. If removal stops with an error, choose **Review options** on the notice to reopen the dialog with the error and your previous choices. If a removal is unconfirmed, check the workspace list before trying again.

After a successful removal, Benri remembers **Delete local branch if merged** and **Force remove** on this device for the project and GoMind user. Canceling or failing to remove a workspace leaves the saved choices unchanged.

Review **Force remove** before confirming. It can discard uncommitted and untracked files. Linked containers keep running.

## Steer a running agent

When a Benri agent is working, follow-up messages wait above the composer. Click **Steer** beside a queued message to interrupt the current turn and use that message next in the same session. The remaining messages keep their order. **Steer** becomes available when the agent reports a resumable session and the live relay supports it.

## Package macOS DMG

When the owner merges a [release PR](RELEASING.md#create-the-draft), GitHub Actions tags the checked commit and prepares a draft GitHub Release for manual publication. Use the following commands to test packaging locally on an Apple Silicon Mac. They do not publish a release.

### Signed and notarized local build

Set up signing once with an Apple Developer Program account.

1. Install a **Developer ID Application** certificate in your `login` Keychain (from [developer.apple.com/account/resources/certificates/add](https://developer.apple.com/account/resources/certificates/add) or Xcode → Settings → Apple Accounts → Manage Certificates).
2. Create an App-Specific Password at [account.apple.com](https://account.apple.com) and save a `notarytool` Keychain profile. Enter the password at the [interactive prompt](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool).

```bash
xcrun notarytool store-credentials "benri-notarize" \
  --apple-id "<APPLE_ID>" \
  --team-id "<TEAM_ID>"
```

From a clean checkout, build the relays and package the app. Enter the same team ID you used for the Keychain profile.

```bash
bun run build:relay
export APPLE_KEYCHAIN_PROFILE=benri-notarize
export APPLE_TEAM_ID="<TEAM_ID>"
bun run dist:mac
bash scripts/verify-mac-release.sh
```

The verification script submits the signed DMG to Apple and checks both packaged copies of Benri. It writes the final files and checksums to `release/verified/`. Move any previous verification output out of the way before repeating this step.

### Unsigned local build

You can also test packaging without a Developer ID certificate.

```bash
bun run build:relay
bun run dist:mac:unsigned
```

Keep unsigned builds for local testing. Follow the [release checklist](RELEASING.md) before distributing a build.

## Verify

Run the [desktop and relay checks](CONTRIBUTING.md#checks) from the repository root.

## Contributing

Start with the [contribution guide](CONTRIBUTING.md) and [code review standards](code-review/README.md).
See the [code of conduct](CODE_OF_CONDUCT.md) and [agent guidelines](AGENTS.md). Report vulnerabilities [privately](SECURITY.md).

## License

Benri is available under the [MIT License](LICENSE). Adapted components retain their [third-party notices](THIRD_PARTY_NOTICES.md).
