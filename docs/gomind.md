# GoMind & Task Workflows

Connecting GoMind is **optional**. Without GoMind, you can still monitor Git
worktrees, containers, terminals, agent chats, Code Rules, and Autopilot. With
GoMind connected, Benri links tasks to workspaces, shows tasks without a
workspace, and lets you update task statuses and comments directly.

## Connecting GoMind

1. Open **Project settings → Gomind**.
2. Keep the default GoMind MCP URL (`https://mcp.gominddb.com`) or enter your
   team's MCP server URL.
3. Click **Connect** and approve sign-in in your browser. Benri encrypts OAuth
   tokens in the operating system's secure storage (never in `projects.json`).
4. Choose a **Collection** from the list and click **Save changes**.

## Mapping a task workflow (`benri.yaml`)

Different teams store tasks with different entity types, predicates, and status
names. Benri reads `benri.yaml` from the **repository root** when present and
updates `<root>/benri.yaml` directly when you edit and save in **Project
settings → Task workflow** (with conflict checking if the file changed
externally). When the repository is unavailable, Benri falls back to the copy
saved in project settings.

### Drafting with AI

1. Make sure the project is saved, connected to GoMind, has a collection
   selected, and has a signed-in account under **AI providers**.
2. Open **Project settings → Task workflow** and click **Draft with AI**.
3. Benri inspects your collection's schema, index, sample entities, and
   repository notes (`AGENTS.md`, `CLAUDE.md`, `.agents/skills/`) and generates
   a `benri.yaml` draft.
4. Review the mappings—especially `entityType`, `taskIdPattern`, `fields`,
   `statuses`, and `comments`—then save or commit `benri.yaml` to the repo.

### Key `benri.yaml` sections

- `version: 1` — Required schema version.
- `gomind:`
  - `collection`, `indexSubject`, `entityType`, `taskIdPattern` (regex capturing
    the task ID in group 1, preserving case).
  - `fields:` Map `title`, `description`, `status`, `assignee`, `priority`,
    `labels`, `parent`, `prUrl`, `updatedAt`, `comments` (set unsupported
    optional fields to `false`; add optional `label` to customize display names,
    and optional `jsonPath` / `*JsonPath` when multiple fields live inside one
    JSON fact predicate).
  - `statuses:` Group your collection's raw status names into `queued`,
    `active`, and `done`.
  - `statusLabels:` Optional display names for raw status values.
  - `writes:` Configure `changeStatusPredicate` and `defaultAuthor`.
- `workspaceLink:` `branchPattern` and `namePattern` (using `{id}`, `{id_lower}`,
  or `{id_upper}`) to match worktrees to tasks.
- `workspaceCreate:` `enabled`, `worktreeRoot`, `allowedStatuses`, `baseBranch`,
  `statusAfterCreate`, and optional `skill` (`enabled`, `default`, `arguments`,
  `agent`, `autoRun`).
- `attention:` `staleStackStatuses` and `hideUnlinkedStatuses`.
- `codeRules:` Optional custom `directory` for settings browsing.
- `autopilot:` Reusable multi-step flows (also editable in the **Autopilot** tab).

## Working with tasks

- **Tasks without a workspace** shows open synced tasks that have no matching
  worktree yet. Click **Create workspace** on the card or task page in any
  status. To find a completed or hidden task, select **View all**, clear
  filters and search by ID. `workspaceCreate.allowedStatuses` limits automatic
  status changes and skill launches. Use `workspaceCreate.enabled: false` to
  disable task workspace creation.
- **Updating tasks:** Change status from workspace cards or the task page, and
  use **Comments** to read or post handoffs.
