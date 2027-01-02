# AI Providers

Benri supports three coding agent CLIs on your project server:

- **Claude** (`claude` CLI)
- **Codex** (`codex` CLI)
- **Antigravity** (`agy` CLI)

Install the CLIs you want to use on the **remote project server** (and on your
local computer if you want **Benri Assistant** to use them locally).

## Setting up provider accounts for a project

1. Save and connect your project so the server relay is **connected**.
2. Open **Project settings → AI providers**.
3. Click **Add account** (or **Sign in**) for Claude, Codex, or Antigravity:
   - **Claude:** Choose **Claude.ai** (subscription) or **Anthropic Console**,
     open the sign-in link in your browser, and paste the authorization code if
     prompted.
   - **Codex:** Opens a device-code sign-in flow; open the link and enter the
     displayed code.
   - **Antigravity:** Opens the Google sign-in link and accepts the pasted
     authorization code.
4. Select the default account you want assigned to this project and click
   **Save changes**.

Accounts are stored in isolated per-user directories on the project relay so
teammates on a shared server do not share provider logins.

## Suggested prompts

After a successful Codex or Claude reply, an empty workspace or project
chat can show a suggested follow-up. Press **Tab** or **Right Arrow**, or
click the **Tab** hint, to put it in your draft. Edit it and press **Enter**
to send. Typing your own message hides the suggestion.

Suggestions are on by default. Each prediction uses an extra provider
request, even if you ignore it. Turn off **Suggested prompts** under
**Project settings → Project** to disable them for that project.

The relay uses Codex's `thread/sample` on the completed thread when you
view the chat. Claude generates its own `prompt_suggestion` event during
the CLI turn. A provider can skip a prediction. Older relay or CLI versions
may show no suggestion. Autopilot runs, Antigravity and Grok chats do not
request suggestions.

## Server default vs named Benri accounts

- **Server default (personal mode only):** Uses whatever login and MCP settings
  are configured globally on the remote server's SSH account.
- **Named Benri account:** Uses an isolated provider profile managed through
  **AI providers**. Required for:
  - All launches in **Shared Linux mode**
  - **Task chat** (Overview and Task page)
  - **Code Rules assistant** (Claude or Codex)
  - **Draft with AI** for `benri.yaml`

## Default reasoning effort

Open **AI usage** in the bottom bar and choose a default for Claude, Codex
or Antigravity. Each choice saves immediately on this device for your user
and project. It applies across that provider's accounts. Choose **Provider
default** to clear it.

Benri asks the CLI on the project host which levels its default model supports.
Reopen **AI usage** to refresh the choices after changing models. If the CLI
cannot report levels or the model no longer supports your saved choice,
Benri keeps that preference inactive and lets the CLI choose the effort.
Update the relay to enable Claude and Antigravity discovery.

The default applies to the first prompt and follow-ups in Project chat and
workspace agent chats, including skills launched through the relay. Choose
a level beside **Send** to override it in one chat, or **Default** to follow
the project again. Autopilot steps keep their own settings.

## Usage footer & Claude rate limits

- The bottom **AI usage** bar displays provider quota status when accounts are
  connected.
- When Claude hits a usage limit and reports a reset time in a Benri chat, the
  relay schedules a single automatic retry at the reset time. You can also
  click **Retry now** or **Cancel retry**.

## Signing in to MCP servers in Claude chats

Inside a Benri Claude chat (including an Autopilot step), enter `/mcp` or click
**MCP** in the composer to open the MCP status panel:
- Click **Sign in** beside a server that needs authentication.
- Confirm the site, click **Open browser**, approve access, then click
  **Refresh**.
- If browser callback fails, click **Open Claude** to finish `/mcp`
  authentication in a temporary interactive terminal (kept out of chat history).
