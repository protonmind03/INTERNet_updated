import type express from "express";
import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| SHARED RATE LIMITS & PEAK-DAY CONCURRENCY GUARD (Plan D, Task 3)
|--------------------------------------------------------------------------
|
| - Rate limits are stored in Postgres `rate_counters` (UNLOGGED, migration 104)
|   so multiple API replicas behind one database share the exact same counters.
| - `concurrency(name, max)` caps in-flight heavy requests per process (time-out,
|   journals, reports) and sheds excess load with 503 + Retry-After: 5.
|
*/

const PRUNE_INTERVAL_MS = 10 * 60_000;
let lastPruneAt = 0;

/** Computes the fixed-window start timestamp and seconds remaining until reset. */
export function currentWindow(windowSec: number, nowMs = Date.now()): { windowStart: Date; retryAfter: number } {
  const sec = Math.max(1, Math.floor(windowSec));
  const nowSec = Math.floor(nowMs / 1000);
  const startSec = Math.floor(nowSec / sec) * sec;
  const retryAfter = Math.max(1, startSec + sec - nowSec);
  return { windowStart: new Date(startSec * 1000), retryAfter };
}

/** Deletes expired windows from rate_counters so the table stays tiny. */
export async function pruneRateCounters(pool: Pool, olderThanSec = 7200): Promise<number> {
  const res = await pool.query(
    `DELETE FROM rate_counters WHERE window_start < NOW() - make_interval(secs => $1)`,
    [Math.max(60, Math.floor(olderThanSec))]
  );
  return res.rowCount ?? 0;
}

function maybePrune(pool: Pool): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  pruneRateCounters(pool).catch(() => undefined);
}

/** Reads the current hit count for a bucket without incrementing it. */
export async function readHits(
  pool: Pool,
  bucket: string,
  windowSec: number
): Promise<{ hits: number; retryAfter: number }> {
  const { windowStart, retryAfter } = currentWindow(windowSec);
  const res = await pool.query<{ hits: number }>(
    `SELECT hits FROM rate_counters WHERE bucket = $1 AND window_start = $2`,
    [bucket, windowStart.toISOString()]
  );
  return { hits: res.rows[0]?.hits ?? 0, retryAfter };
}

/** Atomically increments a bucket in the current window and returns the new hit count. */
export async function recordHit(
  pool: Pool,
  bucket: string,
  windowSec: number
): Promise<{ hits: number; retryAfter: number }> {
  maybePrune(pool);
  const { windowStart, retryAfter } = currentWindow(windowSec);
  const res = await pool.query<{ hits: number }>(
    `INSERT INTO rate_counters (bucket, window_start, hits)
     VALUES ($1, $2, 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_counters.hits + 1
     RETURNING hits`,
    [bucket, windowStart.toISOString()]
  );
  return { hits: res.rows[0]?.hits ?? 1, retryAfter };
}

/** Consumes one hit from a shared bucket and reports whether it is within `max`. */
export async function consumeLimit(
  pool: Pool,
  bucket: string,
  windowSec: number,
  max: number
): Promise<{ allowed: boolean; hits: number; retryAfter: number }> {
  const { hits, retryAfter } = await recordHit(pool, bucket, windowSec);
  return { allowed: hits <= max, hits, retryAfter };
}

export type LimitOptions = {
  pool: Pool;
  /** Returns the rate-limit bucket key for this request, or null to skip limiting. */
  bucket: (req: express.Request) => string | null;
  windowSec: number;
  max: number;
  message?: string;
};

/** Express middleware backed by Postgres `rate_counters` (shared across replicas). */
export function limit(options: LimitOptions): express.RequestHandler {
  const { pool, bucket, windowSec, max, message = "Too many requests. Please try again shortly." } = options;
  return async (req, res, next) => {
    const key = bucket(req);
    if (!key) return next();
    try {
      const result = await consumeLimit(pool, key, windowSec, max);
      if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfter));
        return res.status(429).json({
          message,
          code: "TOO_MANY",
          retryAfter: result.retryAfter,
        });
      }
    } catch {
      // Fail open if rate_counters is temporarily unavailable during boot/migration.
    }
    return next();
  };
}

/* ---------------------------------------------------------------- peak-day concurrency guard */

const inFlight = new Map<string, number>();

export function defaultConcurrencyMax(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CONCURRENCY_MAX);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 50;
}

export function inFlightCount(name: string): number {
  return inFlight.get(name) ?? 0;
}

/**
 * Caps in-flight requests per named operation on this process (default 50).
 * Excess requests are shed immediately with 503 + Retry-After: 5.
 */
export function concurrency(name: string, max = defaultConcurrencyMax()): express.RequestHandler {
  const cap = Math.max(1, Math.floor(max));
  return (_req, res, next) => {
    const active = inFlight.get(name) ?? 0;
    if (active >= cap) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({
        message: "The server is busy right now. Please try again in a few seconds.",
        code: "SERVER_BUSY",
        retryAfter: 5,
      });
    }
    inFlight.set(name, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = inFlight.get(name) ?? 1;
      if (cur <= 1) inFlight.delete(name);
      else inFlight.set(name, cur - 1);
    };
    res.once("finish", release);
    res.once("close", release);
    return next();
  };
}
