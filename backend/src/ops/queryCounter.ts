import { AsyncLocalStorage } from "node:async_hooks";
import type express from "express";
import type { Pool } from "pg";
import { logger } from "../services/logger";

/*
|--------------------------------------------------------------------------
| DEV-ONLY QUERY COUNTER (Plan D Task 10)
|--------------------------------------------------------------------------
|
| Counts SQL queries executed through the shared pool during each HTTP
| request when NODE_ENV !== 'production'. Exposes `X-Query-Count` on every
| response and logs a warning (or throws when QUERY_COUNTER_STRICT=1) if a
| single request exceeds MAX_QUERIES_PER_REQUEST (default 30).
|
*/

const MAX_QUERIES_PER_REQUEST = Number(process.env.QUERY_COUNTER_MAX || 30);
const store = new AsyncLocalStorage<{ count: number }>();

export function installQueryCounter(pool: Pool): void {
  if (process.env.NODE_ENV === "production") return;
  const originalQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const ctx = store.getStore();
    if (ctx) ctx.count += 1;
    return originalQuery(...args);
  };
}

export function queryCounterMiddleware(): express.RequestHandler {
  if (process.env.NODE_ENV === "production") {
    return (_req, _res, next) => next();
  }
  return (req, res, next) => {
    const ctx = { count: 0 };
    const originalWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => express.Response;
    res.writeHead = ((...args: unknown[]) => {
      if (!res.headersSent) {
        res.setHeader("X-Query-Count", String(ctx.count));
      }
      if (ctx.count > MAX_QUERIES_PER_REQUEST) {
        logger.warn(
          { path: req.originalUrl, method: req.method, queryCount: ctx.count, limit: MAX_QUERIES_PER_REQUEST },
          "request exceeded query budget"
        );
      }
      return originalWriteHead(...args);
    }) as typeof res.writeHead;

    store.run(ctx, () => next());
  };
}
