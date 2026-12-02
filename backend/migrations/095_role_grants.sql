-- Role grants: which trainees a staff account may see (Plan B, Task 2).
--
-- Until now a coordinator with no coordinator_scopes row saw every student
-- (audit F-06), and nothing said what a Director or the administrator may
-- see. From here one table answers it for every staff account, and the
-- server reads trainee data only through it (src/auth/scope.ts):
--
--   role_grants   one row per (account, role, scope). account_kind names the
--                 account table: 'faculty' = coordinators (instructors later),
--                 'director' = directors, 'admin' = system_admins. scope_kind
--                 says what scope_id points at: a campus, a college, a
--                 program or a section (a block); 'system' has no scope_id.
--                 A grant is live while revoked_at is NULL. No live grant
--                 means no trainee at all: the server fails closed.
--
-- Backfill keeps what each person sees today, now written down as rows:
--   a coordinator with coordinator_scopes rows   one grant per college/program row
--   a coordinator with none                       a campus grant on Lingayen (LN),
--                                                 where every trainee is today
--   every active director                         a system grant
--   every administrator                           a system admin grant (the admin
--                                                 still sees no trainee: scope.ts)
--
-- Kept in step until coordinator_scopes is dropped (Plan B, later task):
--   coordinator_scopes changes  the coordinator's college/program/campus grants
--                               follow (the Director's scope page writes there)
--   a new coordinator           a campus grant on the campus of its staff ID
--                               (YY-CODE-NNN), Lingayen for any other ID
--   a new director / admin      a system grant
--   a deleted account           its grants are revoked
--
-- Colleges no longer default to Lingayen: a college must name its campus.
-- Students still do, for now (see the end of this file).

CREATE TABLE IF NOT EXISTS role_grants (
  id           BIGSERIAL PRIMARY KEY,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('faculty', 'director', 'admin')),
  account_id   TEXT NOT NULL CHECK (LENGTH(TRIM(account_id)) > 0),
  role         TEXT NOT NULL CHECK (role IN ('instructor', 'coordinator', 'director', 'admin')),
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('system', 'campus', 'college', 'program', 'section')),
  scope_id     INTEGER NULL,
  granted_by   TEXT NULL,
  granted_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at   TIMESTAMPTZ NULL,
  revoked_by   TEXT NULL,
  reason       TEXT NULL,
  CONSTRAINT role_grants_scope_id CHECK ((scope_kind = 'system') = (scope_id IS NULL)),
  CONSTRAINT role_grants_role_fits_account CHECK (
    (account_kind = 'faculty' AND role IN ('instructor', 'coordinator'))
    OR (account_kind = 'director' AND role = 'director')
    OR (account_kind = 'admin' AND role = 'admin')
  )
);

