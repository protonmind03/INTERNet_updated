-- Down 109: revert backup restore test columns and constraint.

ALTER TABLE backup_runs
  DROP COLUMN IF EXISTS mismatches,
  DROP COLUMN IF EXISTS duration_ms;

DELETE FROM backup_runs WHERE kind = 'restore_test';

ALTER TABLE backup_runs
  DROP CONSTRAINT IF EXISTS backup_runs_kind_check;

ALTER TABLE backup_runs
  ADD CONSTRAINT backup_runs_kind_check
  CHECK (kind IN ('database', 'uploads', 'restore_drill'));
