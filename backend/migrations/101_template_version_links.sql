-- Every submission names the template version it was made from (Plan A,
-- Task 2; design A section 4). NULL for everything made before the library,
-- and for any form still printed by the app's own generator (ruling R3:
-- psuForms.ts stays until the Director has approved every form).
--
-- form_outputs logs each form the library generates for a trainee: which
-- version, the file's hash and its format. form_renders (Task 8) holds the
-- PDFs made of them on the server.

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
  generated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The app's own id for the entry (Task 7 review M3): the phone keeps an entry made
  -- offline and sends it when the connection is back, so a resend is the same row.
  client_id     UUID
);
CREATE INDEX IF NOT EXISTS form_outputs_student ON form_outputs (student_id, generated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS form_outputs_client_id ON form_outputs (student_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS form_outputs_version ON form_outputs (version_id);

-- A trainee's form as an exact PDF (Plan A Task 8; design A, D-20): the job
-- forms.render_pdf fills the version's .docx with `data` and has Gotenberg convert
-- it; the PDF goes to the private file store (file_key). One row per trainee,
-- version and sha256 of the answers (the cache key): the same answers again are
-- answered from it at once. `data` is kept only until the PDF is made or the last
-- try fails. `attempts` counts tries (the first and 3 retries); `started_at` lets a
-- second replica take over a render whose replica stopped mid-way.
CREATE TABLE IF NOT EXISTS form_renders (
  id           SERIAL PRIMARY KEY,
  student_id   VARCHAR(50) NOT NULL REFERENCES students (student_id) ON DELETE CASCADE ON UPDATE CASCADE,
  version_id   INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE RESTRICT,
  data_sha256  CHAR(64) NOT NULL CHECK (data_sha256 ~ '^[0-9a-f]{64}$'),
  data         JSONB,
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'rendering', 'retrying', 'done', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  file_key     TEXT,
  last_error   TEXT,
  started_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (status <> 'done' OR file_key IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS form_renders_key ON form_renders (student_id, version_id, data_sha256);
CREATE INDEX IF NOT EXISTS form_renders_version ON form_renders (version_id);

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

-- Pinning (Plan A, Task 7; design A section 8). A submission names the version of
-- its form that was in force when the row was made, and keeps it: a form started on
-- v1 stays v1 after v2 is published. Which form each table's rows are:
--   journals, daily_reports    FM-AA-INT-19  Practicum/Internship Weekly Report
--   final_evaluations          FM-AA-INT-13  Internship Evaluation Form
--   student_feedback_forms     FM-AA-INT-20  Student-Intern's Feedback Form
--   overtime_requests          FM-AA-INT-18  Training Agreement and Liability Waiver (Overtime)
--   site_visits                FM-AA-INT-16  Internship Site Monitoring Report
--   documents                  by doc_type (form_template_code_of_document); others none
--   hard_copies                the version of the record it is the paper copy of
-- With no version in force (every seeded form until the Director approves it) the
-- row keeps NULL: the app prints it with its own generator (ruling P1).
CREATE OR REPLACE FUNCTION form_template_code_of_document(doc_type TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(doc_type))
    WHEN 'endorsement' THEN 'FM-AA-INT-06'
    WHEN 'moa' THEN 'FM-AA-INT-10a'
    WHEN 'waiver' THEN 'FM-AA-INT-18'
    WHEN 'consent' THEN 'FM-AA-INT-03'
    WHEN 'ojt evaluation form (supervisor)' THEN 'FM-AA-INT-13'
    WHEN 'certification of units earned' THEN 'FM-AA-INT-02'
  END
$$;

-- The one rule for a version the client names for a new row (Task 7 review M1, N2): this
-- form's version in force, or one superseded in the last 30 days (an offline draft is
-- that recent). Never a draft, one awaiting approval, another form's, an older one or a
-- purged one. The pin trigger below and the API's clientPin (templates/pinning.ts) both
-- call it, so the two cannot drift apart.
CREATE OR REPLACE FUNCTION form_template_version_pinnable(version_id INTEGER, form_code TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
    WHERE v.id = version_id AND t.code = form_code AND v.published_at IS NOT NULL AND v.published_at <= NOW()
      AND (v.status = 'published' OR (v.status = 'archived' AND v.archived_at >= NOW() - interval '30 days'))
  )
$$;

CREATE OR REPLACE FUNCTION form_template_pin() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  form_code TEXT;
  given INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Set when the row is made, never after: not by an edit, a resubmission or a rollback.
    IF NEW.template_version_id IS DISTINCT FROM OLD.template_version_id THEN
      RAISE EXCEPTION '%: template_version_id is set when the row is made and never changes', TG_TABLE_NAME USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'hard_copies' THEN
    -- The paper copy of a record is of the record's version, whatever the caller sent.
    IF NEW.record_type = 'document' THEN
      NEW.template_version_id := (SELECT template_version_id FROM documents WHERE id = NEW.record_id);
    ELSE
      NEW.template_version_id := (SELECT template_version_id FROM final_evaluations WHERE id = NEW.record_id);
    END IF;
    RETURN NEW;
  END IF;
  form_code := CASE TG_TABLE_NAME
    WHEN 'journals' THEN 'FM-AA-INT-19'
    WHEN 'daily_reports' THEN 'FM-AA-INT-19'
    WHEN 'final_evaluations' THEN 'FM-AA-INT-13'
    WHEN 'student_feedback_forms' THEN 'FM-AA-INT-20'
    WHEN 'overtime_requests' THEN 'FM-AA-INT-18'
    WHEN 'site_visits' THEN 'FM-AA-INT-16'
  END;
  -- Only a documents row has a doc_type (a statement is read only when it runs).
  IF TG_TABLE_NAME = 'documents' THEN
    form_code := form_template_code_of_document(NEW.doc_type);
  END IF;
  given := NEW.template_version_id;
  IF given IS NOT NULL THEN
    -- A version the client started on (offline, from its cached copy): this form's
    -- version in force, or one superseded in the last 30 days (Task 7 review M1: an
    -- offline draft is that recent): form_template_version_pinnable, the rule the API
    -- checks first (400).
    IF form_code IS NULL OR NOT form_template_version_pinnable(given, form_code) THEN
      RAISE EXCEPTION '%: version % is not the version of % in force, nor one superseded in the last 30 days', TG_TABLE_NAME, given, COALESCE(form_code, 'its form') USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF form_code IS NOT NULL THEN
    NEW.template_version_id := (
      SELECT v.id FROM form_template_versions v JOIN form_templates t ON t.id = v.template_id
      WHERE t.code = form_code AND v.status = 'published'
    );
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  name TEXT;
BEGIN
  FOREACH name IN ARRAY ARRAY['documents', 'journals', 'daily_reports', 'final_evaluations', 'student_feedback_forms', 'overtime_requests', 'site_visits', 'hard_copies'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', name || '_template_pin', name);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF template_version_id ON %I FOR EACH ROW EXECUTE FUNCTION form_template_pin()', name || '_template_pin', name);
  END LOOP;
END
$$;
