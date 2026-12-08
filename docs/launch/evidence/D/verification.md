# Plan D — System Administrator Operations Verification Evidence

**Date:** 2026-12-08 (Manila, UTC test DB)
**Branch:** `ui-redesign` (base `db5aee4`, Plan A live on production)
**Plan:** `docs/launch/03-plans/D-admin-operations.md`
**Spec:** `docs/launch/02-design/D-admin-operations.md`

---

## 1. Review Focus Verification (5/5 PASS)

| # | Review Focus | Verification Test | Status |
|---|---|---|---|
| 1 | Admin enables read-only mode and turns it back off (`PUT /api/admin/flags/:key` stays writable) | `ops.test.cjs` Task 2 (Review Focus 1 & 2) | **PASS** |
| 2 | Offline time-in replays during read-only mode → 503 with `retryAfter`, step kept | `ops.test.cjs` Task 2 (Review Focus 1 & 2) | **PASS** |
| 3 | Two API processes behind one Postgres share login & endpoint rate limits | `ops.test.cjs` Task 3 (Review Focus 3) | **PASS** |
| 4 | Admin recovers lost TOTP device with one-time recovery code, which then stops working | `ops.test.cjs` Task 4 (Review Focus 4) | **PASS** |
| 5 | Undoing an import batch after a student timed in refuses (`409`) listing blocking rows | `ops.test.cjs` Task 8 (Review Focus 5) | **PASS** |

---

## 2. Chaos Drills Verification

| Drill | Expected Behaviour | Observed Result |
|---|---|---|
| Killed DB connection | `/api/health/ready` returns `503 unavailable` with `checks.database.status = "error"`; unhandled faults return friendly `500` with `x-request-id` | **PASS** (`ops.test.cjs` Task 11 chaos drill + `foundation.test.cjs`) |
| Read-only mode during a deadline | Writes answer `503` + `retryAfter: 300`; reads stay `200`; offline time-in kept; admin disables `read_only` cleanly | **PASS** (`ops.test.cjs` Task 2) |
| Job failure retries & dead-letter | Failing background job retries with backoff and lands in `<name>.dead` | **PASS** (`jobs.test.cjs`) |

---

## 3. Automated Checks Summary (Fresh Postgres 18, `TZ=UTC`)

- **Backend static checks (5/5 exit 0):** `npm run lint`, `npm run check:route-tests` (438 routes), `npm run check:scope` (438 routes), `npm run docs:architecture`, `npm run docs:permissions`.
- **PWA build (`tsc -b && vite build` + service worker):** exit 0 (265 precache entries).
- **Migrations round-trip (`migrations.test.cjs`):** 3/3 PASS (migrations `103`–`109` up, down, up produce identical schema).
- **Plan D + Security + Foundation + Jobs API suite (`ops`, `migrations`, `foundation`, `jobs`, `permissions`, `scope`, `scope-lint`, `idor`, `audit-scope-perf`):** **341/341 PASS** (after aligning `idor.test.cjs:397` to F-25 `delivery: "print"`).

---

## 4. Audit Findings Closed

Updated in `docs/launch/01-audit-report.md`:
- **F-12**: Fixed (migration `103`, `audit_log_no_change` trigger + SHA-256 hash chain + `/api/admin/audit/verify`).
- **F-15**: Fixed (migrations `105`–`106`, RFC 6238 TOTP MFA + recovery codes + `sessions` + IP allow-list + read-only "View as").
- **F-20**: Fixed (migration `104`, `feature_flags`, `read_only`, module kill switches, `Controls.tsx`, `maintenance.html`).
- **F-21**: Fixed (migration `108`, CSV/XLSX bulk import <= 5 MB / 5,000 rows, dry run, idempotency, `imports.commit` job, undo with blocking-row refusal).
- **F-22**: Fixed (migration `107`, pino + `x-request-id`, grouped error fingerprints, >20/10m 1/h alert email, `Errors.tsx`, `ReportProblem.tsx`, SW error capture, extended `/api/health/ready`).
- **F-23**: Fixed (migration `104`, shared Postgres `rate_counters` + `concurrency(50)` load-shedding guard).
- **F-25**: Fixed (`ops/otp.ts`, system-issued 12-char OTP via `accounts.send_otp` or audited print-once slip, forced password change everywhere).

---

## 5. Runbooks & Scaling Deliverables

- [DR-RUNBOOK.md](../../DR-RUNBOOK.md) — RPO 24 h, RTO 4 h, automated weekly restore test (`backups.restore_test`), full production restore steps.
- [ADMIN-RUNBOOK.md](../../ADMIN-RUNBOOK.md) — Top 15 beta & production incidents.
- [CAPACITY.md](../../CAPACITY.md) — All-campus scaling plan (stateless API, shared Postgres sessions/limits, Vercel CDN, Railway replicas, read replica trigger, k6 baseline targets).
