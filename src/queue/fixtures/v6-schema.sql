-- Exact schema of state.db at user_version 6 (open-review-bot before pre-PR reviews), generated from that release's QueueStore.
CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          repo TEXT NOT NULL,
          pr INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          base_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          reason TEXT,
          terminal_handle TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, since_sha TEXT, stage TEXT, stage_detail TEXT, stage_started_at TEXT, started_at TEXT, title TEXT, force_full INTEGER NOT NULL DEFAULT 0,
          UNIQUE(repo, pr, head_sha)
        );
CREATE INDEX jobs_state ON jobs(state);
CREATE INDEX jobs_repo_pr ON jobs(repo, pr);
CREATE TABLE lane_runs (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          lane_id TEXT NOT NULL,
          lane TEXT NOT NULL,
          model TEXT,
          status TEXT,
          latency_ms INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_tokens INTEGER,
          cost_usd REAL,
          raw_findings TEXT,
          PRIMARY KEY (job_id, lane_id)
        );
CREATE TABLE findings (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          fingerprint TEXT NOT NULL,
          lane_ids TEXT NOT NULL,
          model TEXT,
          survived_verification INTEGER,
          priority TEXT,
          posted INTEGER NOT NULL DEFAULT 0,
          inline INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (job_id, fingerprint)
        );
CREATE TABLE feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          fingerprint TEXT NOT NULL,
          kind TEXT NOT NULL,
          value TEXT,
          at TEXT NOT NULL
        );
CREATE INDEX feedback_fp ON feedback(fingerprint);
CREATE TABLE coordinator_usage (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_tokens INTEGER NOT NULL,
          cost_usd REAL
        );
CREATE TABLE pr_heads (
          repo TEXT NOT NULL,
          pr INTEGER NOT NULL,
          last_reviewed_sha TEXT,
          pending_sha TEXT,
          PRIMARY KEY (repo, pr)
        );
CREATE TABLE processed_comments (
          repo TEXT NOT NULL,
          comment_key TEXT NOT NULL,
          processed_at TEXT NOT NULL,
          PRIMARY KEY (repo, comment_key)
        );
CREATE TABLE poll_cursors (
          repo TEXT PRIMARY KEY,
          comments_since TEXT NOT NULL
        );
CREATE TABLE posted_reviews (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          review_id INTEGER NOT NULL,
          commit_sha TEXT NOT NULL,
          inline_comment_ids TEXT NOT NULL,
          extra_comment_ids TEXT NOT NULL,
          posted_at TEXT NOT NULL
        );
CREATE INDEX posted_reviews_sha ON posted_reviews(commit_sha);
PRAGMA user_version = 6;
