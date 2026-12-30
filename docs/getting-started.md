# Getting Started with Benri

Benri runs on your desktop and connects over **SSH** or **Tailscale** to a
remote development server (Linux or macOS). Your code, Git worktrees,
containers, terminals, and coding agents run on that server; Benri gives you a
single dashboard to orchestrate them.

## Core concepts

- **Project:** One Git repository on one remote server, plus optional
  integrations (AI providers, GoMind, GitHub App, Code Rules, Autopilot).
- **Relay (`benri-relay`):** A small Rust binary Benri installs on the remote
  server when you add a project. It keeps terminals, agent chats, and Autopilot
  runs alive even when you close your laptop.
- **Workspace:** A Git worktree in your project. Independent tasks get separate
  worktrees; teammates collaborating on the same task can share one worktree
  using [Shared Linux Workspaces](shared-relay.md).
- **Benri Assistant vs Project Chat:**
  - **Benri Assistant** (top right) is app-wide and runs locally using your
    local `claude`, `codex`, or `agy` CLI. Use it to learn Benri, configure
    projects, and navigate settings.
  - **Project chat** (bottom right) runs on the selected project's remote relay
    and can list/create/remove workspaces and query or edit GoMind tasks.

## Recommended first-time setup order

1. **Add a project (`server` + `workspaces`):**
   - Click **Add Your First Project** (or **+ Add** in the sidebar).
   - Under **Server**, choose **SSH** (you can pick an `~/.ssh/config` alias) or
     **Tailscale** (pick a peer).
   - Under **Workspaces**, enter the absolute path to your Git checkout on the
     server (for example `/srv/git/my-app`).
   - Click **Test connection** to verify SSH and Git without installing anything.
   - Click **Add project** to save and install the relay.
2. **Add AI provider accounts (`providers`):**
   - Open **Project settings → AI providers** after the relay connects.
   - Sign in to **Claude**, **Codex**, or **Antigravity** on the project server
     (required for shared projects, Task chat, Code Rules assistant, and
     Autopilot; personal projects can also use **Server default** for regular
     chats and skills).
3. **Optional — Connect GoMind (`gomind` + `workflow`):**
   - Open **Project settings → Gomind**, sign in over OAuth, and pick a
     collection.
   - Open **Task workflow** to inspect the repository `benri.yaml` or click
     **Draft with AI** to map your collection's task fields and statuses.
4. **Optional — Configure Code Rules & Autopilot:**
   - Open **Project settings → Code Rules** to manage review rules in
     `code-rules/`.
   - Open the **Autopilot** tab on the dashboard to build repeatable skill and
     code-review flows.

## Choosing a theme or voice dictation

Open **Settings** at the bottom of the left sidebar (next to **Auto-sync**) to
switch themes across all views or configure local voice dictation.
