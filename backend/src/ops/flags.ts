import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| FEATURE FLAGS: READ-ONLY MODE & KILL SWITCHES (Plan D, Task 2; migration 104)
|--------------------------------------------------------------------------
|
| Cached in memory for 10 s per process so normal requests never hit Postgres
| for flag checks; writing a flag updates this process's cache immediately
| and other replicas pick it up within 10 s.
|
*/

export const FLAG_KEYS = [
  "read_only",
  "kill.timein",
  "kill.journals",
  "kill.uploads",
  "kill.announcements",
  "kill.templates",
  "kill.imports",
] as const;

export type FlagKey = (typeof FLAG_KEYS)[number];
export type KillModule = "timein" | "journals" | "uploads" | "announcements" | "templates" | "imports";

export const FLAG_META: Record<FlagKey, { label: string; description: string; pauseMessage: string }> = {
  read_only: {
    label: "Read-only maintenance mode",
    description: "Blocks all writes across INTERNet while keeping reads and admin controls open.",
    pauseMessage: "INTERNet is in read-only maintenance mode. Please try again shortly.",
  },
  "kill.timein": {
    label: "Pause attendance & time-in",
    description: "Pauses time-in, time-out, offline time-in sync, and attendance writes.",
    pauseMessage: "Time-in is paused by the administrator. Your step is kept on your phone and will be sent later.",
  },
  "kill.journals": {
    label: "Pause weekly journals",
    description: "Pauses journal submissions and reviews.",
    pauseMessage: "Weekly journals are paused by the administrator. Your step is kept on your phone and will be sent later.",
  },
  "kill.uploads": {
    label: "Pause document & photo uploads",
    description: "Pauses document submissions and photo attachments.",
    pauseMessage: "Uploads are paused by the administrator. Your step is kept on your phone and will be sent later.",
  },
  "kill.announcements": {
    label: "Pause announcements",
    description: "Pauses new announcements from coordinators, instructors, and the Director.",
    pauseMessage: "Announcements are paused by the administrator. Please try again later.",
  },
  "kill.templates": {
    label: "Pause form template changes",
    description: "Pauses uploading, editing, publishing, and rolling back form templates.",
    pauseMessage: "Form template changes are paused by the administrator. Please try again later.",
  },
  "kill.imports": {
    label: "Pause bulk imports",
    description: "Pauses CSV/Excel bulk imports for students, supervisors, companies, and deployments.",
    pauseMessage: "Bulk imports are paused by the administrator. Please try again later.",
  },
};

export function isFlagKey(value: unknown): value is FlagKey {
  return typeof value === "string" && (FLAG_KEYS as readonly string[]).includes(value);
}

export type FlagRow = {
  key: FlagKey;
  enabled: boolean;
  reason: string;
  updated_by: string | null;
  updated_at: string;
};

const CACHE_TTL_MS = 10_000;
let defaultPool: Pool | null = null;
let cachedAt = 0;
let cache: Map<FlagKey, boolean> = new Map();
let inflight: Promise<Map<FlagKey, boolean>> | null = null;

export function initFlagsPool(pool: Pool): void {
  defaultPool = pool;
  clearFlagsCache();
}

export function clearFlagsCache(): void {
  cachedAt = 0;
  cache = new Map();
  inflight = null;
}

async function loadCache(pool: Pool): Promise<Map<FlagKey, boolean>> {
  const now = Date.now();
  if (cachedAt > 0 && now - cachedAt < CACHE_TTL_MS) return cache;
  if (inflight) return inflight;
  inflight = pool
    .query<{ key: string; enabled: boolean }>(`SELECT key, enabled FROM feature_flags`)
    .then((res) => {
      const next = new Map<FlagKey, boolean>();
      for (const row of res.rows) {
        if (isFlagKey(row.key)) next.set(row.key, Boolean(row.enabled));
      }
      cache = next;
      cachedAt = Date.now();
      return next;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Synchronous check against the 10 s in-memory cache (warmed by middleware / init). */
export function flags(key: FlagKey): boolean {
  return cache.get(key) === true;
}

/** Async check that refreshes the 10 s cache from Postgres when stale. */
export async function flagEnabled(pool: Pool, key: FlagKey): Promise<boolean> {
  try {
    const map = await loadCache(pool);
    return map.get(key) === true;
  } catch {
    // Fail open for flags if the table does not exist yet during early boot/rollback.
    return false;
  }
}

export async function listFlags(pool: Pool): Promise<Array<FlagRow & { label: string; description: string }>> {
  const rows = (
    await pool.query<FlagRow>(
      `SELECT key, enabled, reason, updated_by, updated_at FROM feature_flags ORDER BY CASE WHEN key = 'read_only' THEN 0 ELSE 1 END, key ASC`
    )
  ).rows;
  return rows
    .filter((r) => isFlagKey(r.key))
    .map((row) => ({
      ...row,
      label: FLAG_META[row.key].label,
      description: FLAG_META[row.key].description,
    }));
}

export async function setFlag(
  pool: Pool,
  key: FlagKey,
  enabled: boolean,
  reason: string,
  actorId: string
): Promise<FlagRow & { label: string; description: string }> {
  const trimmed = reason.trim();
  if (trimmed.length < 3 || trimmed.length > 300) {
    throw Object.assign(new Error("Please enter a short reason (3 to 300 characters)."), { status: 400 });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = (
      await client.query<FlagRow>(
        `INSERT INTO feature_flags (key, enabled, reason, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (key) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               reason = EXCLUDED.reason,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()
         RETURNING key, enabled, reason, updated_by, updated_at`,
        [key, enabled, trimmed, actorId]
      )
    ).rows[0];
    await client.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       VALUES ('admin', $1, 'flag.change', 'feature_flag', $2, $3::jsonb)`,
      [actorId, key, JSON.stringify({ enabled, reason: trimmed })]
    );
    await client.query("COMMIT");
    // Immediately reflect in this process's cache.
    cache.set(key, enabled);
    if (cachedAt === 0) cachedAt = Date.now();
    return {
      ...updated,
      label: FLAG_META[key].label,
      description: FLAG_META[key].description,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function getFlagsPool(): Pool | null {
  return defaultPool;
}
