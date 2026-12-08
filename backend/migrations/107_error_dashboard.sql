-- 107: Error dashboard metadata on problem_reports + user_problem_reports ("Report a problem") (Plan D Task 7).

ALTER TABLE problem_reports
  DROP CONSTRAINT IF EXISTS problem_reports_source_check;

ALTER TABLE problem_reports
  ADD CONSTRAINT problem_reports_source_check
  CHECK (source IN ('server', 'browser', 'service_worker'));

ALTER TABLE problem_reports
  ADD COLUMN IF NOT EXISTS release TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sample_req_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS account_hashes TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS window_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS window_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_alerted_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS user_problem_reports (
  id          BIGSERIAL PRIMARY KEY,
  role        TEXT NOT NULL DEFAULT 'unknown',
  route       TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  request_ids TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_problem_reports_created_at
  ON user_problem_reports (created_at DESC);
