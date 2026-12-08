-- Roll back 103: remove audit_log immutability and hash chain.

DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
DROP FUNCTION IF EXISTS audit_log_forbid_mutation();

DROP TRIGGER IF EXISTS trg_audit_log_chain ON audit_log;
DROP FUNCTION IF EXISTS audit_log_chain_insert();

DROP FUNCTION IF EXISTS audit_log_compute_hash(TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ);

ALTER TABLE audit_log
  DROP COLUMN IF EXISTS row_hash,
  DROP COLUMN IF EXISTS prev_hash;
