-- Undoes 101_template_version_links.sql: form_renders (Task 8; the PDFs it named stay
-- in the private store), form_outputs, form_template_versions.edited_from
-- (and the edited_from check in the immutability trigger's function),
-- and the template_version_id column (with its index) on each submission table.

DROP TABLE IF EXISTS form_renders;
DROP TABLE IF EXISTS form_outputs;
-- The pinning triggers (Task 7) go with the columns; then their functions.
DROP TRIGGER IF EXISTS documents_template_pin ON documents;
DROP TRIGGER IF EXISTS journals_template_pin ON journals;
DROP TRIGGER IF EXISTS daily_reports_template_pin ON daily_reports;
DROP TRIGGER IF EXISTS final_evaluations_template_pin ON final_evaluations;
DROP TRIGGER IF EXISTS student_feedback_forms_template_pin ON student_feedback_forms;
DROP TRIGGER IF EXISTS overtime_requests_template_pin ON overtime_requests;
DROP TRIGGER IF EXISTS site_visits_template_pin ON site_visits;
DROP TRIGGER IF EXISTS hard_copies_template_pin ON hard_copies;
DROP FUNCTION IF EXISTS form_template_pin();
DROP FUNCTION IF EXISTS form_template_version_pinnable(INTEGER, TEXT);
DROP FUNCTION IF EXISTS form_template_code_of_document(TEXT);
ALTER TABLE documents DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE journals DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE daily_reports DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE final_evaluations DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE student_feedback_forms DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE overtime_requests DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE site_visits DROP COLUMN IF EXISTS template_version_id;
ALTER TABLE hard_copies DROP COLUMN IF EXISTS template_version_id;
-- The immutability trigger's function as 100 made it (without edited_from), before the column goes.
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
    IF NEW.version IS DISTINCT FROM OLD.version THEN
      RAISE EXCEPTION 'form template version %: version cannot change once it has left draft', OLD.id USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
ALTER TABLE form_template_versions DROP COLUMN IF EXISTS edited_from;
