# Workspaces, Chats & Skills

## Git worktrees (workspaces)

Benri discovers worktrees via `git worktree list` on every refresh, including
worktrees created outside Benri.

- Select any workspace in the sidebar to open its **Overview** tab: working tree
  status, branch commits (with **Older** / **Newer** pagination), linked GoMind
  task details, parent/subtask links, recent comments, and linked containers.
- Click **Create workspace** on a task card in any status, or ask **Project chat**
  to create one. For completed tasks, select **View all** and search by task ID.
  Benri uses the `benri.yaml` branch and folder patterns.
- Click the trash icon on a non-root workspace to remove it safely. Benri
  protects the root worktree and asks before force-removing uncommitted files or
  deleting the local branch.

New workspace tabs open on the right. Drag a tab by its label to move it, or
focus it and press **Alt+Left** or **Alt+Right** (**Option** on macOS).
**Overview** stays fixed on the left, even when the other tabs scroll.

## Browse and edit workspace files

Open a workspace and click **Show file tree** at the right end of the tab bar.
Search by file or folder name, or choose **Changes** to see added, modified,
untracked and conflicted files. Folder counts include files in subfolders.
Use the arrow keys to move through the tree and Enter to open a file.

Right-click a file or folder or press **Shift+F10** to open its menu.
**New File** and **New Folder** create an item inside the selected folder
or alongside the selected file. Right-click empty space to create an item at
the workspace root. **Copy Path** copies the full path on the project server.
**Copy Relative Path** starts at the workspace root.

Use **Duplicate** to name a copy, **Rename** to change a name or **Delete**
to permanently remove an item after confirmation. Save or discard affected
drafts first. Folder operations include the entire folder even when the tree
is filtered. Benri stops if it finds ignored files, sensitive names or links.

Click a file in the tree or under **Overview → Working tree** to preview it
in Monaco. The filename appears in *italics*. Each workspace has one preview
tab that the next file can reuse. Double-click the filename or its tab to
keep it open. You can also focus the preview tab and press **Enter**.

Editing keeps the tab open automatically. The filename returns to regular type
and a dot marks unsaved changes. Benri keeps each draft in memory while you
switch tabs or workspaces.

![Two edited files and an italic preview tab beside the workspace file tree](workspace-files.png)

Click **Save** or press **⌘S** on macOS or **Ctrl+S** on Linux to save the
active file. The tree refreshes and changes stay uncommitted. If the file
changed on the server, Benri stops the save. Copy your edits, click **Reload
file**, and apply them to the latest version.

Benri lists up to 20,000 tracked and non-ignored untracked files. It excludes
Git metadata and common sensitive names such as `.env` and private keys.
The editor requires Python 3.7 or later on the project server and supports UTF-8
text up to 1 MiB. Benri skips symbolic links and files with multiple hard links.

## Worktree setup and archive scripts (`benri.yaml`)

Like `orca.yaml`, `benri.yaml` in the primary checkout can define `setup` and
`archive` hooks under `workspaceCreate` for non-root worktrees:

```yaml
workspaceCreate:
  runSetup: true
  setup: |
    bash "$BENRI_ROOT_PATH/scripts/orca/worktree-setup.sh"
  archive: |
    bash "$BENRI_ROOT_PATH/scripts/orca/worktree-archive.sh"
```

- Benri always reads `workspaceCreate.setup` and `workspaceCreate.archive` from
  the **primary checkout's** `benri.yaml` (falling back to saved project YAML),
  never from the target worktree.
- Both hooks receive `BENRI_ROOT_PATH`, `BENRI_WORKTREE_PATH`,
  `BENRI_WORKTREE_NAME`, and `BENRI_WORKTREE_BRANCH` with `cwd` in the worktree.
- **`workspaceCreate.setup`** runs automatically in a detached **Setup**
  terminal when creating a worktree (unless `workspaceCreate.runSetup: false`),
  and can be re-run anytime via **Run setup** on a non-root workspace's
  **Overview** tab.
- **`workspaceCreate.archive`** runs synchronously before `git worktree remove`.
  If it fails, Benri stops removal so you can inspect the error or retry with
  **Force remove**.

## Chat surfaces in Benri

Benri keeps different chat scopes cleanly separated:

| Surface | Scope | Where it runs | What it can do |
| --- | --- | --- | --- |
| **Benri Assistant** (top right) | App-wide | Local CLI (`claude`, `codex`, `agy`) | Explains Benri, checks sanitized app state, navigates/prefills setup screens |
| **Project chat** (bottom right) | Selected project | Remote relay (root checkout) | Lists/creates/removes workspaces, queries or updates GoMind tasks |
| **Task chat** (`Ask agent` in task workspaces / Task page) | One GoMind task | Remote relay | Discusses a single task and its commits/comments (and GoMind facts when attached); encrypted local history |
| **Workspace Agent chat** (`Agent` / `+` tab) | One worktree | Remote relay (sandboxed on Linux) | Full coding agent working inside that worktree; supports follow-ups and **Steer** |
| **Rule assistant** (`Project settings → Code Rules`) | Project code rules | Remote relay (read-only) | Inspects stack manifests and drafts Markdown rules with official links |

## Reasoning effort and context

In a workspace agent chat or an open Project chat, click the provider or
model name beside **Send** to choose a reasoning effort. The choice applies
to your next message in that chat. You can change it while the agent is
working. Queued messages keep the effort selected when you sent them, even
if you use **Steer**. Choose **Default** to follow the
[project's default effort](ai-providers.md#default-reasoning-effort) or the
provider's settings if you haven't set one. In an Autopilot chat, **Default**
follows the step settings. Changing chat effort leaves the flow and account
settings intact.

Click the ring beside the effort menu to see the latest context usage and
window size. Benri shows a percentage when the provider reports both values.
**≈** marks an estimate. If the provider omits usage, Benri estimates tokens
from visible chat text only. Tool output, images and context compaction can
change the actual count. The input total for a whole turn can include several
calls and appears separately when available.

## Running repository skills

Benri reads skills from `.agents/skills/<name>/SKILL.md` in the repository on
the server.

- Start a skill from **Create & run skill…** (dropdown next to **Create
  workspace**), **Run skill** on a workspace card, or **+ → Run skill** in the
  session bar.
- Choose the skill, agent (`claude`, `codex`, or `agy`), account, and arguments,
  then review the prompt before launching.
- Set `workspaceCreate.skill.default` and `autoRun: true` in `benri.yaml` to
  launch a default skill on creation for mapped open statuses in
  `workspaceCreate.allowedStatuses`.

## Steering a running agent

While a workspace agent is working, follow-up messages queue above the composer.
Click **Steer** beside a queued message (available when the agent reports a
resumable session) to interrupt the current turn and run that message next in
the same session.
