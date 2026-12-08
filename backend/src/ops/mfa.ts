import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| TOTP MFA (ADMIN & DIRECTOR) + ADMIN IP ALLOW-LIST (Plan D, Task 4; F-15)
|--------------------------------------------------------------------------
|
| Standard RFC 6238 TOTP (HMAC-SHA1, 30 s step, 6 digits, ±1 step window),
| 10 one-time recovery codes hashed with SHA-256, and optional IPv4/CIDR
| allow-list for administrator sign-ins (empty = off).
|
*/

export type MfaRole = "admin" | "director";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;
const RECOVERY_CODE_COUNT = 10;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 character.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Generates a 160-bit random Base32 TOTP secret. */
export function generateMfaSecret(): string {
  return base32Encode(randomBytes(20));
}

/** Computes a 6-digit RFC 6238 TOTP code for a given step counter. */
export function totpAtStep(secretB32: string, step: number): string {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const bin =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

/** Current 6-digit TOTP code (used by tests and verification). */
export function totpCode(secretB32: string, nowMs = Date.now()): string {
  return totpAtStep(secretB32, Math.floor(nowMs / 1000 / STEP_SECONDS));
}

/** Verifies a 6-digit TOTP code within ±1 step, rejecting already-used steps. */
export function verifyTotp(
  secretB32: string,
  rawCode: string,
  options: { nowMs?: number; window?: number; lastUsedStep?: number | null } = {}
): { ok: true; step: number } | { ok: false } {
  const code = rawCode.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) return { ok: false };
  const nowStep = Math.floor((options.nowMs ?? Date.now()) / 1000 / STEP_SECONDS);
  const window = options.window ?? 1;
  const expectedBuf = Buffer.from(code, "utf8");
  for (let delta = -window; delta <= window; delta += 1) {
    const step = nowStep + delta;
    if (options.lastUsedStep !== null && options.lastUsedStep !== undefined && step <= options.lastUsedStep) {
      continue;
    }
    const candidate = Buffer.from(totpAtStep(secretB32, step), "utf8");
    if (timingSafeEqual(expectedBuf, candidate)) {
      return { ok: true, step };
    }
  }
  return { ok: false };
}

export function buildOtpauthUrl(secretB32: string, email: string, issuer = "INTERNet PSU"): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${iss}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}

function hashRecoveryCode(code: string): string {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function generateRecoveryCodes(): string[] {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const codes: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    const bytes = randomBytes(8);
    let raw = "";
    for (let j = 0; j < 8; j += 1) raw += chars[bytes[j] % chars.length];
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export async function mfaStatus(
  pool: Pool,
  kind: MfaRole,
  accountId: string
): Promise<{ enabled: boolean; confirmedAt: string | null; recoveryCodesRemaining: number }> {
  const row = (
    await pool.query<{ enabled: boolean; confirmed_at: string | null }>(
      `SELECT enabled, confirmed_at FROM user_mfa WHERE account_kind = $1 AND account_id = $2`,
      [kind, accountId]
    )
  ).rows[0];
  if (!row || !row.enabled) {
    return { enabled: false, confirmedAt: null, recoveryCodesRemaining: 0 };
  }
  const rem = (
    await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM mfa_recovery_codes WHERE account_kind = $1 AND account_id = $2 AND used_at IS NULL`,
      [kind, accountId]
    )
  ).rows[0]?.n ?? 0;
  return { enabled: true, confirmedAt: row.confirmed_at, recoveryCodesRemaining: rem };
}

export async function hasMfaEnabled(pool: Pool, kind: MfaRole, accountId: string): Promise<boolean> {
  try {
    const row = (
      await pool.query<{ enabled: boolean }>(
        `SELECT enabled FROM user_mfa WHERE account_kind = $1 AND account_id = $2`,
        [kind, accountId]
      )
    ).rows[0];
    return row?.enabled === true;
  } catch {
    return false;
  }
}

export async function enrolMfa(
  pool: Pool,
  kind: MfaRole,
  accountId: string,
  email: string
): Promise<{ otpauthUrl: string; secret: string }> {
  const secret = generateMfaSecret();
  await pool.query(
    `INSERT INTO user_mfa (account_kind, account_id, secret_b32, enabled, confirmed_at, last_used_step, updated_at)
     VALUES ($1, $2, $3, FALSE, NULL, NULL, NOW())
     ON CONFLICT (account_kind, account_id) DO UPDATE
       SET secret_b32 = EXCLUDED.secret_b32,
           enabled = FALSE,
           confirmed_at = NULL,
           last_used_step = NULL,
           updated_at = NOW()`,
    [kind, accountId, secret]
  );
  return { otpauthUrl: buildOtpauthUrl(secret, email), secret };
}

export async function confirmMfa(
  pool: Pool,
  kind: MfaRole,
  accountId: string,
  code: string
): Promise<{ recoveryCodes: string[] }> {
  const row = (
    await pool.query<{ secret_b32: string; enabled: boolean }>(
      `SELECT secret_b32, enabled FROM user_mfa WHERE account_kind = $1 AND account_id = $2`,
      [kind, accountId]
    )
  ).rows[0];
  if (!row) {
    throw Object.assign(new Error("Start MFA enrolment first."), { status: 400 });
  }
  const check = verifyTotp(row.secret_b32, code);
  if (!check.ok) {
    throw Object.assign(new Error("That 6-digit code did not match. Check your authenticator app and try again."), {
      status: 400,
    });
  }
  const recoveryCodes = generateRecoveryCodes();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE user_mfa
       SET enabled = TRUE, confirmed_at = NOW(), last_used_step = $3, updated_at = NOW()
       WHERE account_kind = $1 AND account_id = $2`,
      [kind, accountId, check.step]
    );
    await client.query(`DELETE FROM mfa_recovery_codes WHERE account_kind = $1 AND account_id = $2`, [kind, accountId]);
    for (const rc of recoveryCodes) {
      await client.query(
        `INSERT INTO mfa_recovery_codes (account_kind, account_id, code_hash) VALUES ($1, $2, $3)`,
        [kind, accountId, hashRecoveryCode(rc)]
      );
    }
    await client.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, 'mfa.enabled', 'account', $2, '{}'::jsonb)`,
      [kind, accountId]
    );
    await client.query("COMMIT");
    return { recoveryCodes };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function verifyMfaChallenge(
  pool: Pool,
  kind: MfaRole,
  accountId: string,
  input: { code?: string; recoveryCode?: string }
): Promise<{ ok: boolean; method?: "totp" | "recovery" }> {
  const row = (
    await pool.query<{ secret_b32: string; enabled: boolean; last_used_step: string | null }>(
      `SELECT secret_b32, enabled, last_used_step FROM user_mfa WHERE account_kind = $1 AND account_id = $2`,
      [kind, accountId]
    )
  ).rows[0];
  if (!row || !row.enabled) return { ok: false };

  if (typeof input.code === "string" && input.code.trim()) {
    const check = verifyTotp(row.secret_b32, input.code, {
      lastUsedStep: row.last_used_step !== null ? Number(row.last_used_step) : null,
    });
    if (!check.ok) return { ok: false };
    await pool.query(
      `UPDATE user_mfa SET last_used_step = $3, updated_at = NOW() WHERE account_kind = $1 AND account_id = $2`,
      [kind, accountId, check.step]
    );
    return { ok: true, method: "totp" };
  }

  if (typeof input.recoveryCode === "string" && input.recoveryCode.trim()) {
    const hashed = hashRecoveryCode(input.recoveryCode);
    const consumed = await pool.query<{ id: string }>(
      `UPDATE mfa_recovery_codes
       SET used_at = NOW()
       WHERE id = (
         SELECT id FROM mfa_recovery_codes
         WHERE account_kind = $1 AND account_id = $2 AND code_hash = $3 AND used_at IS NULL
         LIMIT 1
       )
       RETURNING id`,
      [kind, accountId, hashed]
    );
    if (consumed.rowCount === 1) {
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'mfa.recovery_used', 'account', $2, '{}'::jsonb)`,
        [kind, accountId]
      );
      return { ok: true, method: "recovery" };
    }
  }

  return { ok: false };
}

