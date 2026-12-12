#!/usr/bin/env bash
# Install the open-review-bot remote CLI for this checkout:
#   - open-review-bot.local.json in this checkout: review URL and your token (git-ignored, mode 600)
#   - ~/.local/bin/open-review-bot: runs this checkout's CLI with the Bun found now
#   - optionally, for each coding-agent harness found (Claude Code, Codex, OMP), a link to skills/open-review-bot
#     in that harness's skills folder; you are asked per harness and the default is no
# Then runs `open-review-bot check`.
# Rerun after `git pull`. `--reset` asks for the URL and token again.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
config="$repo/open-review-bot.local.json"
default_url="${OPEN_REVIEW_BOT_URL:-https://review.example.com}"
bin_dir="$HOME/.local/bin"
reset=0
case "${1:-}" in
  "") ;;
  --reset) reset=1 ;;
  *) echo "usage: ./install.sh [--reset]" >&2; exit 2 ;;
esac

bun="$(command -v bun || true)"
if [ -z "$bun" ] && [ -x "$HOME/.bun/bin/bun" ]; then bun="$HOME/.bun/bin/bun"; fi
if [ -z "$bun" ]; then echo "install.sh: Bun is required; install it from https://bun.sh and rerun." >&2; exit 1; fi

if ! command -v pnpm >/dev/null 2>&1; then echo "install.sh: pnpm is required; install it and rerun." >&2; exit 1; fi
echo "Installing dependencies..."
(cd "$repo" && pnpm install --frozen-lockfile --silent)

if [ -f "$config" ] && [ "$reset" -eq 0 ]; then
  echo "Keeping settings in $config (rerun with --reset to change them)."
else
  if [ ! -t 0 ]; then echo "install.sh: run this in a terminal to enter your token." >&2; exit 1; fi
  printf 'Review URL [%s]: ' "$default_url"
  read -r url
  printf 'Your open-review-bot token (input hidden): '
  read -rs token
  echo
  if [ -z "$token" ]; then echo "install.sh: no token entered." >&2; exit 1; fi
  # The token goes to Bun through its environment, not argv, so it never shows in a process listing.
  ( umask 077
    ORB_URL="${url:-$default_url}" ORB_TOKEN="$token" ORB_PATH="$config" "$bun" -e \
      'await Bun.write(process.env.ORB_PATH, JSON.stringify({ url: process.env.ORB_URL, token: process.env.ORB_TOKEN }, null, 2) + "\n")' )
  chmod 600 "$config"
  echo "Saved settings to $config."
fi

mkdir -p "$bin_dir"
printf '#!/bin/sh\nexec %q %q "$@"\n' "$bun" "$repo/src/cli.ts" > "$bin_dir/open-review-bot"
chmod 755 "$bin_dir/open-review-bot"
echo "Installed $bin_dir/open-review-bot."

echo "Checking the connection..."
if ! "$bin_dir/open-review-bot" check; then
  echo "install.sh: open-review-bot check failed." >&2
  exit 1
fi

# Skills: link (not copy) so `git pull` updates them. Ask per detected harness; default is no.
skill_src="$repo/skills/open-review-bot"
offer_skill() { # name, skills dir, detected?
  local name="$1" dir="$2" dest="$2/open-review-bot" answer
  [ "$3" = 1 ] || return 0
  if [ -L "$dest" ] && [ "$(readlink "$dest")" = "$skill_src" ]; then
    echo "$name: skill already linked at $dest (updates with git pull)."
    return 0
  fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    printf '%s: %s exists. Replace it with a link to this checkout? [y/N] ' "$name" "$dest"
  else
    printf '%s found. Install the open-review-bot skill at %s? [y/N] ' "$name" "$dest"
  fi
  read -r answer || answer=""
  case "$answer" in [yY]|[yY][eE][sS]) ;; *) echo "$name: skipped."; return 0 ;; esac
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    # Outside the skills folder, so the harness does not load the old copy as a second skill.
    local backup
    backup="$HOME/.open-review-bot-skill-backups/${name// /-}-$(date +%Y%m%d%H%M%S)"
    mkdir -p "$(dirname "$backup")"
    mv "$dest" "$backup"
    echo "$name: moved the old one to $backup."
  fi
  mkdir -p "$dir"
  ln -s "$skill_src" "$dest"
  echo "$name: linked $dest -> $skill_src."
}
has() { [ -d "$1" ] || command -v "$2" >/dev/null 2>&1 && echo 1 || echo 0; }
if [ -t 0 ]; then
  echo "Agent skills (press Enter to skip any you manage yourself):"
  found="$(has "$HOME/.claude" claude)$(has "$HOME/.codex" codex)$(has "$HOME/.omp" omp)"
  offer_skill "Claude Code" "$HOME/.claude/skills" "${found:0:1}"
  offer_skill "Codex" "$HOME/.agents/skills" "${found:1:1}"
  offer_skill "OMP" "$HOME/.omp/agent/skills" "${found:2:1}"
  [ "$found" = 000 ] && echo "No Claude Code, Codex or OMP install found; skipping."
else
  echo "Not a terminal; skipping agent skill setup."
fi

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "Add $bin_dir to PATH in your shell profile: export PATH=\"$bin_dir:\$PATH\"" ;;
esac
echo "Done. Try: open-review-bot check"
