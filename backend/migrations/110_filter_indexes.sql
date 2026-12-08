-- 110: pg_trgm extension and base filter indexes (Plan C Task 1).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_students_name_trgm
  ON students USING gin (LOWER(name) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_students_email_trgm
  ON students USING gin (LOWER(email) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_companies_name_trgm
  ON companies USING gin (LOWER(name) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_supervisors_name_trgm
  ON supervisors USING gin (LOWER(name) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_students_campus_program
  ON students (campus_id, program_id);

CREATE INDEX IF NOT EXISTS idx_attendance_student_date_desc
  ON attendance (student_id, date DESC);
