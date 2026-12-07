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

/** setTimeout's ceiling: "no driver timeout" for a budget of 0 (no statement timeout). */
const NO_READ_TIMEOUT = 2_147_483_647;

/**
 * Runs fn on one connection with a longer statement timeout, for a job that
 * legitimately needs more than the pool's 15 s (a large export or import).
 * The timeout applies to this transaction only (SET LOCAL), so the connection
 * goes back to the pool unchanged. fn's work is committed if it returns and
 * rolled back if it throws.
 *
 * The pool's driver timeout (query_timeout, 20 s) would still cut a longer
 * query short, so every query on this connection gets its own query_timeout
 * of the budget plus 5 s while fn runs (Postgres stops it first, with a clear
 * "statement timeout" error). A connection whose ROLLBACK failed is released
 * with the error, so the pool discards it instead of handing it out again.
 */
export async function withStatementTimeout<T>(
  pool: Pick<Pool, "connect">,
  ms: number,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const budget = Math.trunc(ms);
  if (!Number.isFinite(budget) || budget < 0) throw new Error("withStatementTimeout needs a number of milliseconds.");
  const readTimeout = budget === 0 ? NO_READ_TIMEOUT : Math.min(budget + 5000, NO_READ_TIMEOUT);
  const client = await pool.connect();
  const ownQuery = client.query;
  const hadOwnQuery = Object.prototype.hasOwnProperty.call(client, "query");
  // Every query on this connection, fn's included, carries the longer driver timeout.
  const withReadTimeout = (config: unknown) => {
    if (typeof config === "string") return { text: config, query_timeout: readTimeout };
    if (config && typeof config === "object" && typeof (config as { submit?: unknown }).submit !== "function") {
      const own = config as { query_timeout?: number };
      return { ...own, query_timeout: own.query_timeout ?? readTimeout };
    }
    return config;
  };
  (client as { query: unknown }).query = (config: unknown, ...rest: unknown[]) =>
    (ownQuery as (...args: unknown[]) => unknown).call(client, withReadTimeout(config), ...rest);
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${budget}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // The connection is gone or in an unknown state: the pool must not reuse it.
      broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    // The connection goes back to the pool as it came.
    if (hadOwnQuery) (client as { query: unknown }).query = ownQuery;
    else delete (client as { query?: unknown }).query;
    client.release(broken);
  }
}
