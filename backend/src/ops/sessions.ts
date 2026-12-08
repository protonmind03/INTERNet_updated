import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| PER-TOKEN SESSIONS (Plan D, Task 4; migration 105)
|--------------------------------------------------------------------------
|
| Each sign-in creates a row in `sessions` and embeds its UUID (`sid`) in the
| JWT. Auth checks verify `revoked_at IS NULL` and bump `last_seen_at` at
| most once per minute. Users can list and revoke their own sessions; admins
| can revoke any account's session (audited).
|
*/

export type SessionAccountKind = "student" | "supervisor" | "coordinator" | "director" | "admin";

export type SessionView = {
  id: string;
  device: string;
  ip: string;
  created_at: string;
  last_seen_at: string;
  current: boolean;
};

/** Summarizes a User-Agent string into a short readable device label. */
export function parseDevice(userAgent: string | undefined): string {
  const ua = (userAgent || "").trim();
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua) && !/Chromium\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua) && !/Chrome\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

export async function createSession(
  pool: Pool,
  input: { accountKind: SessionAccountKind; accountId: string; userAgent?: string; ip?: string }
): Promise<string> {
  const row = (
    await pool.query<{ id: string }>(
      `INSERT INTO sessions (account_kind, account_id, device, ip)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [input.accountKind, input.accountId, parseDevice(input.userAgent), (input.ip || "").slice(0, 64)]
    )
  ).rows[0];
  return row.id;
}

/** Verifies that `sid` is still active and bumps `last_seen_at` at most once per minute. */
export async function checkSession(pool: Pool, sid: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return false;
  const row = (
    await pool.query<{ revoked_at: string | null }>(
      `SELECT revoked_at FROM sessions WHERE id = $1`,
      [sid]
    )
  ).rows[0];
  if (!row || row.revoked_at !== null) return false;
  pool
    .query(
      `UPDATE sessions SET last_seen_at = NOW()
       WHERE id = $1 AND revoked_at IS NULL AND last_seen_at < NOW() - INTERVAL '1 minute'`,
      [sid]
    )
    .catch(() => undefined);
  return true;
}

export async function listSessions(
  pool: Pool,
  accountKind: SessionAccountKind,
  accountId: string,
  currentSid?: string
): Promise<SessionView[]> {
  const rows = (
    await pool.query<{ id: string; device: string; ip: string; created_at: string; last_seen_at: string }>(
      `SELECT id, device, ip, created_at, last_seen_at
       FROM sessions
       WHERE account_kind = $1 AND account_id = $2 AND revoked_at IS NULL
       ORDER BY last_seen_at DESC, created_at DESC`,
      [accountKind, accountId]
    )
  ).rows;
  return rows.map((r) => ({ ...r, current: Boolean(currentSid && r.id === currentSid) }));
}

export async function revokeOwnSession(
  pool: Pool,
  accountKind: SessionAccountKind,
  accountId: string,
  sid: string
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return false;
  const res = await pool.query(
    `UPDATE sessions SET revoked_at = NOW()
     WHERE id = $1 AND account_kind = $2 AND account_id = $3 AND revoked_at IS NULL`,
    [sid, accountKind, accountId]
  );
  return (res.rowCount ?? 0) > 0;
}

export async function adminRevokeSession(
  pool: Pool,
  accountKind: SessionAccountKind,
  accountId: string,
  sid: string,
  actorId: string
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return false;
  const res = await pool.query(
    `UPDATE sessions SET revoked_at = NOW()
     WHERE id = $1 AND account_kind = $2 AND account_id = $3 AND revoked_at IS NULL`,
    [sid, accountKind, accountId]
  );
  if ((res.rowCount ?? 0) > 0) {
    await pool.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ('admin', $1, 'session.revoke', 'session', $2, $3::jsonb)`,
      [actorId, sid, JSON.stringify({ account_kind: accountKind, account_id: accountId })]
    );
    return true;
  }
  return false;
}
