-- The form template library (Plan A, Task 2; design A sections 4 and 7).
--
--   form_templates             one row per PSU form (code 'FM-AA-INT-13'):
--                              its title, the roles that fill it, the
--                              campus it is for (NULL = every campus), its
--                              own retention override and a legal hold.
--   form_template_versions     each uploaded .docx of a form: semantic
--                              version, the PSU revision and date printed in
--                              its page header, status, the private store
--                              key, hash and size, the fields found in it,
--                              who uploaded, submitted, approved and when,
--                              scheduled publish, archive, purge and backup.
--   form_field_mappings        how a used field that a new version removes
--                              or renames maps to the new one.
--   template_acknowledgements  who has acknowledged a new version.
--   template_notices           who was told a version went into force, and reminded.
--   form_template_backups      the encrypted off-site copy of each file.
--
-- At most one published version per template (partial unique index). A
-- version is immutable once it leaves draft: its file (source_key, sha256,
-- size_bytes), its fields (field_schema) and its version number cannot
-- change. The one exception is a column that is still NULL, which may be
-- filled exactly once: migration 102 seeds the official forms with no file
-- yet, and templates/seed.ts (run at server start) stores each file and
-- fills those columns. Value to another value, or back to NULL, is refused.
-- Only a version awaiting approval may go back to draft (sent back by the
-- approver); a published, archived or purged one never does, so it cannot
-- be reopened and edited.
--
-- ojt_settings: template_retention_days (30, 7 to 365; how long an archived
-- version is kept before the purge job) and template_approver (director).

CREATE TABLE IF NOT EXISTS form_templates (
  id              SERIAL PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  audience        TEXT[] NOT NULL DEFAULT '{}',
  campus_id       INTEGER REFERENCES campuses (id) ON DELETE RESTRICT,
  retention_days  INTEGER CHECK (retention_days BETWEEN 7 AND 365),
  legal_hold      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS form_template_versions (
  id                     SERIAL PRIMARY KEY,
  template_id            INTEGER NOT NULL REFERENCES form_templates (id) ON DELETE RESTRICT,
  version                TEXT NOT NULL,
  psu_revision           TEXT,
  psu_revision_date      DATE,
  status                 TEXT NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'pending_approval', 'published', 'archived', 'purged')),
  source_key             TEXT,
  sha256                 CHAR(64) CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes             INTEGER CHECK (size_bytes > 0),
  field_schema           JSONB,
  change_summary         TEXT NOT NULL,
  supersedes_version_id  INTEGER REFERENCES form_template_versions (id) ON DELETE RESTRICT,
  uploaded_by_kind       TEXT,
  uploaded_by_id         VARCHAR(50),
  uploaded_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at           TIMESTAMPTZ,
  approved_by_kind       TEXT,
  approved_by_id         VARCHAR(50),
  approved_at            TIMESTAMPTZ,
  approval_reason        TEXT,
  approval_fallback      BOOLEAN NOT NULL DEFAULT FALSE,
  effective_at           TIMESTAMPTZ,
  published_at           TIMESTAMPTZ,
  archived_at            TIMESTAMPTZ,
  purge_after            DATE,
  purged_at              TIMESTAMPTZ,
  backup_key             TEXT,
  backup_verified_at     TIMESTAMPTZ,
  -- The backup problem last told to the admins (NULL: none), so a standing one is told once,
  -- and which job told it: the purge and the backup check see one missing backup under two
  -- reasons, and the admins hear of it once (Task 6, carried T5 N3).
  backup_alert           TEXT,
  backup_alert_by        TEXT CHECK (backup_alert_by IN ('purge', 'verify')),
  -- A scheduled publish that can no longer go out (another version went out first, the
  -- file or fields are not ready, a field in use would be dropped): when the job found it
  -- and why. The job stops trying it; the approver gives it a new date or sends it back
  -- (Task 6, carried T4 M1).
  schedule_failed_at     TIMESTAMPTZ,
  schedule_failure       TEXT,
  UNIQUE (template_id, version)
);

-- One published version per template.
CREATE UNIQUE INDEX IF NOT EXISTS form_template_versions_one_published
  ON form_template_versions (template_id) WHERE status = 'published';
-- The purge job's daily question: which archived versions are due.
CREATE INDEX IF NOT EXISTS form_template_versions_purge_due
  ON form_template_versions (purge_after) WHERE status = 'archived' AND purge_after IS NOT NULL;

