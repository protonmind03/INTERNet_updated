-- Rollback 114_offline_reports_ledger.sql

DELETE FROM offline_action_ledger WHERE action IN ('daily_report', 'weekly_report') OR attendance_id IS NULL;

ALTER TABLE offline_action_ledger
  DROP CONSTRAINT IF EXISTS offline_action_ledger_action_check;

ALTER TABLE offline_action_ledger
  ADD CONSTRAINT offline_action_ledger_action_check
  CHECK (action IN ('break', 'break-end', 'time-out'));

ALTER TABLE offline_action_ledger
  ALTER COLUMN attendance_id SET NOT NULL;
