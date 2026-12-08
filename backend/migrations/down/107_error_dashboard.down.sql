-- Down 107: revert error dashboard additions.

DROP TABLE IF EXISTS user_problem_reports;

ALTER TABLE problem_reports
  DROP COLUMN IF EXISTS last_alerted_at,
  DROP COLUMN IF EXISTS window_started_at,
  DROP COLUMN IF EXISTS window_count,
  DROP COLUMN IF EXISTS account_hashes,
  DROP COLUMN IF EXISTS sample_req_id,
  DROP COLUMN IF EXISTS release;

DELETE FROM problem_reports WHERE source = 'service_worker';

ALTER TABLE problem_reports
  DROP CONSTRAINT IF EXISTS problem_reports_source_check;

ALTER TABLE problem_reports
  ADD CONSTRAINT problem_reports_source_check
  CHECK (source IN ('server', 'browser'));
