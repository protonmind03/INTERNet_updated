-- Deployments: the record of where a trainee is placed, with its history
-- (Plan B, Task 8; design B sections 4 and 11; rule PR-042).
--
-- Until now a trainee's placement was two columns on the student row
-- (company_id, supervisor_id), written by six different routes. From here
-- the record is a deployment:
--
--   deployments             one row per placement: company, branch,
--                           department (always: "Unassigned" until a
--                           coordinator records the real one, PR-042),
--                           supervisor, term, dates, hours, work
--                           arrangement, status. A trainee has at most one
--                           open deployment (end_date NULL): the partial
--                           unique index says so, whatever writes the table.
--                           A transfer closes the open one (end_date, and
--                           why) and opens the next in one transaction, so
--                           the old ones are the history.
--   deployment_supervisors  who supervised a deployment, from when to when,
--                           who changed it and why. A NULL supervisor is a
--                           stretch with none.
--
-- The status is the trainee's: seeking, deployed, on_leave, completed,
-- dropped, terminated. It is authoritative; the facts on the student row
-- (cleared_for_deployment_at, completion_approved_at) are still written by
-- the clearance and completion routes, beside the status they move. A
-- completed, dropped or terminated deployment stays the trainee's open
-- one: it is their last placement, and every screen that shows it keeps
-- doing so. end_date is set only when another placement replaces it, or
-- the trainee is taken off the company.
--
-- Every write goes through backend/src/services/placementService.ts; the
-- scope lint (npm run check:scope) fails any other code that writes
-- students.company, company_id or supervisor_id. students.company_id and
-- supervisor_id stay, for every query that reads them: the trigger below
-- copies the OPEN deployment into them (and the company's name into
-- students.company). It copies one way only; nothing copies back.
--
-- Backfill: one deployment per student with a company (an existing
-- company), in the company's Unassigned department, no branch, the
-- student's supervisor and required hours. Started on the clearance date,
-- else the start of the student's term, else the day of the migration
-- (students have no created_at to go by). Status
-- completed when the completion was approved, deployed when cleared, else
-- seeking. One supervisor-history row each. The student rows are not
-- touched: the backfill copies what they say, and the trigger is created
-- after it.
--
-- Also (Task 2 ruling): students no longer default to Lingayen. Every
-- writer names the campus (the create and import routes from the acting
-- coordinator's grants, services/campuses.ts); 094's BEFORE INSERT trigger
-- on students is dropped. A student written without one now fails the
-- NOT NULL on campus_id.

ALTER TABLE departments ADD CONSTRAINT departments_id_company_key UNIQUE (id, company_id);

CREATE TABLE IF NOT EXISTS deployments (
  id                SERIAL PRIMARY KEY,
  student_id        VARCHAR(50) NOT NULL REFERENCES students (student_id) ON DELETE CASCADE ON UPDATE CASCADE,
  -- A company with deployments cannot be deleted: they are its history.
  company_id        INTEGER NOT NULL REFERENCES companies (id) ON DELETE RESTRICT ON UPDATE CASCADE,
  branch_id         INTEGER NULL,
  department_id     INTEGER NOT NULL,
  supervisor_id     VARCHAR(50) NULL REFERENCES supervisors (supervisor_id) ON DELETE SET NULL ON UPDATE CASCADE,
  term_id           INTEGER NULL REFERENCES terms (id) ON DELETE SET NULL ON UPDATE CASCADE,
  start_date        DATE NOT NULL DEFAULT CURRENT_DATE,
  end_date          DATE NULL,
  required_hours    INTEGER NOT NULL CHECK (required_hours >= 0),
  work_arrangement  TEXT NOT NULL DEFAULT 'onsite' CHECK (work_arrangement IN ('onsite', 'hybrid', 'remote')),
  role_task         TEXT NULL CHECK (role_task IS NULL OR LENGTH(role_task) <= 500),
  status            TEXT NOT NULL DEFAULT 'seeking'
                    CHECK (status IN ('seeking', 'deployed', 'on_leave', 'completed', 'dropped', 'terminated')),
  status_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_reason      TEXT NULL CHECK (ended_reason IS NULL OR LENGTH(ended_reason) <= 500),
  created_by        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The department and the branch are the company's own.
  FOREIGN KEY (department_id, company_id) REFERENCES departments (id, company_id) ON UPDATE CASCADE,
  FOREIGN KEY (branch_id, company_id) REFERENCES branches (id, company_id) ON UPDATE CASCADE
);

-- One open deployment per trainee.
CREATE UNIQUE INDEX IF NOT EXISTS deployments_one_open ON deployments (student_id) WHERE end_date IS NULL;
CREATE INDEX IF NOT EXISTS idx_deployments_student ON deployments (student_id, id);
CREATE INDEX IF NOT EXISTS idx_deployments_company ON deployments (company_id) WHERE end_date IS NULL;
CREATE INDEX IF NOT EXISTS idx_deployments_company_all ON deployments (company_id);
CREATE INDEX IF NOT EXISTS idx_deployments_department ON deployments (department_id);
CREATE INDEX IF NOT EXISTS idx_deployments_branch ON deployments (branch_id) WHERE branch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deployments_supervisor ON deployments (supervisor_id);
CREATE INDEX IF NOT EXISTS idx_deployments_term ON deployments (term_id);
CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments (status) WHERE end_date IS NULL;

CREATE TABLE IF NOT EXISTS deployment_supervisors (
  id            SERIAL PRIMARY KEY,
  deployment_id INTEGER NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  supervisor_id VARCHAR(50) NULL REFERENCES supervisors (supervisor_id) ON DELETE SET NULL ON UPDATE CASCADE,
  from_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  to_date       DATE NULL,
  changed_by    TEXT NOT NULL,
  reason        TEXT NULL CHECK (reason IS NULL OR LENGTH(reason) <= 500),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One current supervisor row per deployment.
CREATE UNIQUE INDEX IF NOT EXISTS deployment_supervisors_one_open ON deployment_supervisors (deployment_id) WHERE to_date IS NULL;
CREATE INDEX IF NOT EXISTS idx_deployment_supervisors_deployment ON deployment_supervisors (deployment_id, id);
CREATE INDEX IF NOT EXISTS idx_deployment_supervisors_supervisor ON deployment_supervisors (supervisor_id);

-- Backfill (before the trigger, so the student rows are left exactly as they are).
INSERT INTO deployments
  (student_id, company_id, branch_id, department_id, supervisor_id, term_id, start_date,
   required_hours, status, status_changed_at, created_by, created_at)
SELECT s.student_id,
       s.company_id,
       NULL,
       ensure_unassigned_department(s.company_id),
       -- students.supervisor_id's foreign key is NOT VALID (migration 006): an orphan is not copied.
       CASE WHEN EXISTS (SELECT 1 FROM supervisors p WHERE p.supervisor_id = s.supervisor_id) THEN s.supervisor_id END,
       CASE WHEN EXISTS (SELECT 1 FROM terms t WHERE t.id = s.term_id) THEN s.term_id END,
       COALESCE(s.cleared_for_deployment_at::date, t.start_date, CURRENT_DATE),
       GREATEST(COALESCE(s.required_hours, 0), 0),
       CASE
         WHEN s.completion_approved_at IS NOT NULL THEN 'completed'
         WHEN s.cleared_for_deployment_at IS NOT NULL THEN 'deployed'
         ELSE 'seeking'
       END,
       COALESCE(s.completion_approved_at, s.cleared_for_deployment_at, NOW()),
       'migration-098',
       NOW()
FROM students s
LEFT JOIN terms t ON t.id = s.term_id
WHERE s.company_id IS NOT NULL
  -- students.company_id's foreign key is NOT VALID too (migration 020).
  AND EXISTS (SELECT 1 FROM companies c WHERE c.id = s.company_id)
  AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.student_id = s.student_id);

INSERT INTO deployment_supervisors (deployment_id, supervisor_id, from_date, changed_by, reason)
SELECT d.id, d.supervisor_id, d.start_date, 'migration-098', 'Recorded from the trainee record by migration 098.'
FROM deployments d
WHERE NOT EXISTS (SELECT 1 FROM deployment_supervisors h WHERE h.deployment_id = d.id);

-- The open deployment, copied into the student row for every query that reads it there.
CREATE OR REPLACE FUNCTION mirror_open_deployment() RETURNS trigger AS $$
BEGIN
  IF NEW.end_date IS NULL THEN
    UPDATE students s
       SET company = c.name, company_id = NEW.company_id, supervisor_id = NEW.supervisor_id
      FROM companies c
     WHERE c.id = NEW.company_id
       AND s.student_id = NEW.student_id
       AND (s.company IS DISTINCT FROM c.name
            OR s.company_id IS DISTINCT FROM NEW.company_id
            OR s.supervisor_id IS DISTINCT FROM NEW.supervisor_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_deployments_mirror ON deployments;
CREATE TRIGGER trg_deployments_mirror AFTER INSERT OR UPDATE OF company_id, supervisor_id, end_date ON deployments
  FOR EACH ROW EXECUTE FUNCTION mirror_open_deployment();

-- Students name their campus (Task 2 ruling; TODO of 094 and 095).
DROP TRIGGER IF EXISTS trg_students_0_campus ON students;
