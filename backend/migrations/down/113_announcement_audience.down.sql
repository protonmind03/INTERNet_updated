-- Rollback 113_announcement_audience.sql

DROP INDEX IF EXISTS idx_announcements_scheduled;
DROP INDEX IF EXISTS idx_announcement_recipients_lookup;
DROP TABLE IF EXISTS announcement_recipients;

ALTER TABLE announcements
  DROP COLUMN IF EXISTS sent_at,
  DROP COLUMN IF EXISTS recipients_frozen,
  DROP COLUMN IF EXISTS channels,
  DROP COLUMN IF EXISTS scheduled_for,
  DROP COLUMN IF EXISTS registry,
  DROP COLUMN IF EXISTS spec;
