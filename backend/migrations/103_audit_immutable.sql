-- 103: immutable, hash-chained audit log (Plan D Task 1; audit F-12).
--
-- Adds prev_hash and row_hash to audit_log, backfills existing rows in id order,
-- chains every new INSERT atomically via a serialized BEFORE INSERT trigger, and
-- forbids UPDATE and DELETE with no bypass (audit_log_no_change).

ALTER TABLE audit_log
  ADD COLUMN IF NOT EXISTS prev_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS row_hash  CHAR(64);

CREATE OR REPLACE FUNCTION audit_log_compute_hash(
  p_prev_hash   TEXT,
  p_id          BIGINT,
  p_actor_role  TEXT,
  p_actor_id    TEXT,
  p_action      TEXT,
  p_entity_type TEXT,
  p_entity_id   TEXT,
  p_details     JSONB,
  p_ip_hash     TEXT,
  p_created_at  TIMESTAMPTZ
) RETURNS CHAR(64)
LANGUAGE SQL
IMMUTABLE
AS $$
  SELECT encode(
    sha256(
      convert_to(
        p_prev_hash
        || '|' || p_id::text
        || '|' || p_actor_role
        || '|' || COALESCE(p_actor_id, '')
        || '|' || p_action
        || '|' || COALESCE(p_entity_type, '')
        || '|' || COALESCE(p_entity_id, '')
        || '|' || COALESCE(p_details::text, '')
        || '|' || COALESCE(p_ip_hash, '')
        || '|' || to_char(p_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'UTF8'
      )
    ),
    'hex'
  )::char(64);
$$;

-- Backfill existing rows in strict id order before installing the immutability trigger.
DO $$
DECLARE
  rec  RECORD;
  prev CHAR(64) := repeat('0', 64)::char(64);
  curr CHAR(64);
BEGIN
  IF EXISTS (SELECT 1 FROM audit_log WHERE row_hash IS NULL) THEN
    FOR rec IN
      SELECT id, actor_role, actor_id, action, entity_type, entity_id, details, ip_hash, created_at
      FROM audit_log
      ORDER BY id ASC
    LOOP
      curr := audit_log_compute_hash(
        prev,
        rec.id,
        rec.actor_role,
        rec.actor_id,
        rec.action,
        rec.entity_type,
        rec.entity_id,
        rec.details,
        rec.ip_hash,
        rec.created_at
      );
      UPDATE audit_log SET prev_hash = prev, row_hash = curr WHERE id = rec.id;
      prev := curr;
    END LOOP;
  END IF;
END
$$;

ALTER TABLE audit_log
  ALTER COLUMN prev_hash SET NOT NULL,
  ALTER COLUMN row_hash  SET NOT NULL;

CREATE OR REPLACE FUNCTION audit_log_chain_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  last_id   BIGINT;
  last_hash CHAR(64);
BEGIN
  -- Serialize inserts so concurrent transactions never fork or invert the hash chain.
  PERFORM pg_advisory_xact_lock(hashtext('audit_log_chain'));
  SELECT id, row_hash INTO last_id, last_hash FROM audit_log ORDER BY id DESC LIMIT 1;
  IF last_hash IS NULL THEN
    last_hash := repeat('0', 64)::char(64);
  ELSIF NEW.id <= last_id THEN
    -- BIGSERIAL nextval() runs before this trigger; if another transaction with a higher
    -- id acquired the lock first, advance NEW.id so committed ids stay strictly monotonic.
    NEW.id := GREATEST(nextval(pg_get_serial_sequence('audit_log', 'id')), last_id + 1);
  END IF;
  NEW.prev_hash := last_hash;
  NEW.row_hash := audit_log_compute_hash(
    NEW.prev_hash,
    NEW.id,
    NEW.actor_role,
    NEW.actor_id,
    NEW.action,
    NEW.entity_type,
    NEW.entity_id,
    NEW.details,
    NEW.ip_hash,
    NEW.created_at
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_chain ON audit_log;
CREATE TRIGGER trg_audit_log_chain
  BEFORE INSERT ON audit_log
  FOR EACH ROW
  EXECUTE FUNCTION audit_log_chain_insert();

CREATE OR REPLACE FUNCTION audit_log_forbid_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is forbidden', TG_OP USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log;
CREATE TRIGGER audit_log_no_change
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW
  EXECUTE FUNCTION audit_log_forbid_mutation();
