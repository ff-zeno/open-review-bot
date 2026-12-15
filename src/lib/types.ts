// Shared contracts. JSON shapes mirror schemas/*.schema.json; keep both in step.

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type LaneAgent = "lane-trusted";
export type Category = "security" | "correctness" | "runtime" | "contracts" | "tests" | "hygiene" | "docs" | "data" | "deploy" | "performance" | "a11y" | "ux";
export type PackName = "go" | "react-ts";
export type Priority = "P0" | "P1" | "P2" | "P3";
export type Effort = "quick" | "moderate" | "involved";
export type PipelineKind = "v1" | "v2";
export type AgentRunnerKind = "claude-code" | "omp" | "codex" | "antigravity" | "direct-api";

/** One model pick in the v2 stage routing table. */
export interface StageModelPick {
  model: string;
  thinking: Thinking | null;
  /** Optional harness override for this pick (defaults to stage or global `runner.default`). */
  runner?: AgentRunnerKind;
}

export interface RunnerConfig {
  /** Default agent harness for verify, merge, and orchestrate stages (default: claude-code). */
  default: AgentRunnerKind;
  claude_code?: { binary?: string; use_api_key?: boolean };
  omp?: { binary?: string; profile?: string };
  codex?: { binary?: string };
  antigravity?: { binary?: string };
  direct_api?: { max_turns?: number };
}

/**
 * Stage -> model, thinking, fallbacks.
 * `route.model` is `rules+jev` (or `rules` / `jev` / `openai`), not a provider/id.
 */
export interface TriageThresholds {
  compact_max_files: number;
  compact_max_lines: number;
  full_min_files: number;
  full_min_lines: number;
  lane_threshold: number;
}

export interface TriageConfig extends TriageThresholds {
  enabled: boolean;
  critical_behavior_threshold: number;
  master: TriageThresholds;
}

export interface StageRouting {
  triage?: TriageConfig;
  route: { model: string; thinking: Thinking | null; fallbacks: StageModelPick[] };
  finders: {
    models: StageModelPick[];
    /** Extra finder models on every lane (Haiku). */
    extra_models: StageModelPick[];
    claude_code_on_credit_exhaustion?: boolean;
    frontier: { model: string; thinking: Thinking | null; fallbacks: StageModelPick[] } | null;
    /** Finder passes run in parallel, bounded by this (1..16, default 8). */
    concurrency: number;
    /** Hard wall clock per finder pass attempt; the process group is killed past it, then retried once (30..3600, default 600). */
    timeout_s: number;
    /** Kill a finder pass attempt whose model stream is silent this long, then retry once (30..3600, default 90). */
    idle_timeout_s?: number;
    /** Shared OpenRouter/DeepInfra output ceiling for all OMP stages (default 49152). */
    max_output_tokens?: number;
    /** In-flight finder calls per model id or provider family; a model id key wins; Anthropic without a key is unlimited. */
    provider_concurrency?: Record<string, number>;
    /** Substring of the model id → pass timeout seconds (default none). */
    timeout_overrides?: Record<string, number>;
    /** `ensemble: large` when packet count exceeds this (default 8). */
    large_packet_threshold?: number;
    /** Opus frontier packet cap on large PRs (default 4). */
    frontier_packet_cap?: number;
    /** Cluster/packet token budget for large PRs (default 25000). */
    deepseek_token_budget?: number;
    /** Relmap share of the cluster budget on large PRs (default 0.3). */
    relmap_fraction?: number;
    /** Preparing-stage wall clock in minutes (default 120). */
    prepare_timeout_min?: number;
    /** Stop new finder passes once billed spend reaches this USD amount (default 25). */
    cost_ceiling_usd?: number;
    /** Top-level dirs bundled together instead of treated as services. */
    non_service_dirs?: string[];
  };
  merge: { model: string; thinking: Thinking | null; runner?: AgentRunnerKind; fallbacks: StageModelPick[] };
  verify: {
    model: string;
    thinking: Thinking | null;
    runner?: AgentRunnerKind;
    fallbacks: StageModelPick[];
    /** Verifier batches run in parallel, bounded by this (1..16, default 4). */
    concurrency: number;
    /** Hard wall clock per batch attempt; the process group is killed past it (30..3600, default 300). */
    timeout_s: number;
    /** Extra attempts on the primary model before fallbacks (0..3, default 1). */
    retries: number;
    /** LOW/NIT go to verify only when this many distinct models raised the group (default 2). */
    low_nit_min_models?: number;
    /** Match a prior finding in the same file within this many lines (default 5). */
    memory_line_window?: number;
    /** Token Jaccard threshold for a similar title (default 0.4). */
    memory_title_jaccard?: number;
  };
  orchestrate: { model: string; thinking: Thinking | null; runner?: AgentRunnerKind; fallbacks: StageModelPick[] };
}


