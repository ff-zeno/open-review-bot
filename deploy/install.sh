#!/usr/bin/env bash
# Install and start the open-review-bot polling daemon as a systemd user service.
# Requires deploy/open-review-bot.service (copy deploy/open-review-bot.service.example and edit the paths).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_SRC="$ROOT/deploy/open-review-bot.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_DST="$UNIT_DIR/open-review-bot.service"

if [ ! -f "$UNIT_SRC" ]; then
  echo "deploy/install.sh: $UNIT_SRC not found." >&2
  echo "Copy deploy/open-review-bot.service.example to deploy/open-review-bot.service," >&2
  echo "edit the paths (WorkingDirectory, EnvironmentFile, ExecStart) for this machine, and rerun." >&2
  exit 1
fi

mkdir -p "$ROOT/work"
mkdir -p "$UNIT_DIR"
ln -sfn "$UNIT_SRC" "$UNIT_DST"

systemctl --user daemon-reload
systemctl --user enable --now open-review-bot.service
echo "open-review-bot.service installed at $UNIT_DST, enabled and started."
echo "Logs: journalctl --user -u open-review-bot.service -f"

USER_NAME="$(id -un)"
if ! loginctl show-user "$USER_NAME" -p Linger 2>/dev/null | grep -qx "Linger=yes"; then
  echo
  echo "Lingering is off: user services stop when you log out. To keep the daemon running, run:"
  echo "  sudo loginctl enable-linger $USER_NAME"
fi
