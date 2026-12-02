/*
| The database pool: sizes, timeouts and TLS in one place.
|
| Every connection is opened with PH_PG_OPTIONS (services/phTime.ts) so the
| session time zone stays Philippine. A statement that runs over 15 seconds is
| cancelled by Postgres, and a query that has not answered in 20 seconds fails
| in the driver, so one slow query cannot hold a connection forever.
|
| TLS for a remote database: set PG_CA_CERT to the CA certificate (PEM text)
| and the server's certificate is verified. Without it the connection is
| encrypted but not verified, as before, and one warning is logged.
*/
import { Pool, type PoolClient } from "pg";
import { PH_PG_OPTIONS } from "./phTime";

export function isLocalDatabaseUrl(connectionString: string): boolean {
  let host = "";
  try {
    host = new URL(connectionString).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return ["localhost", "127.0.0.1", "::1"].includes(host);
}

let warnedUnverifiedTls = false;

/** The TLS settings for a database URL; the pool and the job queue both use it. */
export function buildSsl(connectionString: string): false | { ca?: string; rejectUnauthorized: boolean } {
  const local = isLocalDatabaseUrl(connectionString);
  const caCert = process.env.PG_CA_CERT?.trim();
  if (local) return false;
  if (caCert) return { ca: caCert, rejectUnauthorized: true };
  if (!warnedUnverifiedTls) {
    warnedUnverifiedTls = true;
    console.warn(
      "PG_CA_CERT is not set, so the database's TLS certificate is not verified. Set it to the CA certificate (PEM) to verify."
    );
  }
  return { rejectUnauthorized: false };
}

export function createPool(connectionString: string, opts: { max?: number; statementTimeoutMs?: number } = {}): Pool {
  const ssl = buildSsl(connectionString);
  const envMax = Number(process.env.PG_POOL_MAX ?? 20);
  return new Pool({
    connectionString,
    ssl,
    options: PH_PG_OPTIONS,
    max: opts.max ?? (Number.isInteger(envMax) && envMax > 0 ? envMax : 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: opts.statementTimeoutMs ?? 15000,
    query_timeout: 20000,
  });
}

/**
 * Runs fn on one connection with a longer statement timeout, for a job that
 * legitimately needs more than the pool's 15 s (a large export or import).
 * The timeout applies to this transaction only (SET LOCAL), so the connection
 * goes back to the pool unchanged. fn's work is committed if it returns and
 * rolled back if it throws.
 */
export async function withStatementTimeout<T>(
  pool: Pool,
  ms: number,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const budget = Math.trunc(ms);
  if (!Number.isFinite(budget) || budget < 0) throw new Error("withStatementTimeout needs a number of milliseconds.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${budget}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // the connection is gone; release below discards it
    }
    throw error;
  } finally {
    client.release();
  }
}