// ---- config/open-review-bot.yml ----
export interface GlobalConfig {
  /** Absolute repository root; set by the loader, not the file. */
  root: string;
  mode: "shadow" | "live";
  /** Absolute after loading. */
  work_dir: string;
  /** Absolute after loading. */
  state_db: string;
  /** Agent runner configuration for verify, merge, and orchestrate stages. */
  runner?: RunnerConfig;
  /** GitHub App credential env var names (defaults: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY). */
  github?: {
    app_id_env: string;
    private_key_env: string;
  };
  /** Legacy OMP settings (still honored when runner is "omp"). */
  omp?: { binary: string; profile?: string; v2_profile: string; coordinator_model?: string; coordinator_thinking?: Thinking | null };
  /** Legacy env var mapping (optional; prefer `github:`). */
  infisical?: {
    project_id?: string;
    env?: string;
    path?: string;
    anthropic_key_env?: string;
    github_app_id_env: string;
    github_app_private_key_env: string;
  };
  concurrency: number;
  /** Daemon-wide maximum concurrent child agent processes across all jobs and stages. */
  omp_process_limit: number;
  /** Shared memory limit in MiB for memory-scoped tools. */
  tool_memory_max_mb?: number;
  poll_interval_s: number;
  /**
   * ISO-8601. Automatic reviews only for PRs opened (`created_at`) at/after this
   * instant. Unset → daemon process start (no backlog).
   */
  review_since?: string | null;
  /** Matched case-insensitively as `@handle`; also the App bot login. Default `open-review-bot`. */
  mention_handle?: string;
  coordinator_timeout_min: number;
  retention: { run_days: number; work_size_cap_gb: number; /** Hours without progress before an unheld job is abandoned. Loader default 24. */ abandon_hours?: number };
  /** Pipeline mode (v2 is default and only active pipeline). */
  pipeline?: PipelineKind;
  /** Stage routing table; required in open-review-bot.yml, set by the loader. */
  stages?: StageRouting;
  /** Poll open PRs and enqueue new ones automatically. Loader default false: only mentions and API submissions spend. Omitted on hand-built test fixtures (= false). */
  auto_review?: boolean;
  /** Commit/line thresholds for stale-review reminders on develop PRs. */
  stale_review?: { max_commits: number; max_lines: number };
  /** Authenticated in-daemon HTTP listener; null/omitted disables it. */
  http?: HttpConfig | null;
  identities?: Identity[];
}

export interface HttpConfig {
  hostname: string;
  port: number;
  /** Externally visible origin, e.g. https://review.example.ts.net. Required unless dev_insecure_http. */
  public_origin: string;
  /** Explicit local development: loopback only, http origin allowed, cookies without Secure. */
  dev_insecure_http: boolean;
  session_ttl_s: number;
  max_body_bytes: number;
  /** Active (queued, preparing, reviewing) pre-PR jobs admitted before new submissions get 429. */
  max_active_pre_pr: number;
}

export interface RepoPermission {
  read: boolean;
  submit: boolean;
}

export interface Identity {
  name: string;
  /** Lowercase hex SHA-256 of the bearer token. */
  token_sha256: string;
  repos: Record<string, RepoPermission>;
}

