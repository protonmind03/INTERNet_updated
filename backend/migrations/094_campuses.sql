-- Campus as a first-class dimension (Plan B, Task 1).
--
-- Until now the campus lived only in institution_profile.campus_name and
-- inside staff IDs. This makes it a table the data can point at:
--
--   campuses          the nine PSU campuses (codes as in services/staffIds.ts);
--                     only Lingayen (LN) is active and onboarded
--   company_campuses  which campuses a company hosts interns for
--   colleges / students / programs get campus_id (NOT NULL)
--
-- A program's short code, a program's name and a college's name are each
-- one of a kind on a CAMPUS, no longer across the whole database, and the
-- trigger that links a student's program text matches inside the student's
-- campus. programs.campus_id is a copy of its college's, kept by trigger.
--
-- Everything that exists today belongs to Lingayen. Rows inserted without a
-- campus are given Lingayen's by a trigger until the roles of Plan B Task 2
-- say whose campus an acting account has; the create and import paths
-- already pass the coordinator's campus.

CREATE TABLE IF NOT EXISTS campuses (
  id           SERIAL PRIMARY KEY,
  code         TEXT NOT NULL UNIQUE CHECK (LENGTH(TRIM(code)) BETWEEN 2 AND 4),
  name         TEXT NOT NULL CHECK (LENGTH(TRIM(name)) BETWEEN 2 AND 120),
  is_active    BOOLEAN NOT NULL DEFAULT FALSE,
  onboarded_at TIMESTAMPTZ
);

INSERT INTO campuses (code, name) VALUES
  ('AC',  'Alaminos City Campus'),
  ('AS',  'Asingan Campus'),
  ('BGU', 'Bayambang Campus'),
  ('BIN', 'Binmaley Campus'),
  ('IN',  'Infanta Campus'),
  ('LN',  'Lingayen Campus'),
  ('SC',  'San Carlos City Campus'),
  ('SM',  'Sta. Maria Campus'),
  ('UR',  'Urdaneta City Campus')
ON CONFLICT (code) DO NOTHING;

UPDATE campuses SET is_active = TRUE, onboarded_at = COALESCE(onboarded_at, NOW()) WHERE code = 'LN';

CREATE TABLE IF NOT EXISTS company_campuses (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  campus_id  INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
  PRIMARY KEY (company_id, campus_id)
);
CREATE INDEX IF NOT EXISTS idx_company_campuses_campus ON company_campuses (campus_id);

-- Colleges, students and programs.
ALTER TABLE colleges ADD COLUMN IF NOT EXISTS campus_id INTEGER REFERENCES campuses(id) ON DELETE RESTRICT;
ALTER TABLE students ADD COLUMN IF NOT EXISTS campus_id INTEGER REFERENCES campuses(id) ON DELETE RESTRICT;
ALTER TABLE programs ADD COLUMN IF NOT EXISTS campus_id INTEGER REFERENCES campuses(id) ON DELETE RESTRICT;

UPDATE colleges SET campus_id = (SELECT id FROM campuses WHERE code = 'LN') WHERE campus_id IS NULL;
UPDATE students SET campus_id = (SELECT id FROM campuses WHERE code = 'LN') WHERE campus_id IS NULL;
UPDATE programs p SET campus_id = c.campus_id FROM colleges c WHERE c.id = p.college_id AND p.campus_id IS NULL;
INSERT INTO company_campuses (company_id, campus_id)
  SELECT id, (SELECT id FROM campuses WHERE code = 'LN') FROM companies
ON CONFLICT DO NOTHING;

ALTER TABLE colleges ALTER COLUMN campus_id SET NOT NULL;
ALTER TABLE students ALTER COLUMN campus_id SET NOT NULL;
ALTER TABLE programs ALTER COLUMN campus_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_colleges_campus_id ON colleges (campus_id);
CREATE INDEX IF NOT EXISTS idx_students_campus_id ON students (campus_id);
CREATE INDEX IF NOT EXISTS idx_programs_campus_id ON programs (campus_id);

