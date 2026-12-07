-- The 24 official PSU forms as version 1.0 of each template (Plan A, Task 2;
-- design A section 4; ruling R1). Codes, PSU revisions and dates are those
-- in each form's page header (backend/seed-templates/MANIFEST.json; the test
-- templates.test.cjs checks them against docs/ojt-processes/).
--
-- Every version waits for the Director: status pending_approval, approved
-- through the normal maker-checker screen. FM-AA-INT-10b (the old MOA,
-- Rev. 01, replaced by 10a) is seeded archived pending Q-02, with no
-- purge date, so the purge job never takes it.
--
-- The files are not in SQL: source_key, sha256, size_bytes and field_schema
-- start NULL. templates/seed.ts, run when the server starts (where the file
-- store is mounted; not by db:migrate, which on Railway runs in a pre-deploy
-- container without the volume), stores each seed-templates/*.docx in the
-- private file store under a random key and fills them (the trigger of 100
-- allows NULL to a value once). Task 3 fills field_schema.

WITH seed (code, title, audience, psu_revision, psu_revision_date, status) AS (VALUES
  ('FM-AA-INT-01', 'Application for Internship', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-02', 'Certification of Units Earned for Practicum/Internship', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-03', 'Consent and Waiver', ARRAY['student']::TEXT[], 'Rev. 02', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-05', 'Directory of Student-Interns', ARRAY['coordinator']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-06', 'Endorsement Letter', ARRAY['coordinator']::TEXT[], 'Rev. 02', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-08', 'Masterlist of Partner Industries', ARRAY['coordinator']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-09', 'Masterlist of Student-Trainees', ARRAY['coordinator']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-10a', 'Memorandum of Agreement', ARRAY['coordinator']::TEXT[], 'Rev. 04', DATE '2026-07-20', 'pending_approval'),
  ('FM-AA-INT-10b', 'Memorandum of Agreement (Rev. 01, superseded by FM-AA-INT-10a)', ARRAY['coordinator']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'archived'),
  ('FM-AA-INT-11', 'Internship Resume', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-12', 'Internship Agreement', ARRAY['student']::TEXT[], 'Rev. 03', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-13', 'Internship Evaluation Form', ARRAY['supervisor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-15', 'Internship Release Form', ARRAY['coordinator']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-16', 'Internship Site Monitoring Report', ARRAY['instructor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-17', 'Internship Time Frame', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-18', 'Training Agreement and Liability Waiver Form (Overtime)', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-19', 'Practicum/Internship Weekly Report', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-20', 'Student-Intern’s Feedback Form', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-21', 'Training Supervisor’s Feedback Form', ARRAY['supervisor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-22', 'Weekly Monitoring Plan', ARRAY['instructor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-23a', 'Evaluation Instrument of PSU Partner Agencies (Internship/Practicum Subject Instructor)', ARRAY['instructor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-23b', 'Evaluation Instrument of PSU Partner Agencies (Self-Ratee)', ARRAY['supervisor']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-23c', 'Evaluation Instrument of PSU Partner Agencies (Student)', ARRAY['student']::TEXT[], 'Rev. 1', DATE '2024-10-14', 'pending_approval'),
  ('FM-AA-INT-24', 'Accreditation Instrument of PSU Partner Agencies as Host Training Establishment', ARRAY['coordinator']::TEXT[], 'Rev. 02', DATE '2024-10-14', 'pending_approval')
), templates AS (
  INSERT INTO form_templates (code, title, audience)
  SELECT code, title, audience FROM seed
  ON CONFLICT (code) DO NOTHING
  RETURNING id, code
)
INSERT INTO form_template_versions
  (template_id, version, psu_revision, psu_revision_date, status, change_summary,
   uploaded_by_kind, uploaded_by_id, submitted_at, archived_at)
SELECT t.id, '1.0', s.psu_revision, s.psu_revision_date, s.status,
       'The official PSU form (docs/ojt-processes), blanks turned into placeholders.',
       'system', 'migration-102', NOW(),
       CASE WHEN s.status = 'archived' THEN NOW() END
FROM templates t JOIN seed s ON s.code = t.code;
