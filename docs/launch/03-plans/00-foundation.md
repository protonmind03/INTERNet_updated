# Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the shared pieces every workstream needs (reversible migrations, shared test helpers, a job queue, a safe error handler, a configured DB pool) before B, C, A, D and E start.

**Architecture:** Small changes in `backend/` only. Migrations gain a paired `down` file and a rollback script tested in CI. API test helpers move out of the 15,810-line `api.test.cjs` into `test/helpers.cjs` so each workstream writes its own test file. pg-boss runs inside the API process on the same Postgres.

**Tech Stack:** Node 22 / Express 5 / TypeScript via tsx, `pg` 8, `node:test`, pg-boss 10, pino 9.

**Spec:** `docs/launch/02-design/README.md` (build order), `D-admin-operations.md` §2 rows "Error handler", "Request timeouts, pool limits", §5 "pg-boss moves to the foundation step"; audit `01-audit-report.md` F-04, F-13, F-22.

## Global Constraints

- Branch `ui-redesign`; local commits only; never push without the user's "push" (decision D-06).
- Every migration: forward file `backend/migrations/NNN_name.sql` plus `backend/migrations/down/NNN_name.down.sql`; CI runs up → down → up.
- Tests run on a fresh database with `TZ=UTC` (memory: CI fresh DB); moments in tests come from SQL, never `new Date(row.col)`.
- `JWT_SECRET` must be ≥ 32 characters in any local run.
- No test may be weakened, skipped or deleted to get green.
- Run before each commit: `npm run lint`, `npm run check:route-tests`, `npm run docs:architecture -- --check` (backend) and the affected test files.

## Review Focus

1. A rollback run against a database whose forward migration was never applied must refuse, not drop unrelated objects → test in Task 1.
2. An error thrown *after* headers were sent must not crash the process (Express "headers already sent") → test in Task 3.
3. A client-supplied `x-request-id` with newlines or 2 KB of text must not reach logs as-is → test in Task 3.
4. A pg-boss job that throws three times lands in the dead-letter queue and does not retry forever → test in Task 4.
5. Statement timeout must not kill `pg_dump` in the backup cron (separate process, own connection) → test in Task 2 asserts the timeout is set per pool, not per role.

---

### Task 1: Reversible migrations

**Files:**
- Create: `backend/src/scripts/rollback.ts`, `backend/migrations/down/README.md`
- Modify: `backend/src/scripts/migrate.ts` (export `listApplied(client)`), `backend/package.json` (script `db:rollback`), `.github/workflows/ci.yml` (step "Migrations roll back and forward")
- Test: `backend/test/migrations.test.cjs`

**Interfaces:**
- Produces: `npm run db:rollback -- --to <NNN>` rolls back every applied migration with number > NNN, newest first, each in its own transaction, deleting its `schema_migrations` row. Refuses (exit 1, nothing changed) when any migration to roll back has no `down/NNN_*.down.sql`. Migrations ≤ 093 are exempt and never rolled back (`--to` below 093 → exit 1).

- [ ] **Step 1: Write the failing test** `rollback refuses below 093 and without a down file` (spawns `npm run db:rollback -- --to 092` → exit code 1, stderr contains "093"; creates a temp migration `999_probe.sql` without a down file in a copied migrations dir passed via `MIGRATIONS_DIR` → exit 1, `schema_migrations` unchanged) and `up, down, up leaves the same schema` (applies `999_probe.sql` + `down/999_probe.down.sql` creating/dropping table `probe_rollback`; after rollback `to_regclass('probe_rollback')` is null; after migrate again it exists).
- [ ] **Step 2:** Run `node --test test/migrations.test.cjs` → FAIL (script missing).
- [ ] **Step 3:** Implement `rollback.ts`; make `migrate.ts` read `process.env.MIGRATIONS_DIR ?? <default>` so tests can point at a temp copy.
- [ ] **Step 4:** Run the test → PASS. Add the CI step: after "Apply migrations", `npm run db:rollback -- --to 093 && npm run db:migrate`.
- [ ] **Step 5:** Commit `Migrations can be rolled back from 094 on`.

### Task 2: Pool limits and timeouts

**Files:**
- Create: `backend/src/services/db.ts`
- Modify: `backend/src/server.ts:295-299` (use `createPool`), `server.ts` listen call (server timeouts)
- Test: `backend/test/foundation.test.cjs`

