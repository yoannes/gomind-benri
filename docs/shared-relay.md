# Share a Linux workspace

Use shared mode when teammates take turns editing the same worktree, running
the same tests and reviewing the same preview. Each teammate opens their own
terminal. Files and build caches created by those terminals belong to the
Linux user `benri`.

> [!WARNING]
> **Use this only with trusted teammates.** Every approved member can run
> commands as `benri`. A shell or agent can read that user's files across
> projects, including saved provider credentials and session data. The
> project and session checks apply to Benri operations. Keep deployment
> keys and tunnel secrets outside the shared account.

```mermaid
flowchart LR
    A[Developer] -->|Personal SSH login| B[Bridge]
    C[Reviewer] -->|Personal SSH login| D[Bridge]
    B -->|Unix socket| E[Shared relay]
    D -->|Unix socket| E
    E -->|Developer Git identity| F[Terminal as benri]
    E -->|Reviewer Git identity| G[Agent as benri]
    F --> H[One worktree and preview]
    G --> H
```

## Set up the first project

1. Choose a Linux server with systemd, Git, Bash, standard Linux account
   tools and an x86-64 or ARM64 processor. Use an existing personal SSH
   account with host permission to run the installer using non-interactive
   sudo. Teammates need their own SSH accounts. Routine connections use
   no sudo.
2. In **Project settings → Project & server**, enter the personal SSH
   connection. Enable **Share this project on Linux** and enter your Git
   name and commit email. The editor and time zone are optional.
3. Under **Workspaces → Repository path**, enter the absolute checkout path.
   Use the same path on every desktop. Save the project. A connection error
   is expected until the shared service and access policy are in place.
4. Reopen **Project & server → Shared relay** and click **Check server**.
   Enter the other Linux usernames, separated by commas. Choose **Set up
   shared server** and review the host, repository and member list before
   confirming. The original SSH user stays on the list as administrator.
5. Check that `benri` can use the checkout, write Git metadata and create
   worktrees in their configured parent directory. **Check server** tests
   the checkout and Git directories. The installer leaves existing files,
   ownership, containers and previews alone. Arrange any checkout migration
   separately. A new checkout can live under `/var/lib/benri/workspaces/`.
6. Each teammate saves the same repository using their own SSH login, Git
   identity and shared mode. **Check server** retries a previously denied
   connection after a grant. Under **AI providers**, sign in and select a
   personal account for each provider used by agents or Autopilot.

For a project using Orca, make the remote CLI and project registration
available to `benri`. A repository path works with automatic Orca workspace
creation when the repository has `orca.yaml`. To use the Orca project list,
select **Remote over SSH**, supply the shared path and load the matching
registration. Confirm the existing development stack and preview routing
work from a Benri terminal. Setup does not grant Docker access or configure
a tunnel. Check the ownership of files created by containers separately.

## Clean up a personal relay

The two installations can coexist. Keep the personal relay if you still use
single-user projects on that SSH account. Otherwise, finish personal terminals,
agent jobs and Autopilot runs before switching over. Closing the desktop can
leave them running. Verify the shared checkout, tests and preview first.

Each teammate can open **Project settings → Project & server → Shared relay**
and click **Check server**. If the personal relay is idle, select **Clean up
personal relay**, review the SSH login and host, then confirm **Remove files**.
This uses no sudo. It removes only `~/.local/share/benri/benri-relay` and
`~/.local/share/benri/benri-relay.sha256` for that login. Credentials,
history, workspaces and the shared service stay in place.

Benri checks for other saved single-user projects with the same host, port
and username. It also checks for running relay processes under that Linux
user and verifies the files and checksum again before removal. If either
check fails, review the installation and use **Check server** again. A
single-user connection from another desktop or SSH alias can reinstall
the personal relay.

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

Closing the desktop leaves detached jobs on the server. Plan service
restarts for an idle period because systemd can stop those jobs. Benri
checks for teammates' running sessions before archiving. Coordinate changes
that could disrupt the worktree or preview.

## Connect GitHub

The shared server administrator can connect each checkout to the Benri
GitHub App. Teammates can then use the App through Benri without a GoMind
account, a collection or a personal access token.

1. Check that the server has `/usr/bin/git` and `/usr/bin/curl`. The saved
   shared checkout needs one GitHub.com `origin`, such as
   `git@github.com:team/app.git`, `ssh://git@github.com/team/app.git` or
   `https://github.com/team/app.git`. If Benri reports that the shared
   relay needs an update, arrange a manual upgrade when jobs are idle.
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
> The service account stores a long-lived relay credential in
> `~/.benri-github/<checkout-hash>/grant.json` with mode `0600`. Every
> shell and agent running as `benri` can read and reuse that credential
> or change local approvals, including across projects. Only share the
> service account with people and agents you trust with that access.

Use **Disconnect** in GitHub settings to revoke access for everyone.
Previously issued tokens may still work until expiry. If revocation is
pending, Benri blocks further use locally. Retry **Disconnect** to finish.
**Reconnect GitHub** revokes the previous grant before setup. Disconnect
before removing a saved project, as removing it leaves the grant in place.

## Manage access

The installer can use **Check server → Apply access** to replace the member
list for a project. This requires the same host privileges as setup. Removing
someone closes their project connections and stops their managed workers.
Other project grants remain in effect. Removing a desktop project alone
does not revoke access on the server.

The installer creates the `benri` service account, `benri-access` group,
root-owned policy in `/etc/benri-shared/`, binary at
`/usr/local/libexec/benri-shared`, and `benri-shared.socket` and
`benri-shared.service` systemd units. The socket at
`/run/benri-shared.sock` accepts group connections and authenticates the
peer's Linux UID. No extra network port is opened.

Use **Repair shared server** after an interrupted setup. Desktop connections
never replace the shared binary. Automatic upgrades and administrator
transfer are outside this setup.
