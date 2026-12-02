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
import { Pool } from "pg";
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

export function createPool(connectionString: string, opts: { max?: number } = {}): Pool {
  const ssl = buildSsl(connectionString);
  const envMax = Number(process.env.PG_POOL_MAX ?? 20);
  return new Pool({
    connectionString,
    ssl,
    options: PH_PG_OPTIONS,
    max: opts.max ?? (Number.isInteger(envMax) && envMax > 0 ? envMax : 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    query_timeout: 20000,
  });
}
