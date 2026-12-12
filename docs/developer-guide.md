# open-review-bot Developer Guide

`open-review-bot` runs a multi-model code review of a pushed branch and returns structured findings.
Reviews start only when you ask for one.
Pre-PR results stay on the review server; nothing is posted to GitHub.

You receive a personal access token from the server operator, privately.
It identifies you and lists the repositories you may review.
Every review you start shows your name on the dashboard and in the API.
Keep the token private: never commit it, paste it into chat, or put it in a shared file.

## 1. Network access (Tailscale)

Your operator runs the `open-review-bot` daemon and exposes its web dashboard and API privately over Tailscale (see the [server setup instructions in README.md](../README.md#step-4-pre-pr-cli-reviews--multi-machine-setup-with-tailscale)).

1. Install Tailscale: <https://tailscale.com/download>
2. Sign in with your Tailscale account and accept the share/tailnet access from the operator.
3. Confirm your machine can reach the configured `open-review-bot` server URL (for example `https://<machine>.<tailnet>.ts.net:8443`).
4. Open that URL in a browser and sign in with your personal token to view the dashboard.

## 2. Install

You need `git` and [Bun](https://bun.sh) 1.x. For installation, use Node.js 26 and `pnpm` 12.23.0.

```sh
git clone <your-open-review-bot-repo-url>
cd open-review-bot
./install.sh
```

The installer asks for the review server URL and your personal token.
It saves both in `open-review-bot.local.json` in the checkout (gitignored, mode `600`), installs `open-review-bot` in `~/.local/bin`, and runs `open-review-bot check`.

No environment variables are needed; the command finds its settings file on its own from any directory.
If the installer reports that `~/.local/bin` is not on your `PATH`, add the line it prints to your shell profile.

To update: `git pull && ./install.sh`.
To change the URL or token: `./install.sh --reset`.

In an interactive terminal, the installer also asks for each detected coding-agent harness (Claude Code, Codex, OMP) whether to link `skills/open-review-bot` into that harness's skills directory (`~/.claude/skills`, `~/.agents/skills`, or `~/.omp/agent/skills`).
The default is no, so press Enter if you manage skills yourself.
Existing skills at the destination are moved to `~/.open-review-bot-skill-backups/` before linking.

## 3. Check the setup

From a project checkout you want to review:

```sh
open-review-bot check
open-review-bot dashboard
open-review-bot reviews --limit 3
open-review-bot submit --dry-run --base-ref main
```

- `check` reports the checkout, settings file, server URL, token identity, repositories you may submit, dashboard URL, and whether the current repository is covered.
- `dashboard` prints the dashboard URL; sign in with the same token.
- `reviews` lists recent reviews, newest first.
- `submit --dry-run` resolves refs and shows what would be reviewed without starting a job.

## 4. Request a review

Push your branch first; the server reviews what is on GitHub, not your local working tree.
Then, from your project checkout on that branch:

```sh
open-review-bot submit --base-ref main --title "Short description of the change"
```

The repository is inferred from the checkout's `origin` remote and the head branch from the current branch.
To review another repository or branch, pass `--repository owner/name --head-ref my-branch`.
If your local branch differs from GitHub's, `submit` prints a warning; the review always covers the pushed commit.

Interactive runs show what will be reviewed and prompt `Start review? [y/N]`.
Only `y` or `yes` starts the review; anything else cancels without spending credits.
Scripts and non-interactive agents must pass `--yes` after explicit human confirmation, otherwise `submit` exits with code `2` and starts nothing.

- `--base-ref` must be one of the repository's configured `base_branches` (for example `main` or `develop`).
- The branch is resolved to its current commit at submit time; later pushes are not included.
- To pin exact commits, pass `--head <40-char sha> --base <40-char sha>`; the base commit must be on the base branch.
- Submitting the same repository and head again reuses an active or completed review with a stored result, including a PR review. Pass `--force` to explicitly start a fresh review.

With `--json`, the output is a JSON object containing `job_id`:

```json
{"job_id":"…","state":"queued","created":true,"repository":"acme/example-service","head_sha":"…","base_sha":"…","base_ref":"main"}
```

## 5. Check progress

```sh
open-review-bot review-status <job_id>
```

`state` moves through `queued`, `preparing`, `reviewing`, and `completed`.
`stage` names the active pipeline stage while running, and `requested_by` names who started it.
Other final states are `failed`, `skipped`, and `unavailable`, with `reason` explaining why.
Poll at most once a minute, or watch progress in the web dashboard.

For scripted inspection, `GET /v1/reviews/<job_id>` and `GET /v1/reviews` include recorded `costs` from the invocation ledger (usage estimates, not reconciled invoices).

## 6. Get the result

```sh
open-review-bot review-result <job_id>
open-review-bot review-result <job_id> --json
```

`review-result` exits nonzero until a completed result exists, so it is safe to check before completion.

Human output prints a one-line verdict, priority counts, each needs-attention finding (`id`, priority, `file:line`, title), minor count, and the report URL.
`--json` returns the full status payload including `result.report`.

Completed reviews also have a browser report at `GET /reviews/<job_id>` (protected by the same cookie session as the dashboard).

The JSON `result.report` shape:

```json
{
  "url": "https://review.example/reviews/job-id",
  "counts": { "P0": 0, "P1": 1, "P2": 13, "P3": 52 },
  "needs_attention": [{ "id": "F001", "priority": "P1", "minor": false, "title": "…", "file": "…", "line": 10, "category": "correctness", "effort": "moderate", "verifier": "confirmed" }],
  "findings": []
}
```

`result.review` follows `schemas/review.schema.json`. Finding IDs (`F001`…) match the GitHub comment numbering.
Incomplete or failed reviews have no `result.report` and no report page.

## 7. Structured triage JSON (and optional HTML export)

```sh
open-review-bot triage <job_id> [--out <file>] [--html <file>]
```

Outputs structured triage JSON (`schema_version`, `job_id`, `verdict`, `counts`, `needs_attention`, `minor`, `findings`, `walkthrough`) to stdout for coding agents and scripts.
Pass `--out <file>` to write the JSON to a file, or `--html <file>` to write a self-contained browser HTML triage page.
Exits nonzero if the review is not completed.

## 8. Exit codes and errors

| Exit | Meaning |
|---|---|
| `0` | Success |
| `1` | Request failed, review failed, cancelled at prompt, or no result yet |
| `2` | Usage error, missing confirmation, or missing/invalid settings file |

| Error | Fix |
|---|---|
| `no client config at …` | Run `./install.sh` in the `open-review-bot` checkout. |
| `endpoint unreachable` | Check that Tailscale is running and the server is reachable. |
| `confirmation required` | Confirm with the user, then rerun with `--yes`. |
| `no --repository given …` / `no --head-ref given …` | Run inside a GitHub checkout on a branch, or pass the flag. |
| HTTP 401 | Token rejected; run `./install.sh --reset`. |
| HTTP 404 on submit | Your token does not cover that repository or lacks `submit` permission. |
| `base_ref_not_permitted` | Use one of the repository's configured `base_branches`. |
| `head_ref_unavailable` | Push the branch to GitHub first. |
| HTTP 429 `busy` | Too many pre-PR reviews queued; retry shortly. |

Each command sends one request (two when resolving branch refs) and never retries automatically.

## Rules for agents

The skill at `skills/open-review-bot` carries these rules for coding agents:

- Rehearse with `check`, `dashboard`, `reviews`, and `submit --dry-run` before the first real review.
- Never run `submit` without the user's explicit approval for the specific review, then pass `--yes`.
- Push the branch first, submit with `--json`, and record `job_id`.
- Poll `review-status <job_id> --json` at most once a minute until `state` is final.
- Fetch `review-result <job_id> --json` or `triage <job_id>` and summarize from `result.report` or the structured triage JSON.
- Never open, print, or copy `open-review-bot.local.json`, and never ask for or handle the token directly (the user runs `./install.sh`).
