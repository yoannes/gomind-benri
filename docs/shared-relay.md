# Share a Linux workspace

Use shared mode when teammates take turns editing the same worktree, running
the same tests and reviewing the same preview. Each teammate opens their own
terminal. The SSH login that sets up sharing becomes the host. All shared
terminals and agents run under that Linux account and use its tools.

> [!WARNING]
> **Use a dedicated development VM with trusted teammates.** Sharing a
> project gives each member shell access as the host, including access to
> other repositories, saved credentials and session data. Members can also
> change the host’s files and access rules. [Bubblewrap](../README.md#protect-code-rules-on-linux)
> protects agent launches. Shared terminals retain full host access.
> Keep unrelated secrets off this account.

```mermaid
flowchart LR
    A[Developer] -->|Personal SSH login| B[Bridge]
    C[Reviewer] -->|Personal SSH login| D[Bridge]
    B -->|Unix socket| E[Shared relay]
    D -->|Unix socket| E
    E -->|Developer Git identity| F[Terminal as host]
    E -->|Reviewer Git identity| G[Agent as host]
    F --> H[One worktree and preview]
    G --> H
```

## Set up the first project

Use an x86-64 or ARM64 Linux VM with Git, Bash and Python 3 at
`/usr/bin/python3`. One account hosts the shared projects on a VM.
Setup needs no sudo, system service or new Linux account.
Everyone uses their own existing SSH login. You can use an SSH config alias
or a Tailscale machine.

1. In **Project settings → Server**, select the server. Open **Project** and turn on
   **Share or join a Linux project**. Benri looks for repositories over SSH.
   If you type or change the connection details, click **Find projects**.
2. Choose a **Repository**. For the host, Benri lists previously shared
   projects and Git checkouts found in a short search under the home directory,
   `/srv`, `/opt` and top-level volumes' `git` folders. If a repository is
   missing, use **Enter path**. These choices set the checkout path under
   **Workspaces**.
3. When you select an existing shared project as its host, Benri fills in
   **Teammates** with the SSH usernames that already have access. To invite
   others, enter their Linux usernames separated by commas. Benri includes
   your SSH login automatically. Review the suggested
   Git name and commit email from your desktop's global Git configuration.
   Fill them in if needed. You can change them for this project.
4. Click **Set up project**. Check the host login, checkout and member list.
   Choose **Share project** to start the relay under your SSH login.
   Subsequent setups keep existing members. To remove someone, use
   [Manage access](#manage-access).
5. Benri checks the checkout through the relay before saving the project.
   If the connection drops, refresh the project list to see which changes
   took effect before trying again.

## Join a project

1. Add a project and choose **SSH** or **Tailscale** under **Server**.
   Enter your own Linux login and click **Test connection**. After a successful
   Linux connection, Benri checks which projects the host has shared with your
   login. This check installs nothing.
2. If several projects appear, select the one you want. Click **Review & join**.
   Benri opens **Project** with **Team access** enabled and the repository
   selected. You do not need to enter a path.
3. Verify the host login, your Git name and commit email, then click **Join project**.
   Benri rechecks your access and installs a bridge under your SSH login.
   You do not need direct filesystem access to the checkout.

If your project is missing, ask the host to open it in Benri and add your
Linux username, then test again. You can also open **Project**, enable
**Share or join a Linux project** and use **Find projects** or **Refresh**.

Each teammate can sign in under **AI providers** and select their own
account for agents and Autopilot. Editor and time zone overrides are
optional under **Team access → Advanced settings**.

## Update an existing project

After changing the connection under **Server**, such as switching from SSH
to Tailscale, open **Project** and select the shared repository again. Use
**Find projects** if the list is empty. Click **Save changes** to recheck
access and update the same project.
If you're the host, review the member list before confirming **Apply access**.

## Checkout access

Choose a checkout where the host can run Git and write the working
directory, Git metadata and object store. Private parent folders can stay
private. Setup leaves filesystem permissions, ownership and Git trust
settings unchanged. Shared terminals use the host’s home directory and
shell startup files. Benri applies each member’s Git name, email and
optional editor and time zone to new sessions.

Confirm the existing development stack and preview routing
work from a Benri terminal. Setup does not grant Docker access or configure
a tunnel. Check the ownership of files created by containers separately.

## Hand off work

Open **Team activity** or the activity button on a workspace. A teammate can
be offline with a running agent or terminal. Presence refreshes every five
seconds while the project is selected. Stale viewers expire after 30 seconds.
The server retains the last 250 project events locally. It records observed
Git HEAD changes without assigning them to a member. Polling can miss
intermediate changes and short-lived Git locks.

Use **Review staged changes** before committing. Both people share a staging
area. The view requests a fresh diff on demand and keeps it out of history.
For diffs larger than 1 MiB, use `git diff --cached` in a Benri terminal.
Check authors and committers with `git log --format=fuller`. Git identity
applies to new sessions and is editable commit metadata. Use an email
associated with your GitHub account for attribution on GitHub.

Closing the desktop leaves detached jobs running if the VM allows
processes to survive logout. After a reboot or if the relay stops, the host
should reopen Benri to start the relay again before teammates connect. Benri
checks for teammates' running sessions before archiving. Coordinate changes
that could disrupt the worktree or preview.

## Connect GitHub

The project host can connect each checkout to the Benri
GitHub App. Teammates can then use the App through Benri without a GoMind
account, a collection or a personal access token.

If **Connect GitHub** is missing on a personal project, choose **Open Team
access** in GitHub settings. Turn on **Share or join a Linux project**,
review the checkout and Git identity, then save. You can leave **Teammates**
empty to skip invitations. Existing members keep access. Switching relays
clears the project's AI provider selections, so choose them again after saving.

1. Check that the server has `/usr/bin/git` and `/usr/bin/curl`. The saved
   shared checkout needs one GitHub.com `origin`, such as
   `git@github.com:team/app.git`, `ssh://git@github.com/team/app.git` or
   `https://github.com/team/app.git`. If Benri reports that the shared
   relay needs an update, the host can open **Project settings → Server → Relay**
   and choose **Update relay** when jobs are idle.
2. In **Project settings → GitHub**, check the repository. Choose **Fetch
   only**, **Fetch and push** or **Fetch, push and open pull requests**.
   This determines what **all members** can do through Benri.
3. Click **Connect GitHub**. If needed, choose **Install App first**,
   select the repository on GitHub and return to Benri to continue. If
   the App already has access, choose **Authorize**. Sign in with a GitHub
   account that administers the repository.
4. Keep settings open and finish in the browser on the same desktop within
   ten minutes. Benri listens for the callback on `127.0.0.1` at port
   `32145`, falling back to `32146`. **Connected** shows the saved grant.
   Click **Fetch** to verify access and update the remote-tracking branches
   under `origin` without changing the working files.

The App maintainer registers both `http://127.0.0.1:32145/github/callback`
and `http://127.0.0.1:32146/github/callback` as callback URLs on the
GitHub App. Teams using the hosted App only need to install and authorize it.

### Publish a branch

Open the workspace's activity button and look under **GitHub**. Check the
branch and commit. **Push branch** publishes the committed changes, including
teammates' commits. Benri runs the checkout's pre-push hook and never force
pushes. GitHub branch protections still apply. Once the local and remote
commits match, choose **Pull request**, enter the base branch and title,
then click **Open pull request**. The App performs the push and opens the PR.
Commit authors and committers stay unchanged.

To publish while offline, ask a standalone agent to commit its work. While
your turn is running, choose **Approve agent push** and confirm the branch.
You can **Withdraw approval** while the turn is running. The relay attempts
one push when that turn succeeds with new commits descending from the
approved commit on the same branch. Approval covers the whole branch and
does not carry over to queued follow-ups or Autopilot. Benri never stages
or commits files as part of publishing.

Check **Recent activity** when you reconnect. Skipped or failed pushes
leave the commits on the server. An operation already using this checkout's
GitHub connection can cause an approved push to be skipped. The relay can
retry a temporary token request failure once. If a push reply is lost, the
relay checks the remote commit before reporting the result. Check GitHub
before trying again if a push or PR remains unconfirmed.

### Credentials and revocation

The relay uses the hosted GoMind API at `https://api.gominddb.com/v1/benri/relay`
for authorization and short-lived tokens scoped to a repository and
operation. The App private key stays with the API. Git and pull request
traffic goes directly from the server to GitHub. The relay keeps tokens
out of terminal environments, Git configuration and project settings.
Running `git push` in a terminal does not use the App.

> [!WARNING]
> The host account stores a long-lived relay credential in
> `~/.benri-github/<checkout-hash>/grant.json` with mode `0600`. Every
> shell and agent running as the host can read and reuse that credential
> or change local approvals, including across projects. Only share the
> host account with people and agents you trust with that access.

Use **Disconnect** in GitHub settings to revoke access for everyone.
Previously issued tokens may still work until expiry. If revocation is
pending, Benri blocks further use locally. Retry **Disconnect** to finish.
**Reconnect GitHub** revokes the previous grant before setup. Disconnect
before removing a saved project, as removing it leaves the grant in place.

## Manage access

When the host reopens **Project settings → Project**, Benri loads
the current **Teammates** list under **Team access**. Use **Check server** to
retry if the list cannot load. The host's own login is always included.
Each teammate appears as a badge. Type an SSH username and press Enter, or
paste a comma-separated list. Click the **×** on a badge to remove a teammate.
Click **Apply access** and review the new list before confirming. This updates
access separately from **Save changes**.

Removing someone closes their Benri connections for this project and stops managed
workers. Other project grants remain in effect. Removing a desktop project
alone does not revoke access. Review credentials and any changes to the
host account separately when someone leaves the team.

Benri installs its bundled executable in `~/.local/share/benri-host/` for
each participating login. The host keeps membership records there and
runs a detached relay. It authenticates each SSH login by its Linux user
ID over a local Unix socket. The desktop remembers the host’s login and
user ID and checks them on reconnection. No network port is opened.

Use the [Benri CLI](cli.md) from a terminal or skill to identify the
current Autopilot attempt, manage foreground jobs and report progress.
The guide also covers ordinary SSH shells and upgrading a running host.

### Earlier installations

Projects saved with the system service continue to use the separate
`benri` account. Add a new shared project to use the host account. Review
and grant access again, sign in to AI providers and reconnect GitHub as
needed. Setup leaves the old service, grants and permissions untouched.
Finish old sessions and avoid editing the same checkout through both
installations at once.
