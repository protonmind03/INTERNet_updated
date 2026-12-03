-- Branches and departments (Plan B, Task 7, design B section 4; rule PR-042).
--
-- The official forms (FM-20, FM-21, FM-23) ask for the trainee's department,
-- and until now a supervisor's department was free text: "IT", " it " and
-- "I.T." were three departments. This makes a department a row that belongs
-- to a company (and, if the company has several sites, to one branch).
--
--   branches     a company's other sites. A company with none works from its
--                main office, which is not a row: department.branch_id NULL.
--   departments  one per (company, branch, name). Every company has exactly
--                one "Unassigned" department (is_unassigned), the home of a
--                supervisor nobody has placed yet. It is never renamed or
--                deleted. A department's branch must be the company's own
--                (composite foreign key).
--
-- supervisors.department (free text, migration 001) is renamed
-- legacy_department and kept, read only: nothing writes it any more. The
-- supervisor points at a department (department_id), and at a branch
-- (branch_id) if the company has them. A trigger keeps that pointing at the
-- supervisor's own company, whatever else writes the row. Reads of the
-- department name go through supervisor_department_name(supervisors), which
-- answers what the column used to: the name, or NULL for "Unassigned".
--
-- Backfill: one department per distinct (company, trimmed, case-folded, with
-- inner runs of spaces collapsed) legacy name; the spelling kept is the most
-- common one among the company's supervisors (ties: first in byte order, so capitals before lower case).
-- A legacy name that is "Unassigned" in any case is the Unassigned row.
-- A supervisor with a company but no department text points at Unassigned.
-- A supervisor with no company (the name typed matched none) points at
-- nothing; its legacy text is still what the name function answers.