-- Each encrypted copy of a version's file in the template backup store (Task 5;
-- design A section 7): which store and object, the id of the key that
-- encrypted it (keys rotate; the key itself is only ever in the server's
-- environment), the plain file's sha256 and size, and the last check. A copy
-- is never deleted with the primary file: a purged version's copy is its only
-- one. form_template_versions.backup_key names the newest copy.
CREATE TABLE IF NOT EXISTS form_template_backups (
  id            SERIAL PRIMARY KEY,
  version_id    INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE RESTRICT,
  store         TEXT NOT NULL CHECK (store IN ('bucket', 'local')),
  location      TEXT NOT NULL,
  object_key    TEXT NOT NULL UNIQUE,
  key_id        TEXT NOT NULL,
  sha256        CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_at    TIMESTAMPTZ,
  check_ok      BOOLEAN,
  check_reason  TEXT
);
CREATE INDEX IF NOT EXISTS form_template_backups_version ON form_template_backups (version_id, created_at DESC);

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

DROP TRIGGER IF EXISTS trg_form_template_versions_immutable ON form_template_versions;
CREATE TRIGGER trg_form_template_versions_immutable BEFORE UPDATE ON form_template_versions
  FOR EACH ROW EXECUTE FUNCTION form_template_version_immutable();

CREATE TABLE IF NOT EXISTS form_field_mappings (
  id          SERIAL PRIMARY KEY,
  version_id  INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE CASCADE,
  from_field  TEXT NOT NULL,
  -- NULL: the field is removed and its old values are not carried over.
  to_field    TEXT,
  UNIQUE (version_id, from_field)
);

-- "I have read this", once per time a version is in force: published_at names that
-- time (a rollback is a new one, read again). An acknowledgement counts for a notice
-- only when acknowledged_at >= the notice's published_at.
CREATE TABLE IF NOT EXISTS template_acknowledgements (
  id               SERIAL PRIMARY KEY,
  version_id       INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE CASCADE,
  published_at     TIMESTAMPTZ NOT NULL,
  account_kind     TEXT NOT NULL,
  account_id       VARCHAR(50) NOT NULL,
  acknowledged_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (version_id, published_at, account_kind, account_id)
);

-- Who is told that a version went into force, and the reminders (Task 6; design A §8).
-- The publish (approve, the scheduled job, a rollback) writes one 'published' row per
-- faculty member in scope, in its own transaction; the job templates.notify sends them
-- (in the app, push, email) and adds 'reminder_3' and 'reminder_7' rows on the third and
-- seventh Manila day for those who have not acknowledged and are still in scope.
-- published_at names the time the version went into force (a rollback is a new one), so
-- the unique key makes every send happen once, whichever replica or retry gets there.
-- A row not yet sent when it no longer applies (a newer version went out, the person
-- acknowledged or left) is cancelled, never sent late.
CREATE TABLE IF NOT EXISTS template_notices (
  id                   SERIAL PRIMARY KEY,
  version_id           INTEGER NOT NULL REFERENCES form_template_versions (id) ON DELETE CASCADE,
  published_at         TIMESTAMPTZ NOT NULL,
  -- The version in force before it (the field counts of the message are against it).
  replaced_version_id  INTEGER REFERENCES form_template_versions (id) ON DELETE SET NULL,
  account_kind         TEXT NOT NULL CHECK (account_kind = 'faculty'),
  account_id           VARCHAR(50) NOT NULL,
  stage                TEXT NOT NULL CHECK (stage IN ('published', 'reminder_3', 'reminder_7')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notified_at          TIMESTAMPTZ,
  emailed_at           TIMESTAMPTZ,
  cancelled_at         TIMESTAMPTZ,
  cancel_reason        TEXT,
  -- Sends that failed (tried again on the next run, behind the others; 5 at most).
  attempts             SMALLINT NOT NULL DEFAULT 0,
  UNIQUE (version_id, published_at, account_kind, account_id, stage)
);
-- The job's question every few minutes: what is still to be sent.
CREATE INDEX IF NOT EXISTS template_notices_waiting
  ON template_notices (id) WHERE notified_at IS NULL AND cancelled_at IS NULL;
-- A faculty member's own notices (the "I have read this" banner).
CREATE INDEX IF NOT EXISTS template_notices_account ON template_notices (account_kind, account_id, version_id);

INSERT INTO ojt_settings (key, value) VALUES ('template_retention_days', '30'), ('template_approver', 'director')
ON CONFLICT (key) DO NOTHING;
