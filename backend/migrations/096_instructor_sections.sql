-- Subject Instructors (Plan B, Task 6, design B section 4 and 11).
--
-- A pure instructor is a row of coordinators (the faculty account table)
-- that holds only an 'instructor' grant (role_grants, migration 095). The
-- grant is the ceiling: the program (or wider) the instructor may be given
-- sections in, written by whoever made the account and revocable by the
-- Director. What the instructor actually sees is the sections taught, for
-- the term that is open (auth/scope.ts):
--
--   instructor_sections   one row per (instructor, section, term, subject).
--                         A section is a block. A grant revoked, or a block
--                         outside the grant, hides the row; the row stays as
--                         history until the coordinator replaces it.
--
-- journals gets what an instructor's review writes, apart from the
-- supervisor's: the supervisor's status and notes stay the supervisor's.
--
-- Additive only. No trigger grants anything.

CREATE TABLE IF NOT EXISTS instructor_sections (
  id           SERIAL PRIMARY KEY,
  account_id   VARCHAR(50) NOT NULL REFERENCES coordinators (coordinator_id) ON DELETE CASCADE,
  block_id     INTEGER NOT NULL REFERENCES blocks (id) ON DELETE CASCADE,
  term_id      INTEGER NOT NULL REFERENCES terms (id) ON DELETE CASCADE,
  subject_code TEXT NULL CHECK (subject_code IS NULL OR LENGTH(TRIM(subject_code)) BETWEEN 1 AND 20),
  assigned_by  TEXT NULL,
  assigned_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A section is taught once per term and subject by the same person.
CREATE UNIQUE INDEX IF NOT EXISTS instructor_sections_key
  ON instructor_sections (account_id, block_id, term_id, COALESCE(UPPER(TRIM(subject_code)), ''));
CREATE INDEX IF NOT EXISTS idx_instructor_sections_account ON instructor_sections (account_id, term_id);
CREATE INDEX IF NOT EXISTS idx_instructor_sections_block ON instructor_sections (block_id);

ALTER TABLE journals ADD COLUMN IF NOT EXISTS instructor_reviewed_by TEXT;
ALTER TABLE journals ADD COLUMN IF NOT EXISTS instructor_reviewed_at TIMESTAMPTZ;
ALTER TABLE journals ADD COLUMN IF NOT EXISTS instructor_notes TEXT;