CREATE TABLE IF NOT EXISTS branches (
  id           SERIAL PRIMARY KEY,
  company_id   INTEGER NOT NULL REFERENCES companies (id) ON DELETE CASCADE ON UPDATE CASCADE,
  name         TEXT NOT NULL CHECK (LENGTH(TRIM(name)) BETWEEN 1 AND 150),
  address      TEXT NULL,
  municipality TEXT NULL,
  province     TEXT NULL,
  latitude     NUMERIC(9, 6) NULL CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  longitude    NUMERIC(9, 6) NULL CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, company_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS branches_name_key ON branches (company_id, LOWER(TRIM(name)));

CREATE TABLE IF NOT EXISTS departments (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies (id) ON DELETE CASCADE ON UPDATE CASCADE,
  branch_id     INTEGER NULL,
  name          TEXT NOT NULL CHECK (LENGTH(TRIM(name)) BETWEEN 1 AND 150),
  slots         INTEGER NULL CHECK (slots IS NULL OR slots >= 0),
  is_unassigned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (branch_id, company_id) REFERENCES branches (id, company_id)
);
-- A name is taken once per company and branch; no branch is one bucket, the main office.
CREATE UNIQUE INDEX IF NOT EXISTS departments_name_key
  ON departments (company_id, COALESCE(branch_id, 0), LOWER(TRIM(name)));
CREATE UNIQUE INDEX IF NOT EXISTS departments_one_unassigned
  ON departments (company_id) WHERE is_unassigned;
CREATE INDEX IF NOT EXISTS idx_departments_company ON departments (company_id);

-- The company's "Unassigned" department, made if it is missing.
CREATE OR REPLACE FUNCTION ensure_unassigned_department(target_company INTEGER) RETURNS INTEGER AS $$
DECLARE
  found INTEGER;
BEGIN
  SELECT id INTO found FROM departments WHERE company_id = target_company AND is_unassigned;
  IF found IS NULL THEN
    INSERT INTO departments (company_id, name, is_unassigned) VALUES (target_company, 'Unassigned', TRUE)
    ON CONFLICT (company_id) WHERE is_unassigned DO NOTHING;
    SELECT id INTO found FROM departments WHERE company_id = target_company AND is_unassigned;
  END IF;
  RETURN found;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION company_gets_unassigned_department() RETURNS trigger AS $$
BEGIN
  PERFORM ensure_unassigned_department(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_companies_unassigned_department ON companies;
CREATE TRIGGER trg_companies_unassigned_department AFTER INSERT ON companies
  FOR EACH ROW EXECUTE FUNCTION company_gets_unassigned_department();

-- "Unassigned" keeps its name and its place while its company exists.
CREATE OR REPLACE FUNCTION keep_unassigned_department() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_unassigned AND EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN
      RAISE EXCEPTION 'The Unassigned department cannot be deleted.' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.is_unassigned AND (NEW.name IS DISTINCT FROM OLD.name OR NEW.branch_id IS NOT NULL OR NOT NEW.is_unassigned) THEN
    RAISE EXCEPTION 'The Unassigned department cannot be changed.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_departments_keep_unassigned ON departments;
CREATE TRIGGER trg_departments_keep_unassigned BEFORE UPDATE OR DELETE ON departments
  FOR EACH ROW EXECUTE FUNCTION keep_unassigned_department();

-- The supervisor's department and branch.
ALTER TABLE supervisors RENAME COLUMN department TO legacy_department;
ALTER TABLE supervisors ADD COLUMN IF NOT EXISTS department_id INTEGER NULL REFERENCES departments (id) ON DELETE SET NULL;
ALTER TABLE supervisors ADD COLUMN IF NOT EXISTS branch_id INTEGER NULL REFERENCES branches (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_supervisors_department ON supervisors (department_id);

-- What supervisors.department answered: the name, or NULL when unplaced or "Unassigned".
CREATE OR REPLACE FUNCTION supervisor_department_name(s supervisors) RETURNS TEXT AS $$
  SELECT CASE WHEN d.id IS NULL THEN s.legacy_department WHEN d.is_unassigned THEN NULL ELSE d.name END
  FROM (SELECT 1) AS one LEFT JOIN departments d ON d.id = s.department_id
$$ LANGUAGE sql STABLE;

-- Whatever writes a supervisor, department and branch stay inside its company.
-- (Named so that it runs after trg_supervisors_link_company, which sets company_id.)
CREATE OR REPLACE FUNCTION supervisor_department_in_company() RETURNS trigger AS $$
BEGIN
  IF NEW.company_id IS NULL THEN
    NEW.department_id := NULL;
    NEW.branch_id := NULL;
    RETURN NEW;
  END IF;
  IF NEW.department_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM departments WHERE id = NEW.department_id AND company_id = NEW.company_id) THEN
    NEW.department_id := ensure_unassigned_department(NEW.company_id);
  END IF;
  IF NEW.branch_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM branches WHERE id = NEW.branch_id AND company_id = NEW.company_id) THEN
    NEW.branch_id := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supervisors_z_department ON supervisors;
CREATE TRIGGER trg_supervisors_z_department BEFORE INSERT OR UPDATE OF company, company_id, department_id, branch_id ON supervisors
  FOR EACH ROW EXECUTE FUNCTION supervisor_department_in_company();

-- Backfill. The trigger above is not in the way: it runs only on later writes.
INSERT INTO departments (company_id, name, is_unassigned)
SELECT c.id, 'Unassigned', TRUE FROM companies c
ON CONFLICT (company_id) WHERE is_unassigned DO NOTHING;

WITH cleaned AS (
  SELECT company_id,
         REGEXP_REPLACE(BTRIM(legacy_department), '\s+', ' ', 'g') AS spelling
  FROM supervisors
  WHERE company_id IS NOT NULL AND legacy_department IS NOT NULL AND BTRIM(legacy_department) <> ''
),
counted AS (
  SELECT company_id, LOWER(spelling) AS folded, spelling, COUNT(*) AS uses
  FROM cleaned GROUP BY company_id, LOWER(spelling), spelling
),
chosen AS (
  SELECT DISTINCT ON (company_id, folded) company_id, folded, spelling
  FROM counted
  ORDER BY company_id, folded, uses DESC, spelling COLLATE "C"
)
INSERT INTO departments (company_id, name)
SELECT company_id, spelling FROM chosen WHERE folded <> 'unassigned'
ON CONFLICT DO NOTHING;

UPDATE supervisors s SET department_id = d.id
FROM departments d
WHERE s.company_id IS NOT NULL
  AND d.company_id = s.company_id
  AND d.branch_id IS NULL
  AND LOWER(d.name) = LOWER(REGEXP_REPLACE(BTRIM(COALESCE(s.legacy_department, '')), '\s+', ' ', 'g'));

UPDATE supervisors s SET department_id = d.id
FROM departments d
WHERE s.company_id IS NOT NULL AND s.department_id IS NULL
  AND d.company_id = s.company_id AND d.is_unassigned;
