# Releasing Benri

Merge a [release PR](#create-the-draft) to tag the tested commit and start
the Apple Silicon build. The [release workflow](.github/workflows/release.yml)
stops at a **draft GitHub Release**. A maintainer reviews the downloads and
publishes the draft. Ordinary merges and direct pushes to `main` run Linux
checks without creating tags or starting a macOS runner.

## Before opening the repository

- [ ] Review the full Git history, issue content, actions logs and existing
      assets for credentials, real hosts, private paths, task data and
      transcripts. Resolve any exposure before changing visibility.
- [ ] Confirm rights to publish the code and assets. Check [LICENSE](LICENSE)
      and [third-party credits](THIRD_PARTY_NOTICES.md) against adapted
      components and bundled dependencies, including Electron, renderer
      packages and Rust crates. Preserve their required notices.
- [ ] Confirm who will handle private contact requests under
      [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
      Once public, enable
      [private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)
      and check the form as a contributor.
- [ ] Check [owners](.github/CODEOWNERS) and the rules for `main`. Confirm
      that an eligible reviewer can approve each protected path before
      requiring owner approval. Require the CI job once it has run successfully.

## Configure signing once

In [Settings → Environments](https://github.com/yoannes/gomind-benri/settings/environments),
select `release`. Limit deployments to **tags** matching `v*`. Before adding
signing credentials, review who can create matching tags and protect them
against updates and deletion. Anyone able to push a matching tag could
supply workflow code that uses the environment. If you restrict tag creation
with a [ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-creations),
check that the [tagging job](.github/workflows/release-pr.yml) can still
create new tags with its repository token.

Store these five values as **environment secrets**. Keep them out of the
repository, release notes, job logs and packaged app.

| Secret | Value |
| --- | --- |
| `MAC_CSC_LINK` | Base64 of the password-protected `.p12` exported from Keychain Access, including the Developer ID Application certificate and its private key |
| `MAC_CSC_KEY_PASSWORD` | Password used to export the `.p12` |
| `APPLE_ID` | Apple account used for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | [App-specific password](https://account.apple.com) for that account |
| `APPLE_TEAM_ID` | Apple Developer team ID matching the certificate |

On macOS, you can send the encoded certificate directly to GitHub with
`base64 -i /path/to/certificate.p12 | gh secret set MAC_CSC_LINK --env release --repo yoannes/gomind-benri`.
GitHub supplies the job tokens. The tag job can create refs and read CI
results. A separate job can dispatch the build. Neither checks out PR code
or uses signing secrets. Within the build, only the final Linux job can
write repository contents.

## Check the candidate

1. Start with a clean checkout of the intended commit. Check the app
   version in `package.json` and the separate relay version in
   `relay/Cargo.toml`, `relay/Cargo.lock` and `electron/services/relay-manager.ts`.
2. Check the locked Electron major against the
   [support schedule](https://releases.electronjs.org/schedule). Review
   dependency advisories and resolve release risks. Run the
   [contributor checks](CONTRIBUTING.md#checks) and confirm CI passed
   for the same commit. Inspect the diff and lockfiles for unexpected changes.
3. Use a disposable host to check a Git-only project, a terminal reconnect
   and the behavior when the host is unavailable. For changed integrations,
   also verify the relevant Orca, container, task or agent flow with test
   data. Confirm that switching projects or accounts does not expose another
   user's sessions.
4. Write release notes covering user-visible changes, supported platforms,
   workflow or data migrations, relay updates and known limitations.

## Create the draft

1. Create `release/0.1.1` from `main` in this repository. Set the desktop
   version in `package.json` to `0.1.1`. Use the intended version throughout.
2. Open a PR to `main` titled exactly `Release v0.1.1`. Include the release
   notes and verification results. Review the diff and wait for
   `Desktop and relay` and `Protected files` to pass.
3. Merge the PR as the repository owner. [Tag release PR](.github/workflows/release-pr.yml)
   checks the branch, title and merged version. It waits for both checks
   on the resulting `main` commit, then creates `v0.1.1` at that exact
   commit even if `main` has advanced. It never moves an existing tag.
4. Under [GitHub's trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow),
   a push using the built-in token does not start another workflow. The
   next job explicitly starts **Benri release** on `v0.1.1` with the
   expected commit SHA. No personal access token is needed.

For a preview, use `release/0.1.1-beta.1` and `Release v0.1.1-beta.1`.
The workflow also accepts `-alpha.N` and `-rc.N`. These drafts are marked
as prereleases. Keep the GitHub **Latest** designation for stable releases.

If a check fails or times out, fix the cause and verify both checks passed
on the same commit before rerunning the failed tag job. If the tag exists
and dispatch failed, check [Actions](https://github.com/yoannes/gomind-benri/actions)
for an existing build before rerunning **only the failed dispatch job**.
Manually pushed version tags still trigger the build directly.

## What the build does

1. Linux checks the tag, ancestry on `main`, version and presence of signing
   secrets. It runs the same desktop and relay checks as pull requests.
2. One Apple Silicon runner builds the app and relays, signs the app and
   DMG and submits both to Apple. The [verification script](scripts/verify-mac-release.sh)
   checks the ZIP hash against the update feed, verifies both copies of the
   app with Gatekeeper and computes checksums after stapling the DMG.
3. A Linux job verifies the checksums and tag again, generates release notes
   and attaches the five files to the draft. The intermediate Actions artifact
   expires after one day. The draft holds its own copy.

## Publish and verify

Open [Releases](https://github.com/yoannes/gomind-benri/releases) and edit
the draft (or publish directly via `gh release edit v<version> --draft=false --latest`
for a stable release after verifying all five assets are attached). Check the
commit, release notes and prerelease setting. The DMG is for manual installs.
The ZIP, `.zip.blockmap` and `latest-mac.yml` support in-app updates. To verify
downloads locally, place all four files plus `SHA256SUMS` in one directory and
run `shasum -a 256 -c SHA256SUMS` to confirm all four pass.

Install from the DMG on an Apple Silicon Mac. Launch Benri from Applications
and check the bundled relay on each supported host platform with test data.
Choose **Publish release** only after review. Check the published downloads,
checksums and source archive again. Record the tag, commit and results.

Updates use public GitHub Releases without credentials. Drafts and private
repositories are unavailable to the app. After publication, use a previous
signed build to test **Benri → Check for Updates…**, deferring a download
and restarting after installation. Stable builds should skip prereleases.

If signing or verification fails, inspect the failed step under
[Actions](https://github.com/yoannes/gomind-benri/actions/workflows/release.yml).
After fixing a secret, rerun the failed jobs. If a draft already exists,
inspect its attachments before retrying. Never replace a published build
or move its tag. Publish fixes under a new version and flag the affected release.
