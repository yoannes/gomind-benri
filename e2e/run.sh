#!/usr/bin/env bash
set -euo pipefail

E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${BENRI_REPO_ROOT:-$(cd "$E2E_DIR/.." && pwd)}"

if [[ "${1:-}" == "run" ]]; then
  shift
fi

if [[ ! -f "$REPO_ROOT/dist/index.html" || ! -f "$REPO_ROOT/dist-electron/electron/main.js" ]]; then
  echo "Benri desktop build is missing. Run \`bun run build:relay && bun run build\` first." >&2
  exit 1
fi

if [[ -z "${BENRI_ELECTRON_BIN:-}" && -f "$REPO_ROOT/node_modules/electron/install.js" ]]; then
  node "$REPO_ROOT/node_modules/electron/install.js"
fi

export BENRI_REPO_ROOT="$REPO_ROOT"
cd "$E2E_DIR"

if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" ]]; then
  exec xvfb-run -a ./node_modules/.bin/e2e run "$@"
fi

exec ./node_modules/.bin/e2e run "$@"
