# ![Benri](docs/benri-header.png)

Benri is an open-source desktop app for monitoring remote development environments over **SSH** or **Tailscale**. See which Git worktrees are active, check container health and follow AI coding agents from one dashboard.

![Benri dashboard showing the Atlas project, remote host metrics, Git worktrees and containers](docs/dashboard.png)

*The dashboard above uses simulated data.*

## Why we built Benri

A quiet terminal can mean an AI coding agent is running tests. It can also mean the agent is waiting for an answer. With several agents working in parallel across remote servers, we wanted to tell the difference without checking every SSH session.

We built Benri to show each Git worktree alongside its agents and containers. From one dashboard, we can see which agents need input, spot an unhealthy container and open its logs.

## What you need

Start with SSH access to a Git checkout. You can monitor worktrees without a GoMind account, Orca or a container runtime. Add integrations as you need them.

| To see or do this | What you need |
| --- | --- |
| Find branches and worktrees, including ones created outside Benri | Git on the server and the absolute path to a checkout |
| Inspect container health, resource usage, restarts, ports and live logs | Access to Docker or Podman on the server |
| Follow Orca terminals, agents and listening ports | A running Orca environment with the project registered |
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

## Connect a repository

> [!IMPORTANT]
> **Test connection** checks access without installing the relay. **Add project** connects to the server and installs or updates `benri-relay` under `~/.local/share/benri/` on the remote account. Only add a host you have permission to manage. Read the [security notes](SECURITY.md#before-connecting-a-project) first.

1. Click **Add Your First Project**. Under **Project & server**, choose **SSH** or **Tailscale** and enter the connection details. You can use an SSH config alias or select a Tailscale peer.
2. Under **Workspaces**, choose **Repository path** and enter the absolute path of the checkout on the server.
3. Click **Test connection** to check the server and Git access. Once the test succeeds, click **Add project**. The dashboard lists linked worktrees on the next refresh.

Here is a fictional SSH project. Replace these values with your own.

| Field | Example |
| --- | --- |
| Project name | `Atlas` |
| Server address | `devbox.example.test` |
| Username | `dev` |
| Git repository on the server | `/srv/git/atlas` |

Benri runs `git worktree list --porcelain -z` on each refresh. If you use Orca, choose **Workspaces → Orca projects** to select a registered project or monitor all of them. Use the remote CLI or a local environment paired with the same server. Benri also checks registered Git roots for external worktrees.

## Remove the remote relay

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
    status: phase
    comments: false
    updatedAt: false
  statuses:
    queued: [Proposed, Ready]
    active: [Building]
    done: [Shipped]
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

- List custom phases under `gomind.statuses`. Omitted groups in an explicit mapping are empty. When omitted, `workspaceCreate.allowedStatuses` uses the mapped queued values and `attention.staleStackStatuses` uses the mapped terminal values. Explicit lists take precedence, including empty lists.
- **No workspace** shows mapped open tasks without a matching checkout. Use `attention.hideUnlinkedStatuses` to hide additional statuses. For example, set it to `[qa]` if that phase is handled outside Benri. The setting is independent of container warnings.
- With explicit `gomind.fields`, include the optional fields your project uses. Omitted or disabled optional mappings are skipped. Set `gomind.writes.changeStatusPredicate` only for compatible JSON history and map `updatedAt` only for a writable date. Version 1 workflows without a status mapping treat `backlog` and `todo` as queued. Configure any other queued phase explicitly.
- Set `gomind.fields.comments` to `false` to disable comments. For linked records, set `comments.subjectPattern` to `null` for read-only access or a pattern such as `"thread:{id}/{index}"` to generate numbered subjects. The legacy pattern is `"comment:{id}-{index}"`. Set unsupported author, creation or backlink predicates to `false`.

## Create a workspace from a task

In **Overview** or **Workspaces**, open **No workspace** and click **Create workspace** on an eligible task. If the project monitors all Orca repositories, choose a Git repository in the dropdown first.

Benri uses the workflow saved in **Settings → Task workflow** when present. Otherwise it reads `benri.yaml` at the repository root. The following example uses a workflow with a `todo` status and lowercase branch names.

```yaml
workspaceLink:
  namePattern: "{id}"
  branchPattern: "{id_lower}"

workspaceCreate:
  enabled: true
  provider: auto
  worktreeRoot: ../worktrees
  allowedStatuses: [todo]
  baseBranch: null
  runSetup: true
  statusAfterCreate: null
  skill:
    enabled: true
    default: null
    arguments: "{id_lower}"
    agent: claude
    autoRun: false
```

The creation provider is independent of how Benri lists workspaces.

| `provider` | Creation behavior |
| --- | --- |
| `auto` (default) | Check the selected repository root for `orca.yaml`. Use Orca when the file exists and Git otherwise. |
| `git` | Always use native Git, even when `orca.yaml` exists. |
| `orca` | Always use the Orca CLI, even without `orca.yaml`. |

With Git, task `EX-110` creates branch `ex-110` at `/srv/git/worktrees/EX-110` for the example checkout above. The new branch starts at the checkout's `HEAD` unless you set `baseBranch`. Use an absolute or repository-relative `worktreeRoot` and a single directory name for `namePattern`. Benri leaves existing branches and directories untouched.

With Orca, register the checkout in Orca on the server. Benri uses the repository's default base and location unless you specify `baseBranch` to change the base. The Orca CLI runs the configured setup hooks unless you set `runSetup: false`. If Orca is required and unavailable, creation stops with an error. Benri never retries with Git automatically.

Both providers use `workspaceLink` to name the workspace and branch and to link the checkout back to its task after refresh.

Use `allowedStatuses` to choose which open tasks offer the button, or set `enabled: false` to hide it. By default Benri keeps the current status. To change it after a confirmed creation, set `statusAfterCreate` to a value from `gomind.statuses`.

## Run a skill in a task workspace

Open the arrow next to **Create workspace** and choose **Create & run skill…**. Pick a skill, agent and account, edit the arguments and review the prompt before starting. For an existing task workspace, choose **+ → Run skill** in the session bar or **Run skill** on its dashboard card. Both skip workspace creation and any configured status transition. Launching from **+** opens the new chat or terminal in a tab.

After a confirmed launch, the picker remembers the skill, agent, account and runtime locally for this project, GoMind user and collection. Each new task gets fresh arguments from the workflow. Canceling or failing to start leaves the saved choices unchanged. Changing the project server or repository clears them. Automatic launches always use the workflow settings.

Benri reads `.agents/skills/<name>/SKILL.md` in the selected repository on the project server. It verifies the workspace and branch, uses the existing workspace copy when available, and copies a missing skill directory with a local Git exclude entry. A skill can change files, run commands or update a task. Review the selected skill and its arguments before running it.

Set `workspaceCreate.skill.default` to the skill directory name to preselect it when no saved choice is available. For example, `default: start-task` with `arguments: "{id_lower}"` produces `start-task ex-110` for EX-110. The arguments also support `{id}` and `{id_upper}`. Leave `statusAfterCreate: null` when the skill handles its own status changes or waits for setup. An explicit status transition runs before the agent starts.

- With `autoRun: false`, the primary button only creates a workspace. With `autoRun: true`, it shows **Create & run** with the configured skill name and starts that skill with the configured agent and its default account. **Create workspace only** remains in the menu. Set `skill.enabled: false` to hide all skill entry points.
- **Orca default** launches an installed agent through Orca in the verified worktree. Benri checks the launch and prompt delivery receipts. The workspace card shows the resulting chat or terminal.
- **Server default** on Git uses Claude, Codex or Antigravity on the server. Selecting a private Benri account on either provider also uses the agent CLI over SSH, with that account's isolated configuration. Keep Benri connected during a CLI run. The workspace card shows the latest CLI session and its final output during this app session.

If startup fails, **Retry skill** targets the existing checkout. If prompt delivery is uncertain, inspect the workspace before sending another request. Benri never automatically repeats a launch.

## Remove a workspace

After a successful removal, Benri remembers **Run archive hooks**, **Delete local branch if merged** and **Force remove** on this device for the project and GoMind user. Canceling or failing to remove a workspace leaves the saved choices unchanged.

Review **Force remove** before confirming. It can discard uncommitted and untracked files. If an archive hook fails, the option to continue applies only to that removal.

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
