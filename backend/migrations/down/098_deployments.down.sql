-- Undoes 098_deployments.sql: the deployments and their supervisor history,
-- the trigger that copies the open deployment into the student row, and the
-- departments' (id, company_id) key; 094's default-to-Lingayen trigger on
-- students is put back. The student rows are left as they are: their
-- company, company_id and supervisor_id were kept up to date the whole time,
-- so they already say where each trainee is.

DROP TRIGGER IF EXISTS trg_deployments_mirror ON deployments;
DROP FUNCTION IF EXISTS mirror_open_deployment();
DROP TABLE IF EXISTS deployment_supervisors;
DROP TABLE IF EXISTS deployments;
ALTER TABLE departments DROP CONSTRAINT IF EXISTS departments_id_company_key;

DROP TRIGGER IF EXISTS trg_students_0_campus ON students;
CREATE TRIGGER trg_students_0_campus BEFORE INSERT ON students
  FOR EACH ROW EXECUTE FUNCTION default_campus_lingayen();
