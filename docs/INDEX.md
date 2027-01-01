# Benri Manual

Benri is a desktop app for building software with AI agents on a remote server.
This folder is the reference manual bundled with Benri. Read the topic file that
matches the user's question before answering.

## Guides

| Guide | Covers |
| --- | --- |
| [Getting Started](getting-started.md) | Mental model, first-time setup checklist, personal vs shared mode, and how Benri surfaces fit together |
| [Projects & Servers](projects.md) | Adding a project over SSH or Tailscale, Test connection vs Add project, repository paths, relays, and recovering `projects.json` |
| [Shared Linux Workspaces](shared-relay.md) | Hosting or joining a shared Linux project, team access, Git identity, staged diff review, and GitHub App publishing |
| [AI Providers](ai-providers.md) | Connecting Claude, Codex, and Antigravity accounts on project servers, Server default vs named accounts, usage limits, and Claude `/mcp` login |
| [GoMind & Task Workflows](gomind.md) | Signing in to GoMind, choosing a collection, mapping `benri.yaml`, drafting workflows with AI, and syncing tasks |
| [Workspaces, Chats & Skills](workspaces-and-skills.md) | Git worktrees, creating workspaces from tasks, `.agents/skills/`, Project chat vs Task chat vs workspace chats, terminals, and steering |
| [Autopilot & Code Rules](autopilot-and-code-rules.md) | Multi-step Autopilot flows, evaluator checks, `code-rules/` authoring, TypeSafe Jev review rounds, and Bubblewrap sandboxing on Linux |
| [Benri CLI](cli.md) | Using `benri` inside server terminals and skills for Autopilot context, foreground jobs, and progress reporting |
| [Troubleshooting](troubleshooting.md) | Fixing SSH/Tailscale failures, outdated relays, missing Bubblewrap, provider auth issues, and project file recovery |

## App navigation map

- **Projects sidebar (left):** Switch projects, click **+ Add** to add a new project, expand worktrees, open **Auto-sync**, or open **Settings** (App Settings: themes and voice dictation).
- **Project settings sections:**
  - `project` — Project name, polling interval, and Team access (Share or join a Linux project).
  - `server` — SSH or Tailscale connection, Test connection, and Relay status/updates (`relay`).
  - `workspaces` — Absolute Git repository checkout path on the server.
  - `codeRules` — Browse, edit, and draft Markdown review rules under `code-rules/`.
  - `providers` — Sign in and assign Claude, Codex, and Antigravity accounts for the project server.
  - `github` — Connect the Benri GitHub App for shared checkouts (fetch, push, pull requests).
  - `gomind` — Connect GoMind MCP over OAuth and pick a collection.
  - `workflow` — Edit repository `benri.yaml` (or fallback copy when the repo is unavailable), reload from repo, or click **Draft with AI**.
- **Top bar:** Remote host metrics (hostname, load, RAM, disk, uptime) and **Benri Assistant** on the top right.
- **Project chat (bottom right):** Project-scoped chat attached to the selected project's checkout, workspace tools, and GoMind MCP.
