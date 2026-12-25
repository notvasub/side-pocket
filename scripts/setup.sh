#!/usr/bin/env bash
# Build Side Pocket from its pinned dependencies; never changes network or startup settings.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/setup.sh [--build-only | --dry-run]

The default builds Pocket on macOS and runs its compatibility check.
--build-only   Build without starting or talking to Aside (including on Linux for development).
--dry-run      Print the planned commands; do not install, build, or check the daemon.
EOF
}

mode=setup
case "${1:-}" in
  "") ;;
  --build-only) mode=build ;;
  --dry-run) mode=dry ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then usage >&2; exit 2; fi

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

if [ "$mode" = dry ]; then
  printf '%s\n' 'Requires macOS and Node.js 24 LTS for setup.' \
    'npm ci' 'npm run build' 'node dist/server/bin/aside-pocket.js doctor'
  exit 0
fi

if [ "$mode" = setup ] && [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'Pocket requires a Mac to connect to Aside. Use --build-only here for development.' >&2
  exit 1
fi
if ! command -v node >/dev/null || ! command -v npm >/dev/null ||
   ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  printf '%s\n' 'Install Node.js 24 LTS and npm from https://nodejs.org/en/download, then run setup again.' >&2
  exit 1
fi

npm ci
npm run build
if [ "$mode" = setup ]; then
  node dist/server/bin/aside-pocket.js doctor
  printf '\n%s\n' 'Next: follow docs/installation.md for private Tailscale access and pairing.'
fi
