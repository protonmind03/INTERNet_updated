-- 108: Bulk import batches with dry run, idempotency, and undo (Plan D Task 8).

CREATE TABLE IF NOT EXISTS import_batches (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            TEXT NOT NULL CHECK (kind IN ('students', 'supervisors', 'companies', 'deployments')),
  file_name       TEXT NOT NULL DEFAULT '',
  file_sha256     CHAR(64) NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'dry_run'
                  CHECK (status IN ('dry_run', 'committing', 'committed', 'failed', 'undone')),
  rows_total      INTEGER NOT NULL DEFAULT 0,
  rows_ok         INTEGER NOT NULL DEFAULT 0,
  rows_failed     INTEGER NOT NULL DEFAULT 0,
  created_by_role TEXT NOT NULL,
  created_by_id   TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  committed_at    TIMESTAMPTZ,
  undone_at       TIMESTAMPTZ,
  error_summary   TEXT
);

CREATE TABLE IF NOT EXISTS import_batch_rows (
  id          BIGSERIAL PRIMARY KEY,
  batch_id    UUID NOT NULL REFERENCES import_batches (id) ON DELETE CASCADE,
  row_no      INTEGER NOT NULL,
  entity_kind TEXT NOT NULL,
  entity_id   TEXT,
  action      TEXT NOT NULL CHECK (action IN ('insert', 'update', 'error')),
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  before      JSONB,
  error_field TEXT,
  error       TEXT
);

CREATE INDEX IF NOT EXISTS idx_import_batch_rows_batch
  ON import_batch_rows (batch_id, row_no);

CREATE INDEX IF NOT EXISTS idx_import_batches_created_at
  ON import_batches (created_at DESC);
