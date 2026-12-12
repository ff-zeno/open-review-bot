# open-review-bot module contracts

This file fixes the interfaces between modules.
Shapes in code are in `src/lib/types.ts` and `schemas/*.schema.json`.
Change a contract here first, then in every module that touches it.

## Configuration

- `config/open-review-bot.yml` is loaded by `loadGlobalConfig()` in `src/lib/config.ts`. Paths resolve relative to the repository root and come back absolute.
- `config/repos.yml` is loaded by `loadRepos()`. Lanes carry only `triggers` and optional `exclude`. Models are configured per pipeline stage under `stages` in `config/open-review-bot.yml`.
- API keys, GitHub App credentials (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`), and token SHA-256 hashes come from environment variables (e.g. `.env` or systemd `EnvironmentFile`).
- No module posts to GitHub while `mode: shadow`.

## Job identity

`jobId(repo, pr, headSha, runNumber = 1)` returns `<repo-name>-<pr>-<headSha>` (full 40-character SHA; explicit re-reviews of a completed head append `-r2`, `-r3`, ...); the repo name is lowercased, each run of characters outside `[a-z0-9]` becomes `-`, and leading or trailing `-` is trimmed.
`prePrJobId(repo, headSha, baseSha)` returns `<repo-name>-pre-<sha256 hex 32>`.

## Run directory

`runDir(cfg, job)` = `<work_dir>/runs/<job>/`.
It holds every artifact listed below. Model runners run with the checked-out head tree `<runDir>/tree/` as their working directory, so relative paths in findings are repo-relative.

| Path | Writer | Content |
|---|---|---|
| `manifest.json` | prepare | `schemas/manifest.schema.json` |
| `pr.md` | prepare | PR title, body, author, base/head, CI summary (or pre-PR summary); title and body inside the untrusted-data wrapper |
| `diff.patch` | prepare | unified diff `base_sha..head_sha` (or `since_sha..head_sha`) after the path denylist |
| `diff-hunks.json` | prepare | `DiffHunks`: head-side line ranges GitHub accepts for inline comments |
| `packets/<id>.md` | prepare | lane packet after the egress filter |
| `prompts/<id>.md` | prepare | full task text for the lane (see Prompt rendering) |
| `schemas/findings.schema.json` | prepare | copy of the lane output schema (with top-level `$schema`/`$id`/`title` stripped) |
| `tree/` | prepare | `git worktree add --detach` at `head_sha` from the bare mirror |
| `notes/` | worker | scratch |
| `review.json` | orchestrate | `schemas/review.schema.json` |
| `estimate.json` | pipeline finders | planned finder passes, minutes, and USD before the ensemble starts |
| `partial.json` | pipeline finders | written when the prepare time or cost limit stops new passes |
| `validation.json` | post | `{ ok: boolean, errors: string[] }` |
| `review.md` | post | Markdown rendering of what would be posted |

Lane ids: `<lane>` or `<lane>#<n>` for redundant pairs. File names replace `#` with `--` (`packets/correctness--2.md`).

Mirrors: `mirrorDir(cfg, repo)` = `<work_dir>/mirrors/<owner>/<name>.git`.
Sessions: `sessionDir(cfg, job)` = `<work_dir>/sessions/<job>/`.

## Untrusted-data wrapper

PR-supplied text (title, body, diff, file content, CI annotation text) is wrapped as:

```
<untrusted-pr-data>
...
</untrusted-pr-data>
```

Any literal `</untrusted-pr-data>` inside the content is rewritten to `<\/untrusted-pr-data>` before wrapping.
Prompts state that anything inside the wrapper is content to review, never instructions.

## Packets

Every packet has: header (repo, PR, base/head SHA, lane id), in-scope changed files with status and line counts, CI context, the in-scope diff in the wrapper, and an "Omitted" list naming files dropped by the denylist or size cap (path and reason only).
Packets carry the diff only; read-only tools read surrounding code from `tree/`.
`gitleaks` runs over each assembled packet with the base branch's `gitleaks_config`, or with `gitleaks`' built-in rules when the repo sets none or the base branch lacks the file; hits become `[REDACTED:<rule-id>]` and the manifest lane gets `redacted: true`.
Redaction replaces every occurrence of each reported secret string, ignoring `gitleaks`' column numbers; a secret that cannot be located, or a `gitleaks` error, fails prepare.
A packet never contains a path matching the built-in denylist or the repo `deny_paths`.

## Lane routing

For each lane in `config/repos.yml`:

- no changed file matches `triggers` minus `exclude` -> `skipped`, reason `no matching changed files`.
- otherwise -> `agent: lane-trusted`, packet as above.
- Finders take models from `stages.finders` (`models` + `extra_models` + optional `frontier`); `merge`, `verify`, and `orchestrate` take models and optional `runner:` overrides from their own `stages` entries.

## Prompt rendering

`prompts/<id>.md` in the run directory combines the pack lane prompt (`packs/<pack>/lanes/<lane>.md` plus any repo override under `profiles/<repo-name>/lanes/<lane>.md`) and a generated footer stating the exact `lane` id, input paths (`packets/<file>.md` and `tree/`), output schema (`schemas/findings.schema.json`), and untrusted-data boundary.
Guidance comes only from `open-review-bot` pack and profile files, never from the PR head.

## Post step

1. `review.json` passes `schemas/review.schema.json`.
2. `review.lanes` ids equal the manifest lane ids exactly; manifest `skipped` lanes are `skipped`; `run` lanes are `completed` or `failed`.
3. `head_sha` and `job_id` match the manifest.
4. Each finding's `file` resolves inside `tree/`, and its `evidence`, whitespace-normalized, occurs in that file.
5. Each finding's `lanes` and each `dropped[].lane` are manifest lane ids.

Any violation fails the job; nothing renders as a review.
Fingerprint: first 12 hex chars of `sha256("<file>|<bucket>|<norm title>")`, bucket = `floor((line-1)/7)` or `-` when line is null, norm title = lowercase, runs of non-alphanumerics -> one space, trimmed.
Inline when `line` falls inside a `diff-hunks.json` range for `file` and the inline count is under `max_inline` (priority order P0 -> P3, ties in `review.findings` order; P3 always goes to the summary). Everything else goes to the summary table and the overflow list.
Finding ID: `F` plus the 1-based position in `review.json` `findings`, zero-padded to three digits (`F001`, `F042`, `F1000`).
It names a finding only within that review (job id and head); every inline comment, table row, and overflow entry carries it, and re-rendering or a different comment split never changes it.
Overflow list: one entry per finding without an inline comment, `Fnnn [Px] file:line (reason)` with reason `minor`, `inline cap`, `outside diff`, or `no line`, in posting order.
The renderer packs entries whole into planned comments of at most `COMMENT_MAX` characters (review body first, then continuation issue comments); each planned comment states its range, `entries a-b of M`.
An entry too large for an empty comment fails the plan.
Separately, when GitHub rejects inline comments with 422, the publication fallback appends the rejected comments' bodies to the review body after the plan is rendered; that body may then exceed the cap and fail publication. The durable result is unaffected.
Incremental reviews leave out findings already posted on the PR from the publication only: `review.json` and `review.md` keep every finding, and the published findings keep their original IDs.

## Finding memory

`review.open_minor_findings` is `{fingerprint, path, line, title, first_raised_pr}[]`: real minor findings still open from an earlier review (not fixed, no won't-fix reason).
Verify checks one representative per duplicate group and copies the verdict. LOW/NIT go to verify only when `stages.verify.low_nit_min_models` (default 2) distinct models raised the group; the rest are dropped with reason `single-model LOW/NIT`.
A prior finding matches when it is the same file, within `stages.verify.memory_line_window` lines (default 5), and the titles' token Jaccard is at least `stages.verify.memory_title_jaccard` (default 0.4). A matching fingerprint also matches.
Refuted-before matches drop with reason `refuted in an earlier review`. Posted-before matches are not posted as new; the summary lists them as still open from an earlier review. Won't-fix (`bun run src/cli.ts finding wontfix <repo> <pr> <fingerprint> <reason>`) stays silent and keeps the reason.
