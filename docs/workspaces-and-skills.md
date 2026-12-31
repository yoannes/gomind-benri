# Workspaces, Chats & Skills

## Git worktrees (workspaces)

Benri discovers worktrees via `git worktree list` on every refresh, including
worktrees created outside Benri.

- Select any workspace in the sidebar to open its **Overview** tab: working tree
  status, branch commits (with **Older** / **Newer** pagination), linked GoMind
  task details, parent/subtask links, recent comments, and linked containers.
- Click **Create workspace** on an eligible task card (or ask **Project chat**
  to create one) to create a worktree using the `benri.yaml` branch and folder
  patterns.
- Click the trash icon on a non-root workspace to remove it safely. Benri
  protects the root worktree and asks before force-removing uncommitted files or
  deleting the local branch.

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
| **Task chat** (`Ask agent` on Overview / Task page) | One GoMind task | Remote relay | Discusses a single task and its commits/comments (and GoMind facts when attached); encrypted local history |
| **Workspace Agent chat** (`Agent` / `+` tab) | One worktree | Remote relay (sandboxed on Linux) | Full coding agent working inside that worktree; supports follow-ups and **Steer** |
| **Rule assistant** (`Project settings → Code Rules`) | Project code rules | Remote relay (read-only) | Inspects stack manifests and drafts Markdown rules with official links |

## Running repository skills

Benri reads skills from `.agents/skills/<name>/SKILL.md` in the repository on
the server.

- Start a skill from **Create & run skill…** (dropdown next to **Create
  workspace**), **Run skill** on a workspace card, or **+ → Run skill** in the
  session bar.
- Choose the skill, agent (`claude`, `codex`, or `agy`), account, and arguments,
  then review the prompt before launching.
- Set `workspaceCreate.skill.default` and `autoRun: true` in `benri.yaml` to
  make a default skill one click from a task card.

## Steering a running agent

While a workspace agent is working, follow-up messages queue above the composer.
Click **Steer** beside a queued message (available when the agent reports a
resumable session) to interrupt the current turn and run that message next in
the same session.