/* ---------------------------------------------------------------- admin IP allow-list */

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice(7);
  return trimmed;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

export function isValidIpOrCidr(entry: string): boolean {
  const clean = normalizeIp(entry);
  if (!clean) return false;
  if (clean.includes("/")) {
    const [addr, prefixStr] = clean.split("/");
    if (!/^\d{1,2}$/.test(prefixStr || "")) return false;
    const prefix = Number(prefixStr);
    if (ipv4ToUint32(addr) !== null && prefix >= 0 && prefix <= 32) return true;
    return false;
  }
  if (ipv4ToUint32(clean) !== null) return true;
  // Exact IPv6 literal (e.g. ::1)
  return /^[0-9a-f:]+$/i.test(clean) && clean.includes(":");
}

export function ipMatchesCidr(clientIp: string, entry: string): boolean {
  const ip = normalizeIp(clientIp);
  const rule = normalizeIp(entry);
  if (!rule.includes("/")) return ip === rule;
  const [netAddr, prefixStr] = rule.split("/");
  const ipInt = ipv4ToUint32(ip);
  const netInt = ipv4ToUint32(netAddr);
  const prefix = Number(prefixStr);
  if (ipInt === null || netInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

export async function getAdminIpAllowlist(pool: Pool): Promise<string[]> {
  try {
    const row = (
      await pool.query<{ admin_ip_allowlist: string[] }>(
        `SELECT admin_ip_allowlist FROM admin_security_settings WHERE id = 1`
      )
    ).rows[0];
    return row?.admin_ip_allowlist ?? [];
  } catch {
    return [];
  }
}

export async function isAdminIpAllowed(pool: Pool, clientIp: string): Promise<boolean> {
  const list = await getAdminIpAllowlist(pool);
  if (list.length === 0) return true;
  return list.some((entry) => ipMatchesCidr(clientIp, entry));
}

export async function setAdminIpAllowlist(pool: Pool, entries: string[], actorId: string): Promise<string[]> {
  const cleaned = [...new Set(entries.map((e) => e.trim()).filter(Boolean))];
  for (const entry of cleaned) {
    if (!isValidIpOrCidr(entry)) {
      throw Object.assign(new Error(`Invalid IP or CIDR entry: ${entry}`), { status: 400 });
    }
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO admin_security_settings (id, admin_ip_allowlist, updated_by, updated_at)
       VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO UPDATE
         SET admin_ip_allowlist = EXCLUDED.admin_ip_allowlist,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
      [cleaned, actorId]
    );
    await client.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ('admin', $1, 'security.ip_allowlist', 'system', 'admin_ip_allowlist', $2::jsonb)`,
      [actorId, JSON.stringify({ count: cleaned.length, entries: cleaned })]
    );
    await client.query("COMMIT");
    return cleaned;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