-- TODO(Plan B Task 2): drop the default-to-Lingayen triggers below (colleges, students, companies) once role grants say whose campus a row is on.
-- Interim: a row that names no campus is Lingayen's (see the header).
CREATE OR REPLACE FUNCTION default_campus_lingayen() RETURNS trigger AS $$
BEGIN
  IF NEW.campus_id IS NULL THEN
    NEW.campus_id := (SELECT id FROM campuses WHERE code = 'LN');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
CREATE TRIGGER trg_colleges_0_campus BEFORE INSERT ON colleges
  FOR EACH ROW EXECUTE FUNCTION default_campus_lingayen();
-- Named to sort before trg_students_link_program, which reads campus_id.
DROP TRIGGER IF EXISTS trg_students_0_campus ON students;
CREATE TRIGGER trg_students_0_campus BEFORE INSERT ON students
  FOR EACH ROW EXECUTE FUNCTION default_campus_lingayen();

-- A new company hosts interns of Lingayen until its campuses are set.
CREATE OR REPLACE FUNCTION link_company_to_lingayen() RETURNS trigger AS $$
BEGIN
  INSERT INTO company_campuses (company_id, campus_id)
  SELECT NEW.id, id FROM campuses WHERE code = 'LN'
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_companies_campus ON companies;
CREATE TRIGGER trg_companies_campus AFTER INSERT ON companies
  FOR EACH ROW EXECUTE FUNCTION link_company_to_lingayen();

-- A program is on its college's campus.
CREATE OR REPLACE FUNCTION program_campus_from_college() RETURNS trigger AS $$
BEGIN
  NEW.campus_id := (SELECT campus_id FROM colleges WHERE id = NEW.college_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_programs_campus ON programs;
CREATE TRIGGER trg_programs_campus BEFORE INSERT OR UPDATE OF college_id ON programs
  FOR EACH ROW EXECUTE FUNCTION program_campus_from_college();

CREATE OR REPLACE FUNCTION college_campus_to_programs() RETURNS trigger AS $$
BEGIN
  UPDATE programs SET campus_id = NEW.campus_id WHERE college_id = NEW.id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_colleges_campus_programs ON colleges;
CREATE TRIGGER trg_colleges_campus_programs AFTER UPDATE OF campus_id ON colleges
  FOR EACH ROW WHEN (OLD.campus_id IS DISTINCT FROM NEW.campus_id)
  EXECUTE FUNCTION college_campus_to_programs();

-- Uniqueness per campus.
DROP INDEX IF EXISTS colleges_name_key;
DROP INDEX IF EXISTS programs_name_key;
DROP INDEX IF EXISTS programs_short_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS colleges_campus_name_key ON colleges (campus_id, LOWER(TRIM(name)));
CREATE UNIQUE INDEX IF NOT EXISTS programs_campus_name_key ON programs (campus_id, LOWER(TRIM(name)));
CREATE UNIQUE INDEX IF NOT EXISTS programs_campus_short_code_key ON programs (campus_id, LOWER(TRIM(short_code)));

-- A student's program text is linked within the student's campus.
CREATE OR REPLACE FUNCTION link_program_from_text() RETURNS trigger AS $$
DECLARE
  relink BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    relink := NEW.program_id IS NULL;
  ELSE
    relink := NEW.program IS DISTINCT FROM OLD.program
              AND NEW.program_id IS NOT DISTINCT FROM OLD.program_id;
  END IF;

  IF relink THEN
    IF NEW.program IS NULL OR TRIM(NEW.program) = '' THEN
      NEW.program_id := NULL;
    ELSE
      NEW.program_id := (
        SELECT id FROM programs
        WHERE campus_id = NEW.campus_id
          AND (LOWER(TRIM(name)) = LOWER(TRIM(NEW.program))
            OR LOWER(TRIM(short_code)) = LOWER(TRIM(NEW.program)))
        ORDER BY (LOWER(TRIM(name)) = LOWER(TRIM(NEW.program))) DESC
        LIMIT 1
      );
    END IF;
  END IF;

  IF NEW.major_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM majors m WHERE m.id = NEW.major_id AND m.program_id = NEW.program_id
  ) THEN
    NEW.major_id := NULL;
  END IF;
  IF NEW.block_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM blocks b WHERE b.id = NEW.block_id AND b.program_id = NEW.program_id
  ) THEN
    NEW.block_id := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