// ---- config/repos.yml ----
export interface LaneModel {
  model: string; // provider/model id
  thinking: Thinking;
}

export interface LaneConfig {
  triggers: string[];
  exclude?: string[];
}

export interface RepoConfig {
  /** owner/name; the map key in repos.yml. */
  name: string;
  /** Stack pack: go | react-ts. Required. */
  pack: PackName;
  sensitive_paths?: string[];
  base_branches: string[];
  /** Enable the open-review-bot commit status and stale marker for base-branch PRs (default true). */
  review_status?: boolean;
  /** @deprecated Use `review_status` instead. */
  flux_review_status?: boolean;
  /** Release PR base branch (default master). */
  release_base?: string;
  /** Release PR head branch (default develop). */
  release_head?: string;
  clone_url: string;
  max_inline: number;
  gitleaks_config: string | null;
  deny_paths: string[];
  lanes: Record<string, LaneConfig>;
  /** v2 static stage: repo-relative OpenGrep rule dir (in this repository) and Go module dirs for the deadcode diff. */
  static?: { rule_pack: string; deadcode_modules: string[] };
}

// ---- schemas/manifest.schema.json ----
export interface ManifestLane {
  id: string;
  lane: string;
  status: "run" | "skipped";
  skip_reason?: string;
  agent?: LaneAgent;
  model?: string;
  thinking?: Thinking;
  task_agent?: string;
  task?: string;
  packet?: string;
  output_schema?: "schemas/findings.schema.json";
  redacted?: boolean;
  matched_files?: string[];
}

export interface Manifest {
  schema_version: 1;
  job_id: string;
  repo: string;
  /** Pull request number; null for pre-PR jobs. */
  pr: number | null;
  head_sha: string;
  base_sha: string;
  base_ref: string;
  created_at: string;
  max_inline: number;
  lanes: ManifestLane[];
}

// ---- schemas/findings.schema.json (lane output) ----
export interface LaneFinding {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "NIT";
  category: Category;
  confidence: "high" | "medium" | "low";
  file: string;
  line: number | null;
  title: string;
  problem: string;
  evidence: string;
  fix: string;
  agent_prompt: string;
}

export interface LaneResult {
  lane: string;
  model: string;
  approve: boolean;
  findings: LaneFinding[];
}

// ---- schemas/review.schema.json ----
export interface ReviewLane {
  id: string;
  status: "completed" | "failed" | "skipped";
  reason?: string;
  raw_findings: number;
  note?: string;
}

export interface ReviewFinding {
  priority: Priority;
  category: Category;
  effort?: Effort;
  sub_label?: string;
  file: string;
  line: number | null;
  title: string;
  body: string;
  fix: string;
  evidence: string;
  agent_prompt: string;
  lanes: string[];
  verifier?: "confirmed" | "refuted" | "not_run";
}

export interface Review {
  schema_version: 1;
  job_id: string;
  head_sha: string;
  walkthrough: string[];
  lanes: ReviewLane[];
  findings: ReviewFinding[];
  dropped: { lane: string; file: string; line?: number | null; title: string; reason: string }[];
  /** Real minor findings still open from an earlier review (not fixed, no won't-fix reason). */
  open_minor_findings?: { fingerprint: string; path: string; line: number | null; title: string; first_raised_pr: number | null }[];
}

// ---- prepare output: run/diff-hunks.json ----
/** Head-side line ranges per file that GitHub accepts for inline comments (RIGHT side of the PR diff). */
export type DiffHunks = Record<string, Array<[start: number, end: number]>>;

// ---- v2 cascade: static stage, consolidation, eval ----
/** One finding entering consolidation, from a lane or from the static stage. */
export interface Candidate extends LaneFinding {
  /** Stable id: first 12 hex of sha1(`${source}\0${origin}\0${file}\0${line ?? ""}\0${title}`). */
  id: string;
  source: "lane" | "static";
  /** Lane id (e.g. "correctness#2") for lane findings; "static" for static findings. */
  lane: string;
  /** provider/model for lane findings; "opengrep:<rule-id>" or "deadcode" for static findings. */
  origin: string;
}

