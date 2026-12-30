# Troubleshooting

## SSH or Tailscale connection fails

- **SSH key / alias issues:** Open **Project settings → Server** and click
  **Test connection** to see exact diagnostics in **Connection details**.
  Confirm `ssh <target>` works from your local terminal without interactive
  prompts that Benri cannot answer.
- **Tailscale peers not listed:** Ensure the Tailscale desktop app or CLI is
  running and signed in on this computer. If using Tailscale SSH on the server,
  enable **Use Tailscale SSH** in **Server** settings.
- **Repository path errors:** Under **Workspaces**, provide an **absolute** path
  on the remote server (starting with `/`) that points to an existing Git
  checkout readable by your SSH user.

## Relay errors or outdated relay

- **Personal relay:** Open **Project settings → Server → View relay** and click
  **Update relay**.
- **Shared Linux relay:** Only the **project host** can update the shared relay
  under **Project settings → Server → Relay → Update relay** when jobs are idle.
  If a teammate sees "project host is offline", ask the host to open Benri and
  select the project to start the shared relay listener.

## Linux agents refuse to start (Bubblewrap)

Benri requires `/usr/bin/bwrap` (package `bubblewrap`) with user and mount
namespaces enabled on Linux project servers. Also ensure `code-rules/` contains
only regular files and directories (no symlinks, hard links, or >4,096 entries).

## AI provider or MCP sign-in issues

- **Shared project says "Select an account":** Server default is only available
  in personal mode. Open **Project settings → AI providers**, sign in to your
  own account, select it, and click **Save changes**.
- **Claude `/mcp` sign-in fails:** Update the server relay if prompted. If the
  browser callback cannot reach Claude, click **Open Claude** in the `/mcp`
  panel to authenticate in an interactive terminal.
- **Local Benri Assistant CLI not found:** Install `claude`, `codex`, or `agy`
  locally (Benri Assistant can run the official installer with your approval)
  and sign in using your normal CLI login.

## GoMind tasks not appearing or not linking to workspaces

1. Check **Project settings → Gomind** to verify you are signed in and a
   collection is selected.
2. Check **Project settings → Task workflow** for YAML errors. Note that a
   repository `benri.yaml` takes precedence over the fallback YAML saved in
   Benri.
3. Verify `gomind.statuses` lists your collection's status names (`queued`,
   `active`, `done`) and `workspaceLink.branchPattern` / `namePattern` matches
   your Git branches and worktree folders.

## Corrupted `projects.json`

If Benri cannot read or validate `projects.json` on startup, it stops before
opening the dashboard and leaves the file untouched. Click **Show File and
Quit**, back up the file, fix the JSON or move it aside to start fresh, then
relaunch Benri.