-- One live grant of a kind per account; revoked rows are history.
CREATE UNIQUE INDEX IF NOT EXISTS role_grants_live_key
  ON role_grants (account_kind, account_id, role, scope_kind, COALESCE(scope_id, 0))
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_role_grants_account
  ON role_grants (account_kind, account_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_role_grants_scope ON role_grants (scope_kind, scope_id);

-- scope_id must name a row of the table scope_kind says.
CREATE OR REPLACE FUNCTION role_grants_check_scope() RETURNS trigger AS $$
BEGIN
  IF NEW.scope_kind = 'campus' AND NOT EXISTS (SELECT 1 FROM campuses WHERE id = NEW.scope_id)
     OR NEW.scope_kind = 'college' AND NOT EXISTS (SELECT 1 FROM colleges WHERE id = NEW.scope_id)
     OR NEW.scope_kind = 'program' AND NOT EXISTS (SELECT 1 FROM programs WHERE id = NEW.scope_id)
     OR NEW.scope_kind = 'section' AND NOT EXISTS (SELECT 1 FROM blocks WHERE id = NEW.scope_id) THEN
    RAISE EXCEPTION 'role_grants: no % with id %', NEW.scope_kind, NEW.scope_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_role_grants_scope ON role_grants;
CREATE TRIGGER trg_role_grants_scope BEFORE INSERT OR UPDATE OF scope_kind, scope_id ON role_grants
  FOR EACH ROW EXECUTE FUNCTION role_grants_check_scope();

-- The campus of a staff ID of the form YY-CODE-NNN (services/staffIds.ts), Lingayen otherwise.
CREATE OR REPLACE FUNCTION staff_home_campus(staff_id TEXT) RETURNS INTEGER AS $$
  SELECT COALESCE(
    (SELECT id FROM campuses
     WHERE code = UPPER(SUBSTRING(TRIM(staff_id) FROM '^[0-9]{2}-([A-Za-z]+)-[0-9]{3}$'))),
    (SELECT id FROM campuses WHERE code = 'LN')
  );
$$ LANGUAGE sql STABLE;

-- A coordinator's college/program/campus grants made to match coordinator_scopes:
-- rows there → those colleges and programs; none → their campus grant (kept
-- when they have one, else the campus of their staff ID).
CREATE OR REPLACE FUNCTION sync_coordinator_grants(cid TEXT) RETURNS void AS $$
BEGIN
  IF cid IS NULL OR NOT EXISTS (SELECT 1 FROM coordinators WHERE coordinator_id = cid) THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM coordinator_scopes WHERE coordinator_id = cid) THEN
    UPDATE role_grants g SET revoked_at = NOW(), revoked_by = 'coordinator_scopes'
    WHERE g.account_kind = 'faculty' AND g.account_id = cid AND g.role = 'coordinator'
      AND g.revoked_at IS NULL AND g.scope_kind IN ('campus', 'college', 'program')
      AND NOT EXISTS (
        SELECT 1 FROM coordinator_scopes cs
        WHERE cs.coordinator_id = cid
          AND ((g.scope_kind = 'college' AND cs.college_id = g.scope_id)
            OR (g.scope_kind = 'program' AND cs.program_id = g.scope_id))
      );
    INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
    SELECT 'faculty', cid, 'coordinator',
           CASE WHEN cs.college_id IS NOT NULL THEN 'college' ELSE 'program' END,
           COALESCE(cs.college_id, cs.program_id), 'coordinator_scopes', 'Set on the Director''s scope page'
    FROM coordinator_scopes cs
    WHERE cs.coordinator_id = cid
      AND NOT EXISTS (
        SELECT 1 FROM role_grants g
        WHERE g.account_kind = 'faculty' AND g.account_id = cid AND g.role = 'coordinator'
          AND g.revoked_at IS NULL
          AND g.scope_kind = CASE WHEN cs.college_id IS NOT NULL THEN 'college' ELSE 'program' END
          AND g.scope_id = COALESCE(cs.college_id, cs.program_id)
      );
  ELSE
    UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'coordinator_scopes'
    WHERE account_kind = 'faculty' AND account_id = cid AND role = 'coordinator'
      AND revoked_at IS NULL AND scope_kind IN ('college', 'program');
    INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
    SELECT 'faculty', cid, 'coordinator', 'campus', staff_home_campus(cid), 'system', 'A coordinator of their campus'
    WHERE NOT EXISTS (
      SELECT 1 FROM role_grants
      WHERE account_kind = 'faculty' AND account_id = cid AND role = 'coordinator'
        AND revoked_at IS NULL AND scope_kind = 'campus'
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION coordinator_scopes_sync_grants() RETURNS trigger AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM sync_coordinator_grants(OLD.coordinator_id);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM sync_coordinator_grants(NEW.coordinator_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_coordinator_scopes_grants ON coordinator_scopes;
CREATE TRIGGER trg_coordinator_scopes_grants AFTER INSERT OR UPDATE OR DELETE ON coordinator_scopes
  FOR EACH ROW EXECUTE FUNCTION coordinator_scopes_sync_grants();

-- New accounts get their grant; deleted ones lose theirs.
CREATE OR REPLACE FUNCTION account_grants_follow() RETURNS trigger AS $$
DECLARE
  kind TEXT := TG_ARGV[0];
  account TEXT;
BEGIN
  -- TG_ARGV[1] names the account table's ID column.
  IF TG_OP = 'DELETE' THEN
    account := to_jsonb(OLD) ->> TG_ARGV[1];
    UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'account deleted'
    WHERE account_kind = kind AND account_id = account AND revoked_at IS NULL;
    RETURN NULL;
  END IF;
  account := to_jsonb(NEW) ->> TG_ARGV[1];
  IF kind = 'faculty' THEN
    PERFORM sync_coordinator_grants(account);
  ELSE
    INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
    SELECT kind, account, kind, 'system', NULL, 'system', 'Every ' || kind || ' sees the whole system'
    WHERE NOT EXISTS (
      SELECT 1 FROM role_grants
      WHERE account_kind = kind AND account_id = account AND role = kind
        AND scope_kind = 'system' AND revoked_at IS NULL
    );
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_coordinators_grants ON coordinators;
CREATE TRIGGER trg_coordinators_grants AFTER INSERT OR DELETE ON coordinators
  FOR EACH ROW EXECUTE FUNCTION account_grants_follow('faculty', 'coordinator_id');
DROP TRIGGER IF EXISTS trg_directors_grants ON directors;
CREATE TRIGGER trg_directors_grants AFTER INSERT OR DELETE ON directors
  FOR EACH ROW EXECUTE FUNCTION account_grants_follow('director', 'director_id');
DROP TRIGGER IF EXISTS trg_system_admins_grants ON system_admins;
CREATE TRIGGER trg_system_admins_grants AFTER INSERT OR DELETE ON system_admins
  FOR EACH ROW EXECUTE FUNCTION account_grants_follow('admin', 'admin_id');

-- Backfill. Coordinators without scope rows: Lingayen, explicitly.
INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'faculty', c.coordinator_id, 'coordinator', 'campus', (SELECT id FROM campuses WHERE code = 'LN'),
       'migration 095', 'Saw every student before 095; every student was on Lingayen'
FROM coordinators c
WHERE NOT EXISTS (SELECT 1 FROM coordinator_scopes cs WHERE cs.coordinator_id = c.coordinator_id)
  AND NOT EXISTS (
    SELECT 1 FROM role_grants g
    WHERE g.account_kind = 'faculty' AND g.account_id = c.coordinator_id AND g.revoked_at IS NULL
  );
-- Coordinators with scope rows: one grant per row.
SELECT sync_coordinator_grants(coordinator_id) FROM coordinators;

INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'director', d.director_id, 'director', 'system', NULL, 'migration 095', 'Every director sees the whole system'
FROM directors d
WHERE d.is_active = TRUE
  AND NOT EXISTS (
    SELECT 1 FROM role_grants g
    WHERE g.account_kind = 'director' AND g.account_id = d.director_id AND g.revoked_at IS NULL
  );

INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'admin', a.admin_id, 'admin', 'system', NULL, 'migration 095', 'Account operations only; no trainee data'
FROM system_admins a
WHERE NOT EXISTS (
  SELECT 1 FROM role_grants g
  WHERE g.account_kind = 'admin' AND g.account_id = a.admin_id AND g.revoked_at IS NULL
);

-- A college must name its campus now (094 defaulted it to Lingayen). The
-- create path takes it from the acting account's grants (services/campuses.ts).
DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
-- Students keep 094's default for now: the API's create and import paths
-- always name the campus (from the acting coordinator's grants), but test
-- and seed SQL written before campuses still inserts students without one.
-- TODO(Plan B): drop trg_students_0_campus once those inserts name a campus.
