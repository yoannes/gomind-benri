#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(node -p "require('./package.json').version")
base="Benri-$version-arm64"
dmg="release/$base.dmg"
zip="release/$base.zip"
work=$(mktemp -d)
mounted=false

cleanup() {
  if [ "$mounted" = true ]; then
    hdiutil detach "$work/volume" || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT

verify_app() {
  local app="$1/Benri.app"
  local resources="$app/Contents/Resources"
  codesign --verify --deep --strict --verbose=2 "$app"
  codesign --display --verbose=4 "$app" 2>&1 | grep -Fx "TeamIdentifier=$APPLE_TEAM_ID" >/dev/null
  test "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
  test -s "$resources/LICENSE"
  test -s "$resources/THIRD_PARTY_NOTICES.md"
  test -s "$resources/app-update.yml"
  bunx --no-install asar list "$resources/app.asar" > "$work/files"
  for target in linux-x86_64 linux-aarch64 darwin-arm64; do
    grep -Fx "/dist-electron/electron/relay/bin/benri-relay-$target" "$work/files"
  done
}

test -s "$zip.blockmap"
ditto -x -k "$zip" "$work/zip"
verify_app "$work/zip"
feed="Benri.app/Contents/Resources/app-update.yml"
bun run verify:mac-update "$zip" "$work/zip/$feed"

# electron-builder notarizes the app. Apple also needs the final signed disk image.
codesign --verify --strict --verbose=2 "$dmg"
if [ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]; then
  credentials=(--keychain-profile "$APPLE_KEYCHAIN_PROFILE")
else
  credentials=(--apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD")
fi
status=$(xcrun notarytool submit "$dmg" --wait --output-format json "${credentials[@]}" |
  plutil -extract status raw -o - -)
if [ "$status" != Accepted ]; then
  echo "Apple did not accept the DMG ($status)." >&2
  exit 1
fi
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
hdiutil attach "$dmg" -readonly -nobrowse -mountpoint "$work/volume"
mounted=true
verify_app "$work/volume"
cmp "$work/zip/$feed" "$work/volume/$feed"

# Stapling changes the DMG. Hash only the final files and upload this directory alone.
mkdir release/verified
cp "$dmg" "$zip" "$zip.blockmap" release/latest-mac.yml release/verified/
(
  cd release/verified
  shasum -a 256 "$base.dmg" "$base.zip" "$base.zip.blockmap" latest-mac.yml > SHA256SUMS
  shasum -a 256 -c SHA256SUMS
  du -h ./* | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
)
