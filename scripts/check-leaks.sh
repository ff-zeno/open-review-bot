#!/usr/bin/env bash
# Local & CI check to ensure no secrets, internal names, or local configs leak into git.
# Usage: scripts/check-leaks.sh [--strict]
#   --strict (or CI=true) makes a missing gitleaks a failure instead of a warning.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

STRICT=0
[ "${CI:-}" = "true" ] && STRICT=1
for arg in "$@"; do
  case "$arg" in
    --strict) STRICT=1 ;;
    *) echo "usage: scripts/check-leaks.sh [--strict]" >&2; exit 2 ;;
  esac
done

FAIL=0

# 1. Verify no private/local config files are tracked.
FORBIDDEN_TRACKED=(
  "config/open-review-bot.yml"
  "config/repos.yml"
  "config/models.yml"
  "config/models.local.yml"
  "config/flux-review.yml"
  ".env"
  "open-review-bot.local.json"
  "flux-review.local.json"
)
for f in "${FORBIDDEN_TRACKED[@]}"; do
  if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
    echo "ERROR: forbidden local file is tracked in git: $f" >&2
    FAIL=1
  fi
done

# 2. Run gitleaks (required under --strict / CI) over tracked and untracked (not ignored) files only.
#    Scanning the whole directory would include gitignored runtime data (work/, node_modules/),
#    whose hashes and model transcripts trip generic rules after any local review run.
if command -v gitleaks >/dev/null 2>&1; then
  SCAN_DIR="$(mktemp -d)"
  trap 'rm -rf "$SCAN_DIR"' EXIT
  git ls-files --cached --others --exclude-standard -z | tar --null -T - -cf - | tar -xf - -C "$SCAN_DIR"
  # Scan "." from inside the copy so reported paths stay repo-relative for the allowlist (^docs/ etc.).
  if ! (cd "$SCAN_DIR" && gitleaks dir --config "$ROOT/.gitleaks.toml" --no-banner .); then
    FAIL=1
  fi
elif [ "$STRICT" -eq 1 ]; then
  echo "ERROR: gitleaks is not installed, but --strict or CI=true requires it" >&2
  FAIL=1
else
  echo "WARN: gitleaks not installed; skipping gitleaks scan (use --strict to require it)" >&2
fi

# 3. Check for private keys in tracked and untracked (not ignored) files.
if key_hits="$(git ls-files --cached --others --exclude-standard -z \
    | xargs -0 grep -nE -e '-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----' -- 2>/dev/null \
    | grep -vE '^(scripts/check-leaks\.sh|\.gitleaks\.toml|\.env\.example|.*\.test\.ts):' || true)" && [ -n "$key_hits" ]; then
  echo "ERROR: private key material found:" >&2
  echo "$key_hits" >&2
  FAIL=1
fi

# 3b. Check for hardcoded user home paths. Done with grep because gitleaks' default global
#     allowlist (useDefault = true) silences the hardcoded-home-path rule in .gitleaks.toml.
if home_hits="$(git ls-files --cached --others --exclude-standard -z \
    | xargs -0 grep -nIE -e '(/home/[a-zA-Z0-9._-]+/|/Users/[a-zA-Z0-9._-]+/)' -- 2>/dev/null \
    | grep -vE '^(scripts/check-leaks\.sh|\.gitleaks\.toml):' \
    | grep -vE '/(home|Users)/(user|youruser|deploy|bot)/' || true)" && [ -n "$home_hits" ]; then
  echo "ERROR: hardcoded home paths found:" >&2
  echo "$home_hits" >&2
  FAIL=1
fi

# 4. Check tracked and untracked (not ignored) files for extra local patterns.
#    Patterns live in an untracked file (one regex per line; '#' comments and blank lines ignored).
PATTERNS_FILE="${LEAK_PATTERNS_FILE:-.leak-patterns.local}"
if [ -f "$PATTERNS_FILE" ]; then
  FORBIDDEN_PATTERN="$(tr -d '\r' < "$PATTERNS_FILE" | grep -vE '^[[:space:]]*(#|$)' | paste -sd '|' - || true)"
  if [ -n "$FORBIDDEN_PATTERN" ]; then
    if hits="$(git ls-files --cached --others --exclude-standard -z \
        | xargs -0 grep -nIiE -e "$FORBIDDEN_PATTERN" -- 2>/dev/null \
        | grep -vE '^(scripts/check-leaks\.sh|\.git/)' || true)" && [ -n "$hits" ]; then
      echo "ERROR: forbidden patterns from $PATTERNS_FILE found:" >&2
      echo "$hits" >&2
      FAIL=1
    fi
  fi
else
  echo "INFO: $PATTERNS_FILE not found; skipping local forbidden-pattern scan" >&2
fi

exit "$FAIL"