**Interfaces:**
- Produces: `createPool(connectionString: string, opts?: {max?: number}): Pool` with `max` = `Number(process.env.PG_POOL_MAX ?? 20)`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`, `statement_timeout: 15000`, `query_timeout: 20000`, TLS `rejectUnauthorized: true` when `PG_CA_CERT` is set (PEM), else today's behaviour with a startup warning. HTTP server: `requestTimeout 30000`, `headersTimeout 35000`, `keepAliveTimeout 5000`.

- [ ] **Step 1: Failing tests** (load `db.ts` through `require("tsx/cjs")`): `createPool sets the statement timeout` → `SHOW statement_timeout` on a pool from `createPool(DATABASE_PUBLIC_URL)` returns `15s`; `createPool honours PG_POOL_MAX` → with `PG_POOL_MAX=7`, `pool.options.max === 7`; `the ready probe still answers` → `GET /api/health/ready` 200.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `db.ts`; replace the inline `new Pool` in `server.ts`. Backup cron (`backup-cron.ts`) keeps its own client untouched.
- [ ] **Step 4:** Run the new test and the full API suite (`npm test` with the API up) → all pass.
- [ ] **Step 5:** Commit `The database pool has limits and timeouts`.

### Task 3: Safe error handler and correlation IDs

**Files:**
- Create: `backend/src/services/logger.ts`, `backend/src/middleware/requestId.ts`
- Modify: `backend/src/server.ts:10855-10895` (global error handler), app setup (mount `requestId` first)
- Test: `backend/test/foundation.test.cjs`

**Interfaces:**
- Produces: `logger` (pino, JSON to stdout, redacts `authorization`, `cookie`, `password`, `token`); `req.id: string` set from a valid incoming `x-request-id` (`^[A-Za-z0-9-]{8,64}$`) or `crypto.randomUUID()`, echoed in the `x-request-id` response header; `res.locals.log = logger.child({ reqId })`.
- Error handler: Multer errors keep today's 400 messages; errors with `status` 400–499 and an `expose: true` flag keep their message; **everything else → 500 `{ message: "Something went wrong on our side. Try again; if it keeps happening, report it with code <id>.", code: req.id }`** and `logger.error({ err, reqId })`. If `res.headersSent`, call `next(err)`.

- [ ] **Step 1: Failing tests**
  - `an unexpected error answers 500 without internals`: call a test-only route registered when `ALLOW_TEST_WRITES=true` (`GET /api/__test/throw`) that throws `new Error('relation "secret_table" does not exist')` → status 500, body has no `secret_table`, body.code equals response header `x-request-id`.
  - `a bad x-request-id is replaced`: send header `x-request-id: "a\nb"` → response header matches `/^[0-9a-f-]{36}$/`.
  - `a good x-request-id is echoed`: `abc12345-req` → echoed.
  - `upload size errors keep their 400 message` (existing Multer path; reuse an existing oversize-upload helper).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Register `/api/__test/throw` only when `ALLOW_TEST_WRITES === "true"`; add it to `check-route-tests` naturally (the test names it).
- [ ] **Step 4:** Run the new tests and the whole API suite. Any existing test that asserted a 400 for a server fault is a real behaviour change: list them in the commit message; fix the route (throw a 4xx with `expose`) when the 400 was a user error, never edit the test's expectation to 500 without checking which it is.
- [ ] **Step 5:** Commit `Server faults answer 500 with a reference code, not their internals`.

### Task 4: Job queue (pg-boss)

**Files:**
- Create: `backend/src/jobs/queue.ts`, `backend/src/jobs/registry.ts`
- Modify: `backend/package.json` (dependency `pg-boss`), `backend/src/server.ts` startup/shutdown (start after migrations, stop in the SIGTERM drain at `server.ts:10962`)
- Test: `backend/test/jobs.test.cjs`

**Interfaces:**
- Produces: `startQueue(connectionString): Promise<PgBoss>`, `enqueue<T>(name: JobName, data: T, opts?: {singletonKey?: string, startAfter?: Date}): Promise<string>`, `registerWorker<T>(name: JobName, handler: (data: T) => Promise<void>, opts?: {retryLimit?: number /*3*/, retryBackoff?: true})`, `type JobName` union in `registry.ts` (starts with `'test.echo'`), dead-letter queue `'<name>.dead'`. Admin read model for later (D): `listJobs({state, name, limit})`.
- Existing timer loops stay as they are (moved one by one in D; not in this task).

- [ ] **Step 1: Failing tests** `a job runs once` (enqueue `test.echo` that writes a row into `job_probe(id, payload)` → row appears within 5 s, exactly one), `a failing job is retried then dead-lettered` (handler throws; after 3 retries, `listJobs({state:'failed'})` contains it and `'test.echo.dead'` has one job), `a singleton key de-duplicates` (two enqueues with the same key → one row). `job_probe` and the `test.echo` worker exist only when `ALLOW_TEST_WRITES=true`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. pg-boss creates and migrates its own `pgboss` schema at start (no migration file). The test creates `job_probe` itself in a `before` hook.
- [ ] **Step 4:** Run → PASS; full suite green; SIGTERM still drains within 8 s (existing test).
- [ ] **Step 5:** Commit `A Postgres job queue for exports, fan-out and imports`.

### Task 5: Shared API test helpers

**Files:**
- Create: `backend/test/helpers.cjs`
- Modify: `backend/test/api.test.cjs` (import from helpers; delete the moved copies)
- Test: whole API suite

**Interfaces:**
- Produces (exact names, moved unchanged from `api.test.cjs`): `jsonRequest(path, options)`, `authHeaders(token)`, `login(role, email, password)`, `sendOnce(url, options)`, `auditOnceWritten(...)`, plus the demo credentials constants the file uses. New: `freshCoordinator({scope})` placeholder is **not** added here (B adds its fixtures).

- [ ] **Step 1:** Move the helpers; `api.test.cjs` requires them.
- [ ] **Step 2:** Run the full API suite on a fresh DB → 325 + new tests pass, same count as before the move plus this plan's additions.
- [ ] **Step 3:** Commit `API test helpers live in one module`.

### Task 6: Verification

- [ ] Fresh DB, `TZ=UTC`: backend lint, route check, architecture check (`npm run docs:architecture` regenerated if routes changed), migrate, seed, rollback to 093, migrate, full API suite, frontend build, Playwright (`CI=1`). Save outputs to `docs/launch/evidence/foundation/`.
- [ ] Update `docs/launch/01-audit-report.md`: F-04 and F-13 → fixed (commit ids).
