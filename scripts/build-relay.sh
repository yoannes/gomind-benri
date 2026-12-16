#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RELAY_DIR="$ROOT_DIR/relay"
OUT_DIR="$ROOT_DIR/electron/relay/bin"
DIST_OUT_DIR="$ROOT_DIR/dist-electron/electron/relay/bin"

if ! command -v cargo >/dev/null 2>&1; then
  echo "Error: cargo (Rust toolchain) is required to build benri-relay. Install via https://rustup.rs" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

ensure_target() {
  local target="$1"
  if command -v rustup >/dev/null 2>&1; then
    if ! rustup target list --installed | grep -qx "$target"; then
      echo "Installing missing Rust target: $target"
      rustup target add "$target"
    fi
  fi
}

build_target() {
  local target="$1"
  local artifact="$2"
  ensure_target "$target"
  echo "Building benri-relay for $target -> $artifact"
  (cd "$RELAY_DIR" && cargo build --release --target "$target")
  cp "$RELAY_DIR/target/$target/release/benri-relay" "$OUT_DIR/$artifact"
  chmod 755 "$OUT_DIR/$artifact"
}

# Build static Linux binaries (musl self-contained) + native macOS binary
build_target "x86_64-unknown-linux-musl" "benri-relay-linux-x86_64"
build_target "aarch64-unknown-linux-musl" "benri-relay-linux-aarch64"

if [ "$(uname -s)" = "Darwin" ]; then
  if [ "$(uname -m)" = "arm64" ]; then
    build_target "aarch64-apple-darwin" "benri-relay-darwin-arm64"
  else
    build_target "x86_64-apple-darwin" "benri-relay-darwin-x86_64"
  fi
fi

# Mirror into dist-electron if present
if [ -d "$ROOT_DIR/dist-electron/electron" ]; then
  mkdir -p "$DIST_OUT_DIR"
  cp -f "$OUT_DIR"/benri-relay-* "$DIST_OUT_DIR/"
fi

ls -lh "$OUT_DIR"