export type EvidenceCheck = "ok" | "moved" | "failed" | "absent";

/** Candidates the consolidation script believes describe the same defect. */
export interface CandidateGroup {
  id: string; // "G1", "G2", ... in report order
  /** Candidate ids; the first is the representative (most severe, then best evidence check). */
  members: string[];
  file: string;
  line: number | null;
  /** Distinct origins (models or static rules) among members. */
  agreement: number;
  lanes: string[];
  /** Representative's evidence check: ok = quote found within ±3 lines of `line`; moved = found elsewhere in the file (line corrected); failed = not in file; absent = no quote given. */
  evidence: EvidenceCheck;
  /** True when `line` falls inside a head-side hunk of the PR diff. */
  in_diff: boolean;
}

export interface ConsolidatedReport {
  schema_version: 1;
  job_id: string;
  head_sha: string;
  candidates: Candidate[];
  groups: CandidateGroup[];
  /** Every lane the manifest planned, with what happened; failed lanes are never silently dropped. */
  lanes: { id: string; model: string | null; status: "completed" | "failed" | "skipped"; findings: number; reason?: string }[];
}

// ---- queue ----
export type JobState = "queued" | "preparing" | "reviewing" | "completed" | "failed" | "skipped" | "unavailable";
export type JobKind = "pre_pr" | "pull_request";
export type PublicationState = "none" | "pending" | "posted" | "failed" | "stale";

export interface Job {
  /** Opaque collision-safe id; see `jobId` / `prePrJobId` in config.ts. */
  id: string;
  kind: JobKind;
  repo: string;
  /** Pull request number; null for pre-PR jobs. */
  pr: number | null;
  head_sha: string;
  /** Base commit pinned at admission (pre-PR: requested; pull request: the PR's base at enqueue). Null only on legacy rows. */
  base_sha: string | null;
  /** Resolved comparison commit once preparation succeeds. */
  merge_base_sha: string | null;
  /** Last reviewed head when this job is incremental; null/absent on a full review. */
  since_sha?: string | null;
  /** Explicit operator request to bypass triage shortcuts, independent of incremental history. */
  force_full?: boolean;
  base_ref: string;
  /** PR head branch (e.g. develop on a release PR). Null on pre-PR and legacy rows. */
  head_ref?: string | null;
  /** Mention acknowledgement comment, so the estimate can edit that reply. */
  ack_comment_id?: number | null;
  ack_comment_kind?: "issue" | "review" | null;
  ack_body?: string | null;
  title: string | null;
  /** Authenticated identity name for a pre-PR submit; null for pull-request jobs and legacy rows. */
  requested_by: string | null;
  state: JobState;
  reason: string | null; // failure or skip reason, e.g. "draft", "invalid_review"
  publication_state: PublicationState;
  /** Times this job has been claimed for execution; usage is recorded per attempt. */
  attempt: number;
  terminal_handle: string | null;
  created_at: string;
  updated_at: string;
}

/** PR metadata the intake hands to prepare. */
export interface PullRequestInfo {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  draft: boolean;
  /** Closed or merged; a merged PR's head is already in its base, so its diff is empty. */
  closed: boolean;
  base_ref: string;
  /** Head branch GitHub reports for the PR. */
  head_ref: string;
  /** Base branch commit GitHub reports for the PR; pinned on the job at admission. */
  base_sha: string;
  head_sha: string;
  /** GitHub PR opened time. */
  created_at: string;
  /** First commit committer/author date when the poller fetched it; omitted on GitHub list payloads. */
  first_commit_at?: string | null;
  updated_at: string;
  html_url: string;
}

/** CI context written into pr.md and packets. */
export interface CheckSummary {
  name: string;
  status: string;
  conclusion: string | null;
  annotations: { path: string; line: number | null; level: string; message: string }[];
}
