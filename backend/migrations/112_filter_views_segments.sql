-- 112: Saved presets and segments on the unified filter engine (Plan C Task 5).

ALTER TABLE filter_views
  ADD COLUMN IF NOT EXISTS registry TEXT NOT NULL DEFAULT 'trainees',
  ADD COLUMN IF NOT EXISTS spec JSONB NOT NULL DEFAULT '{"all":[],"any":[],"not":[]}'::jsonb,
  ADD COLUMN IF NOT EXISTS shared_with TEXT NOT NULL DEFAULT 'private'
    CHECK (shared_with IN ('private', 'campus', 'college')),
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'dynamic'
    CHECK (kind IN ('dynamic', 'snapshot')),
  ADD COLUMN IF NOT EXISTS snapshot_ids TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS owner_role TEXT NOT NULL DEFAULT 'coordinator',
  ADD COLUMN IF NOT EXISTS scope_campus_id INTEGER,
  ADD COLUMN IF NOT EXISTS scope_college_id INTEGER;

-- Allow directors/supervisors/etc. to save views without failing the coordinator FK on legacy table.
ALTER TABLE filter_views
  DROP CONSTRAINT IF EXISTS fk_filter_views_coordinator;

CREATE INDEX IF NOT EXISTS idx_filter_views_registry_shared
  ON filter_views (registry, shared_with);
