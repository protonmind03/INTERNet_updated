-- Undoes 095_role_grants.sql: the grants, the triggers that keep them, and
-- the colleges' default-to-Lingayen trigger of 094 put back.

DROP TRIGGER IF EXISTS trg_system_admins_grants ON system_admins;
DROP TRIGGER IF EXISTS trg_directors_grants ON directors;
DROP TRIGGER IF EXISTS trg_coordinators_grants ON coordinators;
DROP TRIGGER IF EXISTS trg_coordinator_scopes_grants ON coordinator_scopes;
DROP FUNCTION IF EXISTS account_grants_follow();
DROP FUNCTION IF EXISTS coordinator_scopes_sync_grants();
DROP FUNCTION IF EXISTS sync_coordinator_grants(TEXT);
DROP FUNCTION IF EXISTS staff_home_campus(TEXT);
DROP TABLE IF EXISTS role_grants;
DROP FUNCTION IF EXISTS role_grants_check_scope();

DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
CREATE TRIGGER trg_colleges_0_campus BEFORE INSERT ON colleges
  FOR EACH ROW EXECUTE FUNCTION default_campus_lingayen();
