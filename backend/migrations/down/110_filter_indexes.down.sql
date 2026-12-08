-- Down 110: drop base filter indexes (leaves pg_trgm extension installed safely).

DROP INDEX IF EXISTS idx_attendance_student_date_desc;
DROP INDEX IF EXISTS idx_students_campus_program;
DROP INDEX IF EXISTS idx_supervisors_name_trgm;
DROP INDEX IF EXISTS idx_companies_name_trgm;
DROP INDEX IF EXISTS idx_students_email_trgm;
DROP INDEX IF EXISTS idx_students_name_trgm;
