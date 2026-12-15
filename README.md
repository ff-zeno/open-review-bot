# open-review-bot

Multi-model, self-hosted AI code review bot for GitHub pull requests and pre-PR branches.

`open-review-bot` selects review lanes, runs static checks and sends redacted code packets to several models in parallel. A read-only agent verifies findings against the checked-out code, merges duplicates and writes the review. Shadow mode renders it locally. Live mode posts it to GitHub.

Licensed under the [Elastic License 2.0 (ELv2)](LICENSE): free to use, modify, and self-host for personal or internal team use, without offering it as a hosted or managed commercial service.

## Architecture

1. **Prepare & Redact**: Clones/updates a bare git mirror, checks out a detached head worktree, scans packets with `gitleaks` (redacting any hits before egress), and strips denied files.
2. **Triage, routing and static analysis**: OpenAI Decisions estimates review scope. Pack rules and Decisions select lanes and identify critical changes. Optional tools such as Opengrep and deadcode run on your machine without model calls.
3. **Finders**: DeepSeek, GLM and Haiku inspect selected packets. Opus checks critical changes.
4. **Verify, Merge & Editorial (Pluggable Agent Runners)**: A read-only coding agent verifies candidate findings directly against the head tree, merges duplicates, and performs the final editorial pass.

### Supported Agent Runners

| Runner | `runner.default` value | Binary / Auth | Notes |
|---|---|---|---|
| **Claude Code** *(default)* | `claude-code` | `claude` CLI (Claude subscription by default) | `Read`, `Grep`, `Glob` only. No personal or project MCP servers. |
| **OMP (Oh My Pi)** | `omp` | `omp` CLI (`-p --mode json`) | Read-only `--tools=read,grep,find,ast_grep,lsp` with configured profile |
| **Codex CLI** | `codex` | `codex` CLI (`exec --json --sandbox read-only`) | Sandboxed read-only OpenAI/Codex runs |
| **Antigravity CLI** | `antigravity` | `agy` CLI (`--print --mode plan --sandbox`) | Read-only plan mode in sandbox |
| **Direct API** | `direct-api` | Provider API key | Built-in read-only tool loop (`read_file`, `grep_files`, `glob_files`) jailed to the review worktree |

Set `runner.default` globally in `config/open-review-bot.yml`, or override `runner:` on any stage (`merge`, `verify`, `orchestrate`) or fallback entry. See [docs/providers-and-runners.md](docs/providers-and-runners.md).

### What the default template needs

Install your own GitHub App on the repositories you want to review. Supply its ID and private key, the three API keys below, and a Claude Code login for the OS user running the bot.

| Step | Provider and model | How you pay |
|---|---|---|
| Triage and routing | OpenAI Decisions | `OPENAI_API_KEY` |
| Main finders | DeepSeek and GLM via Refuseless | `REFUSELESS_API_KEY` |
| Additional finder | Claude Haiku 5.5 | `ANTHROPIC_API_KEY` first |
| Critical-risk finder | Claude Opus 5.5 | `ANTHROPIC_API_KEY` first |
| Verification and merge | Claude Sonnet 5.5 | Claude Code subscription |
| Final review | Claude Opus 5.5 | Claude Code subscription |

If Anthropic rejects a Haiku or Opus finder request for insufficient credits, the bot retries that request once through Claude Code on the same model. It does not check your balance or stop automatic top-ups. Rate limits and invalid keys do not trigger the switch.

