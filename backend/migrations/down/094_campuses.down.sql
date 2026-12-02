-- Undoes 094_campuses.sql. Fails (and so changes nothing) if two campuses
-- now hold a college or program of the same name or code, since the old
-- database-wide uniqueness cannot be put back over them.

DROP TRIGGER IF EXISTS trg_colleges_campus_programs ON colleges;
DROP TRIGGER IF EXISTS trg_programs_campus ON programs;
DROP TRIGGER IF EXISTS trg_companies_campus ON companies;
DROP TRIGGER IF EXISTS trg_students_0_campus ON students;
DROP TRIGGER IF EXISTS trg_colleges_0_campus ON colleges;
DROP FUNCTION IF EXISTS college_campus_to_programs();
DROP FUNCTION IF EXISTS program_campus_from_college();
DROP FUNCTION IF EXISTS link_company_to_lingayen();
DROP FUNCTION IF EXISTS default_campus_lingayen();

DROP INDEX IF EXISTS colleges_campus_name_key;
DROP INDEX IF EXISTS programs_campus_name_key;
DROP INDEX IF EXISTS programs_campus_short_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS colleges_name_key ON colleges (LOWER(TRIM(name)));
CREATE UNIQUE INDEX IF NOT EXISTS programs_name_key ON programs (LOWER(TRIM(name)));
CREATE UNIQUE INDEX IF NOT EXISTS programs_short_code_key ON programs (LOWER(TRIM(short_code)));

-- The matching of 037, across the whole database.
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
        WHERE LOWER(TRIM(name)) = LOWER(TRIM(NEW.program))
           OR LOWER(TRIM(short_code)) = LOWER(TRIM(NEW.program))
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

ALTER TABLE programs DROP COLUMN IF EXISTS campus_id;
ALTER TABLE students DROP COLUMN IF EXISTS campus_id;
ALTER TABLE colleges DROP COLUMN IF EXISTS campus_id;
DROP TABLE IF EXISTS company_campuses;
DROP TABLE IF EXISTS campuses;
