# Projects & Servers

Each Benri project tracks **one Git repository** on **one remote server** over
SSH or Tailscale. You can add multiple projects for different repositories on
the same server or across different servers.

## Adding a personal project

1. Click **+ Add** in the sidebar (or **Add Your First Project** on the empty
   screen).
2. Under **Server**, choose **SSH** or **Tailscale**:
   - **SSH:** Pick a saved `~/.ssh/config` alias or enter a hostname/IP,
     username, optional port, and optional identity file.
   - **Tailscale:** Pick a machine from your Tailscale network. Enable
     **Tailscale SSH** if the server uses Tailscale SSH instead of standard SSH
     keys.
3. Under **Workspaces**, enter the **absolute path** to the Git checkout on the
   server (for example `/home/dev/app` or `/srv/git/atlas`).
4. Click **Test connection**.
   - **Test connection** checks SSH access, OS, Git checkout, container runtime,
     and shared project invitations **without installing the relay**.
5. Click **Add project**.
   - Saving connects to the server and installs or updates `benri-relay` under
     `~/.local/share/benri/` on the remote account.

## Personal mode vs Shared Linux mode

- **Personal mode (default):** Runs `benri-relay` under your own SSH account.
  Supports Linux and macOS servers. Can use either named Benri accounts or
  **Server default** provider configurations.
- **Shared Linux mode:** Lets trusted teammates share one worktree, preview, and
  relay on a dedicated Linux VM. Each teammate connects with their own SSH login
  and Git identity, while sessions run under the host account.
  See [Shared Linux Workspaces](shared-relay.md) for setup and joining steps.

## Managing and updating the relay

- Open **Project settings → Server** and click **View relay** (or **Relay update
  available**) to inspect the installed relay version and update it.
- To uninstall a personal relay on the server, close sessions, remove the
  project from Benri, and run on the server:
  ```sh
  rm -f "$HOME/.local/share/benri/benri-relay" "$HOME/.local/share/benri/benri-relay.sha256"
  ```
  `~/.local/share/benri/users/` and `~/.local/share/benri/sessions/` are left
  intact so you can review saved credentials and transcripts separately.

## Recovering `projects.json`

Benri stores project settings in `projects.json` inside its desktop app data
directory (tokens are stored separately in OS secure storage). If Benri cannot
parse or validate `projects.json` at launch, it pauses without overwriting the
file and offers **Retry** or **Show File and Quit** so you can repair or back it
up safely.
