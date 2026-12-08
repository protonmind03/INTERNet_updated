-- 105: TOTP MFA for admin and Director, per-token sessions, and optional admin IP allow-list (Plan D Task 4; audit F-15).

CREATE TABLE IF NOT EXISTS sessions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_kind TEXT NOT NULL CHECK (account_kind IN ('student', 'supervisor', 'coordinator', 'director', 'admin')),
  account_id   TEXT NOT NULL,
  device       TEXT NOT NULL DEFAULT '',
  ip           TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sessions_account_active
  ON sessions (account_kind, account_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS user_mfa (
  account_kind   TEXT NOT NULL CHECK (account_kind IN ('admin', 'director')),
  account_id     TEXT NOT NULL,
  secret_b32     TEXT NOT NULL,
  enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  confirmed_at   TIMESTAMPTZ,
  last_used_step BIGINT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_kind, account_id)
);

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
  id           BIGSERIAL PRIMARY KEY,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('admin', 'director')),
  account_id   TEXT NOT NULL,
  code_hash    CHAR(64) NOT NULL,
  used_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mfa_recovery_active
  ON mfa_recovery_codes (account_kind, account_id)
  WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS admin_security_settings (
  id                 SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  admin_ip_allowlist TEXT[] NOT NULL DEFAULT '{}',
  updated_by         TEXT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO admin_security_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
