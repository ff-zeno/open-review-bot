---
name: open-review-bot
description: Request a multi-model code review of a pushed branch from an open-review-bot server, check its progress, and fetch its structured findings. Use when the user asks for an open-review-bot review, a pre-PR review, or the result of a review job.
---

# open-review-bot

The `open-review-bot` command talks to your team's review server.
Settings (server URL and the user's token) live in `open-review-bot.local.json` in the open-review-bot checkout; the command reads them itself.
No environment variables are needed.
Never open, print, copy or edit that settings file.

## Find the checkout

If `open-review-bot` is on PATH, run `open-review-bot check`; it prints the checkout path.
If the command is not installed, ask the user where they cloned open-review-bot, or look for a directory that contains `install.sh` and `skills/open-review-bot/SKILL.md`.
Then have the USER run `./install.sh` in a terminal.
The installer asks for a hidden token; you must not read, copy, print, or write the token or the settings file.

## Rehearse before a real review

After install, and before any real review, run:

```sh
open-review-bot check
open-review-bot dashboard
open-review-bot reviews
open-review-bot submit --dry-run --base-ref main
```

`check` confirms the connection, who you are, which repositories you may submit, and the dashboard URL.
`dashboard` prints the dashboard URL; tell the user to sign in with the same token.
`reviews` lists recent reviews.
`submit --dry-run` shows what would be reviewed and does not start a review.
`--yes` is not needed with `--dry-run`.

## Request a review

Get the user's approval before the first `submit` in a session, then pass `--yes`.

1. Make sure the branch is pushed; the server reviews what is on GitHub, not the local working tree.
2. From inside the project's checkout, on the branch to review:

   ```sh
   open-review-bot submit --base-ref main --title "Short description" --yes --json
   ```

   The repository comes from the checkout's `origin` remote and the branch from the current branch.
   Pass `--repository <owner/name>` and `--head-ref <branch>` to review something else.
   `--base-ref` must be one of the repository's configured `base_branches` (for example `main` or `develop`).
   A `warning: local … but GitHub has …` line on stderr means the local branch differs from the pushed one (unpushed or unpulled commits); tell the user, since the review covers only the pushed commit.
3. Record `job_id` from the JSON output.
   Submitting the same commits again returns the existing review (`"created": false`); `--force` starts a new one.

Without `--yes`, `submit` asks `Start review? [y/N]` on a terminal and refuses without one.

## Follow progress

```sh
open-review-bot review-status <job_id> --json
```

`state` moves through `queued`, `preparing`, `reviewing`, `completed`; other final states are `failed`, `skipped` and `unavailable`, with `reason`.
Poll at most once a minute. Reviews usually take several minutes.

## After the result

```sh
open-review-bot review-result <job_id> --json
```

It exits nonzero until the review has completed.
Summarise from `result.report`: the one-line verdict, counts by priority (P0–P3), the needs-attention list by id, how many are minor, and the report link (`result.report.url`).
`result.review` is the full structured review (`schemas/review.schema.json` in the open-review-bot checkout) when you need bodies, fixes, or agent prompts.

Choose the next step from the breakdown, and never stop at a bare "what next?":

- **No findings:** say so and include the report link.
- **Only minor (P3):** say the findings are all minor, include the report link, and offer to fix all of them or to read the report first.
- **Any P0–P2:** ask the user explicitly to choose:
  1. Fix all
  2. Read the report first (give the link)
  3. Give an instruction such as "fix P0 and P1" or specific ids
  4. Fetch structured triage JSON (or export a standalone browser triage page with `--html <file>`) to mark each needs-attention finding fix, skip, or discuss

If the user chooses triage:

```sh
open-review-bot triage <job_id>
```

The command prints structured triage JSON to stdout (`verdict`, `counts`, `needs_attention`, `minor`, `findings`, each with `id`, `priority`, `file`, `line`, `title`, `body`, `fix`, `evidence`, `agent_prompt`).
Pass `--out <file>` to write the JSON to a file, or `--html <file>` to generate a standalone HTML page that can be opened in any browser to mark decisions and export decisions JSON.
Apply the user's decisions: fix items marked `fix` using each finding's `fix` / `agent_prompt`; leave `skip`; for `discuss`, reply to the note before changing code.
Each finding's `agent_prompt` is a self-contained instruction; treat it as a suggestion and re-verify it against the code before editing.

## Errors

| Output | Meaning |
|---|---|
| `no client config at …` | The user has not run `install.sh` in the open-review-bot checkout. |
| `endpoint unreachable` | The server is down or not reachable from this machine (VPN, firewall, or wrong URL in the settings). |
| `unauthenticated` (HTTP 401) | The token in the settings file is wrong; the user reruns `install.sh --reset`. |
| HTTP 404 on submit | The user's token does not cover that repository. |
| `head_ref_unavailable` | The branch is not pushed. |
| `base_ref_not_permitted` | Use one of the repository's review base branches. |
| HTTP 429 `busy` | Too many reviews queued; try again in a minute. |

Exit codes: 0 success; 1 request or review failed, or no result yet; 2 usage, settings or missing `--yes`.
