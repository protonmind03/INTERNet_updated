-- Plan C Task 7: Announcement audience builder & frozen recipients (fixes F-02 drift)

ALTER TABLE announcements
  ADD COLUMN IF NOT EXISTS spec JSONB,
  ADD COLUMN IF NOT EXISTS registry TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS channels TEXT[] NOT NULL DEFAULT ARRAY['inapp']::text[],
  ADD COLUMN IF NOT EXISTS recipients_frozen BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS announcement_recipients (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('student', 'supervisor', 'coordinator')),
  recipient_id TEXT NOT NULL,
  recipient_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (announcement_id, recipient_kind, recipient_id)
);

CREATE INDEX IF NOT EXISTS idx_announcement_recipients_lookup
  ON announcement_recipients (recipient_kind, recipient_id, announcement_id);

CREATE INDEX IF NOT EXISTS idx_announcements_scheduled
  ON announcements (scheduled_for)
  WHERE scheduled_for IS NOT NULL AND sent_at IS NULL;
