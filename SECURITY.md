# Benri security policy

## Report a vulnerability privately

Use [GitHub's private reporting form](https://github.com/yoannes/gomind-benri/security/advisories/new)
when available. If you cannot access the form, open a
[contact request](https://github.com/yoannes/gomind-benri/issues/new)
asking only for a private security channel. Wait for a private channel
before sharing details. Never put vulnerability details in a public issue
or pull request.

In the private report, include the following information.

- The affected Benri release or commit, the relay version if known, and
  the desktop and host operating systems.
- What an affected user would experience, the access needed and which
  project, account or host boundary is involved.
- Minimal reproduction steps using a disposable setup you control.
  Replace all real data with examples.

Never send keys, tokens, login codes, raw logs, account directories or
terminal recordings. If a credential was exposed, revoke or rotate it
through its provider. Coordinate public disclosure with the maintainer.

## Scope

Report issues in the desktop app, bundled relay, packaging or repository
workflows. Include reports against `main` and the latest published release.
For a problem confined to an external service or CLI, contact its maintainer
privately. If Benri's integration contributes to the problem, report it here too.

## Before connecting a project

- Connect only to hosts you trust and are authorized to manage. Benri can
  install its relay under `~/.local/share/benri/` on the remote account.
  That directory can also contain account state and session history.
  Use separate OS accounts where users need isolation.
- Protect the desktop app's data directory. `projects.json` contains host
  and workspace settings. Benri saves GoMind credentials in `gomind-auth.json`
  only when it can encrypt them with the operating system's secure storage.
  Otherwise the sign-in lasts until you quit Benri.
- Older versions could save credentials in plaintext. Benri
  [migrates those credentials on startup](README.md#gomind-sign-ins).
  Old backups may still contain them. Revoke the affected authorization if
  a copy was exposed.
- Review the repository, setup hooks, workflow and selected skill before
  starting a workspace or agent. These actions can execute code and change
  tasks. AI workflow drafting can send collection samples and repository
  notes to the selected agent.