Usage reports separate estimated API spend from the API-rate value of subscription calls. That value is not a second bill. See [billing and cache settings](docs/providers-and-runners.md#finder-billing-and-cache-reuse) for API-only operation.

### Security & Runner Isolation

- **Egress & publication redaction**: Inbound diffs and code packets are scanned and redacted via `gitleaks` before being sent to models, and outbound review text is also redacted before posting to GitHub.
- **Allowlisted child environment**: Child runner processes receive an allowlisted environment without `GITHUB_APP_PRIVATE_KEY` or GitHub App auth tokens.
- **Runner isolation**: External CLI runners (`claude-code`, `omp`, `codex`, `antigravity`) run in read-only mode without an OS filesystem jail (unlike `direct-api`, which enforces a `realpath` jail to the checkout). When reviewing untrusted public PRs, run the daemon under a dedicated OS user or container with strict file permissions (`chmod 600 .env`).

## Prerequisites

- [Bun](https://bun.sh) 1.x
- Node.js 26 and [pnpm](https://pnpm.io) 12.23.0 for installation
- `git`
- `gitleaks` (required for egress secret redaction during packet preparation)
- For the default template, install Claude Code and sign in with your subscription as the daemon user. For other runners, see [provider setup](docs/providers-and-runners.md).
- `go` on `PATH` for repos with `pack: go` (builds the helper that produces related-code context; without it, reviews continue but without that context)
- For optional Go static checks on Linux x86-64 or ARM64, run `./scripts/install-tools.sh` with Go installed. It installs pinned `opengrep` and `deadcode` binaries in `work/tools/bin` under the bot checkout, even if you change `work_dir`. The Go pack uses `rules/example` unless you set `static.rule_pack`. Check the daemon log for `static:` errors. A missing tool skips that check, not the whole review.

Install repository dependencies:

```bash
pnpm install --frozen-lockfile
```

## Step 1: Create and Install a GitHub App

`open-review-bot` discovers PRs and `@mention` comments using **REST polling** — no public webhook endpoint, reverse proxy, or inbound firewall ports are required.

1. In GitHub, create a new **GitHub App** (Settings → Developer settings → GitHub Apps → New GitHub App):
   - **Webhook**: Uncheck **Active** (not used).
   - **Repository permissions**:

     | Permission | Access | Purpose |
     |---|---|---|
     | **Contents** | Read-only | Bare mirror clone/fetch and commit comparison |
     | **Pull requests** | Read & write | Read PR metadata/diffs and post inline + summary reviews |
     | **Issues** | Read & write | Read `@mention` comments, add reactions, and post replies |
     | **Checks** | Read-only | Include CI check status and annotations in review context |
     | **Commit statuses** | Read & write | *(Optional)* Post commit status checks for stale-review merge gates |
     | **Metadata** | Read-only | Required by GitHub for repository access |

2. Generate a **Private key** (`.pem` file) on the App settings page and note the **App ID**.
3. Click **Install App** and grant it access to the repositories you want to review.
4. Add your App ID, private key, and model API keys to `.env` (copied from `.env.example`):

   ```bash
   (umask 077; cp -n .env.example .env)
   chmod 600 .env
   ```

   For `GITHUB_APP_PRIVATE_KEY`, store the `.pem` contents as one double-quoted line with literal `\n` escapes. Double quotes matter: systemd's `EnvironmentFile` drops backslashes from unquoted values. This appends the key in the right format (remove the empty `GITHUB_APP_PRIVATE_KEY=` line first):

   ```bash
   printf 'GITHUB_APP_PRIVATE_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' your-app.private-key.pem)" >> .env
   ```

   Then fill in the rest:

   ```dotenv
   GITHUB_APP_ID=123456
   OPENAI_API_KEY=...
   REFUSELESS_API_KEY=...
   ANTHROPIC_API_KEY=...
   ```

## Step 2: Configure & Run a Local Shadow-Mode Dry Run

Create your local configuration files (all gitignored):

```bash
cp config/open-review-bot.example.yml config/open-review-bot.yml
cp config/repos.example.yml config/repos.yml
# Optional: customize finder or direct-api providers/models
cp config/models.example.yml config/models.local.yml
```

1. Edit `config/repos.yml` to list your `owner/repo` entries, `clone_url`, `base_branches`, and `pack` (`go` or `react-ts`).
2. Keep `mode: shadow` in `config/open-review-bot.yml` while testing. Triage and routing require `OPENAI_API_KEY` by default. To skip OpenAI, set `stages.triage.enabled: false` and `stages.route.model: rules`. Rules alone do not score criticality for Opus.
3. Start with a trusted test PR. Shadow mode prevents GitHub posts but still sends review inputs to providers and can incur charges. To use only Refuseless for finders, set `stages.finders.extra_models: []` and `stages.finders.frontier: null`.

   Set `tool_memory_max_mb` to cap the shared systemd slice for memory-scoped tools in MiB (default 5120). If the user manager or memory controller is unavailable, tools run without this cap and the bot logs a warning. Deadcode runs one process at a time across reviews.

   Enqueue the PR and note the job ID. Start the worker without GitHub polling:

   ```bash
   bun run src/cli.ts enqueue owner/repo 42
   bun run src/cli.ts daemon --no-poll
   ```

4. The daemon keeps running after the queue empties. In another terminal, check the job. When it completes, replace `<job-id>` with the ID from `enqueue` to preview the requests without posting. Stop the daemon with Ctrl+C when you finish.

   ```bash
   bun run src/cli.ts status --verbose
   bun run src/cli.ts post-dry work/runs/<job-id>
   ```

- **`mode: shadow`**: Runs the full pipeline and writes `work/runs/<job-id>/review.md` locally without posting anything to GitHub.
- **`mode: live`**: Posts inline diff comments, summary review body, and completion comment to GitHub as the App.

## Step 3: PR Automation, Rules & `@mention` Triggers

### Automatic PR reviews

`auto_review` defaults to `false` to prevent unexpected model spend. When you set `auto_review: true` in `config/open-review-bot.yml`:

- Every `poll_interval_s` seconds, the daemon polls open, non-draft PRs targeting configured `base_branches`.
- Only PRs opened at or after `review_since` (an ISO-8601 timestamp in `config/open-review-bot.yml`, or the daemon start time if omitted) are enqueued.
- Subsequent pushes to a PR do not automatically trigger re-reviews.

### `@mention` triggers in PR comments

Human commenters can trigger reviews directly on any open PR (works even when `auto_review: false`):

- `@<handle> review` — incremental review since the last reviewed commit on that PR
- `@<handle> full review` — fresh full review of the PR
- `@<handle> full review --force` — force a fresh full review even if the current head SHA was already reviewed

Matches `mention_handle` (default `open-review-bot`) or the GitHub App's own login, case-insensitively. Bot comments are ignored.

### Per-repo customization

In `config/repos.yml` and repository directories (all local overlays are gitignored):

- **`base_branches` & `pack`**: Configure target branches (e.g. `[main, develop]`) and stack pack (`go` or `react-ts`).
- **Prompt & routing overlays (`profiles/<repo-name>/`)**: Folder name uses the repository name **without** the `owner/` prefix (for example `profiles/example-go-service/notes.md` for `acme/example-go-service`). Supports `notes.md` (repo context injected into review prompts), `lanes/<lane>.md`, `finder/<lane>.md`, and `route-rules.yml`.
- **Custom OpenGrep rules (`rules/<repo-name>/*.yaml`)**: Set `static.rule_pack: rules/<repo-name>` under the repo entry in `config/repos.yml`. Whenever `static:` is present, `static.deadcode_modules` is required. List Go module directories, use `"."` for a root module, or set `static.deadcode_modules: []` if unused.
- **Path filtering**:
  - `deny_paths` (repo-level): Globs stripped from diffs and packets before any model sees them (extends the built-in secret/env denylist).
  - `lanes.<lane>.exclude` (per-lane): Globs excluded from a specific review lane's `triggers`.
  - `sensitive_paths` (repo-level): High-risk path globs highlighted during triage and prioritization.
- **Optional stale-review thresholds**: Configure `stale_review` (`max_commits`, `max_lines`) in `config/open-review-bot.yml`. For PRs targeting configured `base_branches` (unless `review_status: false` is set on the repo), the poller updates a commit status check and marks stale heads once new commits exceed those thresholds.

## Step 4: Pre-PR CLI Reviews & Multi-Machine Setup with Tailscale

You can run the `open-review-bot` daemon on one always-on machine (such as a workstation or home server) and submit pre-PR branch reviews or inspect the web dashboard from laptops and other machines over **Tailscale**.

### Server setup (always-on host)

1. **Generate a developer token and SHA-256 hash** (save the plaintext token for the developer's client setup; only the hash is stored on the server):

   ```bash
   TOKEN=$(openssl rand -hex 32)
   echo "Token (give to developer): $TOKEN"
   printf '%s' "$TOKEN" | sha256sum
   ```

   Add the hash to `.env` on the server:

   ```dotenv
   REVIEW_BOT_TOKEN_SHA256_ALICE=<64-hex-sha256>
   ```

2. **Configure `http:` and `identities:`** as top-level blocks in `config/open-review-bot.yml`:

   ```yaml
   http:
     listen: "127.0.0.1:8443"
     public_origin: "https://<machine>.<tailnet>.ts.net:8443"

   identities:
     - name: alice
       token_sha256_env: REVIEW_BOT_TOKEN_SHA256_ALICE
       repos:
         owner/repo: [read, submit]
   ```

3. **Expose privately on your tailnet with Tailscale Serve**:

   ```bash
   tailscale serve --bg --https=8443 http://127.0.0.1:8443
   ```

   `http.public_origin` (including host and port) must match the `Host` header forwarded by Tailscale Serve; mismatched hosts are rejected with `421 Misdirected Request`.

4. **Install and start the systemd user service**:

   ```bash
   cp deploy/open-review-bot.service.example deploy/open-review-bot.service
   # Edit WorkingDirectory, EnvironmentFile, PATH, ExecStart, and log paths to match your checkout
   ./deploy/install.sh
   sudo loginctl enable-linger "$USER"
   ```

### Client setup (developer machines)

On each developer machine, clone the repository and run `./install.sh` (installs dependencies, prompts for the server URL and personal token, writes `open-review-bot.local.json`, installs `~/.local/bin/open-review-bot`, and optionally symlinks `skills/open-review-bot` for your coding agent):

```bash
git clone <your-open-review-bot-repo-url>
cd open-review-bot
./install.sh
```

Then push a branch in any configured repo and submit a pre-PR review:

```bash
open-review-bot check
open-review-bot submit --base-ref main --title "Short summary"
open-review-bot review-status <job_id>
open-review-bot review-result <job_id>
```

See [docs/developer-guide.md](docs/developer-guide.md) for the full remote CLI reference.

## Development & Safety Checks

```bash
pnpm typecheck            # TypeScript check
bun test                  # Unit & integration test suite
./scripts/check-leaks.sh  # Secret & tracked-config scan
```

## Documentation

- [docs/providers-and-runners.md](docs/providers-and-runners.md) — Agent runners (`claude-code`, `omp`, `codex`, `antigravity`, `direct-api`) and model/provider overrides (`config/models.local.yml` / `config/models.yml`).
- [docs/developer-guide.md](docs/developer-guide.md) — Installing the remote CLI (`./install.sh`) and submitting pre-PR reviews.
- [docs/contracts.md](docs/contracts.md) — Module interfaces, run directory layout, egress redaction, and review publication contracts.
- [LICENSE](LICENSE) — Elastic License 2.0 (ELv2).
