-- Undoes 097_branches_departments.sql: the branches and departments, and the
-- supervisor's pointers to them. Where a supervisor was placed in a department
-- since, the name goes back into the free-text column first, so that nothing
-- entered after 097 is lost ("Unassigned" goes back as blank).

UPDATE supervisors SET legacy_department = supervisor_department_name(supervisors) WHERE department_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_supervisors_z_department ON supervisors;
DROP FUNCTION IF EXISTS supervisor_department_in_company();
DROP FUNCTION IF EXISTS supervisor_department_name(supervisors);
DROP INDEX IF EXISTS idx_supervisors_department;
ALTER TABLE supervisors DROP COLUMN IF EXISTS branch_id;
ALTER TABLE supervisors DROP COLUMN IF EXISTS department_id;
ALTER TABLE supervisors RENAME COLUMN legacy_department TO department;

DROP TRIGGER IF EXISTS trg_companies_unassigned_department ON companies;
DROP FUNCTION IF EXISTS company_gets_unassigned_department();
DROP TRIGGER IF EXISTS trg_departments_keep_unassigned ON departments;
DROP TABLE IF EXISTS departments;
DROP FUNCTION IF EXISTS keep_unassigned_department();
DROP FUNCTION IF EXISTS ensure_unassigned_department(INTEGER);
DROP TABLE IF EXISTS branches;
