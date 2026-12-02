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
--   every director, active or not                 a system grant (sign-in is gated
--                                                 by is_active, so reactivating works)
--   every administrator                           a system admin grant (the admin
--                                                 still sees no trainee: scope.ts)
--
-- From here no trigger creates or widens a grant. The code that creates an
-- account or changes what it may see writes its grants in the same
-- transaction, names who granted them and audits it (src/auth/grants.ts):
-- coordinator create, the Director's scope page, Director/admin create.
-- The only trigger revokes: a deleted account's live grants.
--
-- audit_entity_key(text): an audit entry's entity id as the integer key it
-- names, for the audit page's scope (src/services/auditScope.ts), and an
-- index on attendance.image_url, which upload entries name.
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

-- A deleted account loses its live grants (narrows only; never grants).
CREATE OR REPLACE FUNCTION account_grants_revoke() RETURNS trigger AS $$
BEGIN
  -- TG_ARGV[0] is the account kind, TG_ARGV[1] the account table's ID column.
  UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'account deleted'
  WHERE account_kind = TG_ARGV[0] AND account_id = to_jsonb(OLD) ->> TG_ARGV[1] AND revoked_at IS NULL;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_coordinators_grants ON coordinators;
CREATE TRIGGER trg_coordinators_grants AFTER DELETE ON coordinators
  FOR EACH ROW EXECUTE FUNCTION account_grants_revoke('faculty', 'coordinator_id');
DROP TRIGGER IF EXISTS trg_directors_grants ON directors;
CREATE TRIGGER trg_directors_grants AFTER DELETE ON directors
  FOR EACH ROW EXECUTE FUNCTION account_grants_revoke('director', 'director_id');
DROP TRIGGER IF EXISTS trg_system_admins_grants ON system_admins;
CREATE TRIGGER trg_system_admins_grants AFTER DELETE ON system_admins
  FOR EACH ROW EXECUTE FUNCTION account_grants_revoke('admin', 'admin_id');

-- Backfill. Coordinators with scope rows: one grant per row.
INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT DISTINCT 'faculty', cs.coordinator_id, 'coordinator',
       CASE WHEN cs.college_id IS NOT NULL THEN 'college' ELSE 'program' END,
       COALESCE(cs.college_id, cs.program_id), 'migration 095', 'From coordinator_scopes'
FROM coordinator_scopes cs
ON CONFLICT DO NOTHING;
-- Coordinators without: Lingayen, explicitly.
INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'faculty', c.coordinator_id, 'coordinator', 'campus', (SELECT id FROM campuses WHERE code = 'LN'),
       'migration 095', 'Saw every student before 095; every student was on Lingayen'
FROM coordinators c
WHERE NOT EXISTS (SELECT 1 FROM coordinator_scopes cs WHERE cs.coordinator_id = c.coordinator_id)
ON CONFLICT DO NOTHING;
-- Every director, active or not.
INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'director', d.director_id, 'director', 'system', NULL, 'migration 095', 'Every director sees the whole system'
FROM directors d
ON CONFLICT DO NOTHING;
-- Every administrator.
INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
SELECT 'admin', a.admin_id, 'admin', 'system', NULL, 'migration 095', 'Account operations only; no trainee data'
FROM system_admins a
ON CONFLICT DO NOTHING;

-- An audit entity id as the integer key it names, or NULL when it is not one.
-- Lookups compare the table's own key to this, so they use its index.
CREATE OR REPLACE FUNCTION audit_entity_key(entity_id TEXT) RETURNS INTEGER AS $$
  SELECT CASE WHEN entity_id ~ '^[0-9]{1,9}$' THEN entity_id::integer END;
$$ LANGUAGE sql IMMUTABLE;

-- An upload entry names the stored file; its log is found by it.
CREATE INDEX IF NOT EXISTS idx_attendance_image_url ON attendance (image_url) WHERE image_url IS NOT NULL;

-- A college must name its campus now (094 defaulted it to Lingayen). The
-- create path takes it from the acting account's grants (services/campuses.ts).
DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
-- Students keep 094's default for now: the API's create and import paths
-- always name the campus (from the acting coordinator's grants), but test
-- and seed SQL written before campuses still inserts students without one.
-- TODO(Plan B Task 8): drop trg_students_0_campus when every student writer names a campus.
