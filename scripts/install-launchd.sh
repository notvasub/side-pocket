#!/usr/bin/env bash
#
# Install (or uninstall) the aside-pocket bridge as a macOS launchd LaunchAgent
# so it starts at login and restarts if it exits.
#
# Usage: scripts/install-launchd.sh [--dry-run] [--uninstall]

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/install-launchd.sh [--dry-run] [--uninstall]

Installs the aside-pocket bridge as a per-user macOS LaunchAgent
(~/Library/LaunchAgents/com.aside-pocket.plist) that runs:
  node <repo>/dist/server/bin/aside-pocket.js start

Options:
  --dry-run     Print what would be done without changing anything on the system
  --uninstall   Stop and remove the LaunchAgent
  -h, --help    Show this help

Configuration (for example ASIDE_POCKET_ORIGINS) is read by the app from
~/.aside-pocket/env, not from the launchd plist.
EOF
}

DRY_RUN=0
UNINSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --uninstall)
      UNINSTALL=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/.." && pwd)"
LABEL="com.aside-pocket"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
TEMPLATE="$REPO/deploy/com.aside-pocket.plist.template"
ENTRY="$REPO/dist/server/bin/aside-pocket.js"

TMP_FILE=""
cleanup() {
  if [ -n "$TMP_FILE" ] && [ -e "$TMP_FILE" ]; then
    rm -f "$TMP_FILE"
  fi
}
trap cleanup EXIT

# Run a system-changing command, or print it when --dry-run is set.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

# Escape a value for XML text and then for use as the replacement part of a
# sed s|...|...| command.
sed_escape() {
  printf '%s' "$1" \
    | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' \
    | sed -e 's/\\/\\\\/g' -e 's/[&|]/\\&/g'
}

print_next_steps() {
  cat <<EOF

Next steps:
  1. Make sure ~/.aside-pocket/env contains:
       ASIDE_POCKET_ORIGINS=https://<mac>.<tailnet>.ts.net
     (the HTTPS URL printed by: tailscale serve --bg 8790)
  2. Check the bridge and Aside:
       node "$ENTRY" doctor
  3. Pair your phone (bridge must be running):
       node "$ENTRY" pair
  4. On the iPhone (Safari): open the pairing link, then Share > Add to Home Screen.
     Open aside-pocket from the Home Screen, then Settings > Enable notifications.

Logs: ~/.aside-pocket/logs/aside-pocket.out.log and aside-pocket.err.log
EOF
}

if [ "$UNINSTALL" = 1 ]; then
  if [ "$DRY_RUN" = 1 ]; then
    printf 'Dry run: nothing will be changed.\n\n'
  fi
  # bootout first so a missing or already-unloaded agent is harmless (idempotent).
  run launchctl bootout "$DOMAIN/$LABEL" || true
  run rm -f "$PLIST"
  printf '\n%s\n' "Uninstalled $LABEL (LaunchAgent plist: $PLIST)."
  printf '%s\n' "State in ~/.aside-pocket and the tailscale serve entry were left untouched."
  exit 0
fi

if [ "$DRY_RUN" = 1 ]; then
  printf 'Dry run: nothing will be changed.\n\n'
fi

if ! NODE="$(command -v node)"; then
  printf 'Error: node was not found on PATH. Install Node.js 24 or newer and re-run.\n' >&2
  exit 1
fi

if [ ! -f "$TEMPLATE" ]; then
  printf 'Error: template not found: %s\n' "$TEMPLATE" >&2
  exit 1
fi

if [ ! -f "$ENTRY" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    printf 'Warning: %s does not exist yet. Run "npm run build" before installing for real.\n' "$ENTRY" >&2
  else
    printf 'Error: %s not found. Run "npm run build" first.\n' "$ENTRY" >&2
    exit 1
  fi
fi

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
TMP_FILE="$(mktemp "$TMP_BASE/aside-pocket-plist.XXXXXX")"

NODE_ESC="$(sed_escape "$NODE")"
REPO_ESC="$(sed_escape "$REPO")"
HOME_ESC="$(sed_escape "$HOME")"

sed -e "s|__NODE__|$NODE_ESC|g" \
    -e "s|__REPO__|$REPO_ESC|g" \
    -e "s|__HOME__|$HOME_ESC|g" \
    "$TEMPLATE" > "$TMP_FILE"

printf 'Rendered LaunchAgent (%s):\n' "$PLIST"
cat "$TMP_FILE"
printf '\n'

if [ "$DRY_RUN" = 1 ]; then
  printf '[dry-run] would install %s\n\n' "$PLIST"
fi

# Idempotent: boot out any existing agent before copying and bootstrapping.
run mkdir -p "$HOME/.aside-pocket/logs" "$HOME/Library/LaunchAgents"
run launchctl bootout "$DOMAIN/$LABEL" || true
run cp "$TMP_FILE" "$PLIST"
run launchctl bootstrap "$DOMAIN" "$PLIST"
run launchctl enable "$DOMAIN/$LABEL"

if [ "$DRY_RUN" = 1 ]; then
  printf '\n%s\n' "Dry run: nothing was changed. Without --dry-run this installs and starts $LABEL ($PLIST)."
else
  printf '\n%s\n' "Installed and started $LABEL (LaunchAgent plist: $PLIST)."
fi
print_next_steps
