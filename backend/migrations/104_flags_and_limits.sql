-- 104: feature flags (read-only mode + per-module kill switches) and shared rate_counters (Plan D Tasks 2 & 3).

CREATE TABLE IF NOT EXISTS feature_flags (
  key        TEXT PRIMARY KEY,
  enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  reason     TEXT NOT NULL DEFAULT '',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO feature_flags (key, enabled, reason) VALUES
  ('read_only',          FALSE, ''),
  ('kill.timein',        FALSE, ''),
  ('kill.journals',      FALSE, ''),
  ('kill.uploads',       FALSE, ''),
  ('kill.announcements', FALSE, ''),
  ('kill.templates',     FALSE, ''),
  ('kill.imports',       FALSE, '')
ON CONFLICT (key) DO NOTHING;

-- Shared rate-limit counters across API replicas (Task 3). UNLOGGED for write speed;
-- losing transient window counts on an unclean crash is harmless.
CREATE UNLOGGED TABLE IF NOT EXISTS rate_counters (
  bucket       TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (bucket, window_start)
);

CREATE INDEX IF NOT EXISTS idx_rate_counters_window_start ON rate_counters (window_start);
