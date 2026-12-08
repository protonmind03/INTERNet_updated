-- 109: automated weekly backup restore test results on backup_runs (Plan D Task 9).

ALTER TABLE backup_runs
  DROP CONSTRAINT IF EXISTS backup_runs_kind_check;

ALTER TABLE backup_runs
  ADD CONSTRAINT backup_runs_kind_check
  CHECK (kind IN ('database', 'uploads', 'restore_drill', 'restore_test'));

ALTER TABLE backup_runs
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
  ADD COLUMN IF NOT EXISTS mismatches JSONB;
