# Releasing Benri

The [release workflow](.github/workflows/release.yml) prepares an Apple
Silicon build when a maintainer pushes a version tag. It stops at a
**draft GitHub Release**. A maintainer reviews the downloads and publishes
the draft. Pull requests and pushes to `main` run [Linux CI](.github/workflows/ci.yml)
without starting a macOS runner.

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
select `release`. Limit deployments to **tags** matching `v*`. Restrict
creation and changes of those tags to trusted release maintainers before
adding signing credentials. Anyone able to push a matching tag could supply
workflow code that uses the environment.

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
GitHub supplies its own job token for the draft.
Only the final Linux job has permission to write repository contents.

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

Merge the version change and workflow into `main`. Tag the tested commit
with `v` followed by the exact `package.json` version. For example, to
release version `0.1.0` from the current tip of `main` after verifying it,
run the following commands from the Benri repository.

```sh
git fetch origin main
git tag -a v0.1.0 origin/main -m "Benri 0.1.0"
git push origin refs/tags/v0.1.0
```

For a preview, use a version like `0.1.0-beta.1` and tag `v0.1.0-beta.1`.
The workflow also accepts `-alpha.N` and `-rc.N`. These drafts are marked
as prereleases. Keep the GitHub **Latest** designation for stable releases.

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
the draft. Check the commit, generated notes and prerelease setting. The DMG
is for manual installs. The ZIP, `.zip.blockmap` and `latest-mac.yml` support
in-app updates. Download all four files plus `SHA256SUMS` into one directory.
Run `shasum -a 256 -c SHA256SUMS` there and confirm all four pass.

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
