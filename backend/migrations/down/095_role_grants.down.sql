-- Undoes 095_role_grants.sql: the grants, the trigger that revokes a deleted
-- account's, the audit helper, and the colleges' default-to-Lingayen trigger
-- of 094 put back.

DROP INDEX IF EXISTS idx_attendance_image_url;
DROP FUNCTION IF EXISTS audit_entity_key(TEXT);
DROP TRIGGER IF EXISTS trg_system_admins_grants ON system_admins;
DROP TRIGGER IF EXISTS trg_directors_grants ON directors;
DROP TRIGGER IF EXISTS trg_coordinators_grants ON coordinators;
DROP FUNCTION IF EXISTS account_grants_revoke();
DROP TABLE IF EXISTS role_grants;
DROP FUNCTION IF EXISTS role_grants_check_scope();

DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
CREATE TRIGGER trg_colleges_0_campus BEFORE INSERT ON colleges
  FOR EACH ROW EXECUTE FUNCTION default_campus_lingayen();
