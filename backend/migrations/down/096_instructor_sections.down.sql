-- Undoes 096_instructor_sections.sql: the sections taught and what an
-- instructor's journal review wrote. Instructor grants stay in role_grants
-- (095), where they see nothing without sections.

ALTER TABLE journals DROP COLUMN IF EXISTS instructor_notes;
ALTER TABLE journals DROP COLUMN IF EXISTS instructor_reviewed_at;
ALTER TABLE journals DROP COLUMN IF EXISTS instructor_reviewed_by;
DROP TABLE IF EXISTS instructor_sections;
