-- Down 112: revert filter_views segment/preset columns.

DROP INDEX IF EXISTS idx_filter_views_registry_shared;

ALTER TABLE filter_views
  DROP COLUMN IF EXISTS scope_college_id,
  DROP COLUMN IF EXISTS scope_campus_id,
  DROP COLUMN IF EXISTS owner_role,
  DROP COLUMN IF EXISTS snapshot_ids,
  DROP COLUMN IF EXISTS kind,
  DROP COLUMN IF EXISTS shared_with,
  DROP COLUMN IF EXISTS spec,
  DROP COLUMN IF EXISTS registry;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_filter_views_coordinator') THEN
    ALTER TABLE filter_views
      ADD CONSTRAINT fk_filter_views_coordinator
      FOREIGN KEY (coordinator_id) REFERENCES coordinators(coordinator_id) ON DELETE CASCADE NOT VALID;
  END IF;
END $$;
