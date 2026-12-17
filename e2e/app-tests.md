# App test cases

Planned Electron UI journeys grouped by feature tag. See [README.md](README.md#rules) for harness isolation rules. Catalog rows describe planned coverage, not run results.

| # | Tag & area | Happy | Sad and edge cases |
| --- | --- | --- | --- |
| APP-001 | `projects` · Add project | Fill connection and repository path, save, and see the project selected in the sidebar and persisted in `projects.json`. | Saving without a repository path or Orca projects switches to Workspaces and shows an alert without saving. |
| APP-002 | `projects` · Restart & delete | Restart Benri (`app.restart()`) and verify saved projects reload from disk; delete a project and confirm it disappears across restart. | Corrupt `projects.json` shows the recovery error without overwriting the file. |
| APP-003 | `relay` · Test connection | Test connection over loopback SSH succeeds and reports host latency without installing `benri-relay`. | Wrong key or rejected SSH auth surfaces an actionable error in status. |
| APP-004 | `relay` · Deploy & worktrees | Saving a project uploads the compiled `benri-relay`, verifies SHA-256, handshakes `hello`, shows `Relay vX.Y.Z` in the project menu, and lists real Git worktrees. | Dropping the SSH connection transitions the relay to reconnecting and recovers once the host accepts connections again. |
| APP-005 | `terminals` · Benri PTY | Open a detached Benri terminal in a worktree, type a shell command in `XtermView`, observe streamed output, and kill/remove the terminal. | Sending input after the terminal exits or closes reports unavailability without silent loss. |
| APP-006 | `gomind` · OAuth sign-in | Connect to local mock GoMind via PKCE S256 OAuth, verify user name/email display, and disconnect cleanly. | Cancelling sign-in or an invalid token response leaves the project disconnected with an error message. |
| APP-007 | `workspaces` · Task to worktree | Sync tasks from mock GoMind using repo `benri.yaml`, open `No workspace`, create a Git worktree for a task, and verify the linked workspace card and directory on disk. | Missing or invalid `benri.yaml` surfaces workflow errors without creating partial worktrees. |
| APP-008 | `gomind` · Status & comments | Change a task's status and post a comment from Benri and verify the mock GoMind store persists both mutations across refresh. | Optimistic lock conflict on stale status rejects cleanly and prompts resync. |
| APP-009 | `workflows` · Repo vs saved YAML | Load `benri.yaml` from the remote repo by default, save an override in Project Settings, and confirm the saved copy takes precedence across reload. | Invalid YAML fails validation without overwriting the previous saved workflow. |
| APP-010 | `accounts` · Provider isolation | List and manage provider accounts scoped to the signed-in GoMind owner via the live relay. | Switching GoMind accounts never exposes or deletes another owner's relay sessions or accounts. |
| APP-011 | `projects` · Project menu | Open the sidebar menu, inspect Accounts, dismiss the submenu with Escape, and verify settings belong to the selected project. | A disconnected project still offers settings and history. Returning to the dashboard leaves the menu closed. |
| APP-012 | `workspaces` · Sidebar navigation | Select a newly created task workspace and return to the dashboard by clicking its project. | An empty workspace remains selected when the terminal launcher is canceled. No session is created. |
| APP-013 | `terminals` · Workspace tabs | Open a terminal tab, close and reopen it, verify shell state survives, and switch between the project dashboard and workspace. | Closing the last tab keeps the workspace selected. Explicit terminal removal clears the session. |
| APP-014 | `workspaces` · Sidebar details | Verify the branch badge, session count, provider logo and agent activity for a workspace. | A workspace without a linked task still opens a terminal and omits the skill option. |
