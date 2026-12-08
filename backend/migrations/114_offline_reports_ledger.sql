-- Plan E Task 1: Allow offline_action_ledger to record daily_report and weekly_report idempotency keys

ALTER TABLE offline_action_ledger
  ALTER COLUMN attendance_id DROP NOT NULL;

ALTER TABLE offline_action_ledger
  DROP CONSTRAINT IF EXISTS offline_action_ledger_action_check;

ALTER TABLE offline_action_ledger
  ADD CONSTRAINT offline_action_ledger_action_check
  CHECK (action IN ('break', 'break-end', 'time-out', 'daily_report', 'weekly_report'));
