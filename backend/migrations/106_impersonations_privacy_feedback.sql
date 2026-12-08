-- 106: read-only "view as" impersonations (Plan D Task 6; D-21), plus data_requests and feedback_items (Task 10).

CREATE TABLE IF NOT EXISTS impersonations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_role  TEXT NOT NULL CHECK (actor_role IN ('coordinator', 'director')),
  actor_id    TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('student', 'supervisor')),
  target_id   TEXT NOT NULL,
  target_name TEXT NOT NULL,
  reason      TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ NOT NULL,
  ended_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_impersonations_active
  ON impersonations (id)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS data_requests (
  id           BIGSERIAL PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('student', 'supervisor', 'coordinator', 'director')),
  subject_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('export', 'delete')),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'refused')),
  reason       TEXT NOT NULL DEFAULT '',
  handled_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS feedback_items (
  id          BIGSERIAL PRIMARY KEY,
  role        TEXT NOT NULL,
  route       TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT 'general',
  message     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'closed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
