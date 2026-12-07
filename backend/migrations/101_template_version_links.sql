-- Every submission names the template version it was made from (Plan A,
-- Task 2; design A section 4). NULL for everything made before the library,
-- and for any form still printed by the app's own generator (ruling R3:
-- psuForms.ts stays until the Director has approved every form).
--
-- form_outputs logs each form the library generates for a trainee: which
-- version, the file's hash and its format.

ALTER TABLE documents ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS documents_template_version_id ON documents (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE journals ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS journals_template_version_id ON journals (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE daily_reports ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS daily_reports_template_version_id ON daily_reports (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE final_evaluations ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS final_evaluations_template_version_id ON final_evaluations (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE student_feedback_forms ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS student_feedback_forms_template_version_id ON student_feedback_forms (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE overtime_requests ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS overtime_requests_template_version_id ON overtime_requests (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS site_visits_template_version_id ON site_visits (template_version_id) WHERE template_version_id IS NOT NULL;
ALTER TABLE hard_copies ADD COLUMN IF NOT EXISTS template_version_id INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS hard_copies_template_version_id ON hard_copies (template_version_id) WHERE template_version_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS form_outputs (
  id            SERIAL PRIMARY KEY,
  student_id    VARCHAR(50) NOT NULL REFERENCES students (student_id) ON DELETE CASCADE ON UPDATE CASCADE,
  version_id    INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE RESTRICT,
  sha256        CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  format        TEXT NOT NULL CHECK (format IN ('docx', 'pdf')),
  generated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS form_outputs_student ON form_outputs (student_id, generated_at DESC);
CREATE INDEX IF NOT EXISTS form_outputs_version ON form_outputs (version_id);

-- A draft made by the in-system edit names the version it was edited from
-- (Plan A Task 4, review fix I2): whoever uploaded or edited any version in
-- that unpublished chain is one of its makers and may not approve it (D-03).
ALTER TABLE form_template_versions ADD COLUMN IF NOT EXISTS edited_from INTEGER NULL REFERENCES form_template_versions (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS form_template_versions_edited_from ON form_template_versions (edited_from) WHERE edited_from IS NOT NULL;

-- The version a draft was made from is part of who made it (D-03), so it is as
-- fixed as the file once the version leaves draft (Task 4 re-review N6): the
-- immutability trigger of 100, with edited_from added. Never filled later: a
-- version that leaves draft keeps the edited_from it was made with.
CREATE OR REPLACE FUNCTION form_template_version_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'draft' AND OLD.status NOT IN ('draft', 'pending_approval') THEN
    RAISE EXCEPTION 'form template version %: a % version cannot go back to draft', OLD.id, OLD.status USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'draft' THEN
    -- A NULL column may be filled once (the seeder); nothing else moves.
    IF OLD.source_key IS NOT NULL AND NEW.source_key IS DISTINCT FROM OLD.source_key THEN
      RAISE EXCEPTION 'form template version %: source_key cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
    IF OLD.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256 THEN
      RAISE EXCEPTION 'form template version %: sha256 cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
    IF OLD.size_bytes IS NOT NULL AND NEW.size_bytes IS DISTINCT FROM OLD.size_bytes THEN
      RAISE EXCEPTION 'form template version %: size_bytes cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
    IF OLD.field_schema IS NOT NULL AND NEW.field_schema IS DISTINCT FROM OLD.field_schema THEN
      RAISE EXCEPTION 'form template version %: field_schema cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
    IF NEW.edited_from IS DISTINCT FROM OLD.edited_from THEN
      RAISE EXCEPTION 'form template version %: edited_from cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
    IF NEW.version IS DISTINCT FROM OLD.version THEN
      RAISE EXCEPTION 'form template version %: version cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
