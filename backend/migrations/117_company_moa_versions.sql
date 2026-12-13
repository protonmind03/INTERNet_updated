-- Audit Y-3 (F-11): a renewed MOA no longer erases the one it replaces.
-- Each replaced signed agreement is kept here, with whether it was notarized,
-- so accreditation history survives. The current one stays on `companies`.

CREATE TABLE IF NOT EXISTS company_moa_versions (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  file_path     TEXT NOT NULL,
  file_name     TEXT,
  file_type     TEXT,
  notarized     BOOLEAN NOT NULL DEFAULT FALSE,
  notarized_on  DATE,
  replaced_by   VARCHAR(50),
  replaced_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_company_moa_versions_company
  ON company_moa_versions (company_id, replaced_at DESC);
