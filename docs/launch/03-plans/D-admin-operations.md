# Workstream D Implementation Plan: System Administrator operations

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The admin can detect, absorb and recover during the Lingayen beta: immutable audit, read-only mode and kill switches, shared rate limits and peak-day guards, MFA and sessions, safe password handling, bulk import with undo, error dashboard, restore tests, settings and privacy tools.

**Architecture:** New modules under `backend/src/ops/` (flags, limits, mfa, sessions, impersonation, imports, privacy, feedback) and admin pages under `my-pwa/src/pages/admin/`. Heavy work runs on the pg-boss queue from the foundation plan. Migrations 103–107.

**Tech Stack:** Express 5, Postgres 18, pg-boss, pino, otplib (TOTP), exceljs, React 19.

**Spec:** `docs/launch/02-design/D-admin-operations.md` (§2 table, §5 calls after the builder check); decisions D-14, D-15, D-21; audit F-12, F-15, F-20 to F-23, F-25.

## Global Constraints

- Foundation merged (error handler, pool, queue, logger). B Task 2 merged before Task 6 (impersonation uses scope).
- Admin never reads student content; impersonation is coordinator/Director → trainee/supervisor in scope only, read-only, 15 min, reason required, banner, audited (D-21).
- Audit log has **no bypass**; tests read only rows they created.
- Seeded demo accounts keep the non-production `must_change_password` bypass (`server.ts:789-791`); every newly issued temporary password forces a change in every environment.
- Read-only mode answers writes with 503 `{message, retryAfter}` and a friendly page; reads keep working; the admin's own settings routes stay writable.
- Migrations: 103 audit immutability, 104 flags + rate counters, 105 sessions + MFA, 106 impersonations + data requests + feedback, 107 import batches; each with a down file.

## Review Focus

1. Admin enables read-only mode and then needs to turn it off: the flags route must still accept the write → Task 2 test.
2. A trainee's offline time-in queue replays during read-only mode → server answers 503 with `retryAfter`, queue keeps the step and retries later (no data loss) → Task 2 test with the existing offline endpoint.
3. Two API processes behind one database share the login and endpoint limits → Task 3 test starts a second API on another port.
4. An admin who loses their TOTP device recovers with a one-time recovery code, which then stops working → Task 4 test.
5. Undoing an import batch after one of its students already timed in must refuse (would orphan attendance), listing the blocking rows → Task 8 test.

---

### Task 1: Immutable audit log (103)

**Files:** `backend/migrations/103_audit_immutable.sql` (+down), `backend/src/services/audit.ts` (hash chain), `backend/test/api.test.cjs` lines 5633, 5643, 5658, 5684, 5740, 6129, 8346, 8491, 10361, 13372 (stop deleting/updating `audit_log`; filter by a per-test marker in `details`), `backend/test/ops.test.cjs`

**Interfaces:** columns `prev_hash char(64)`, `row_hash char(64)` = sha256(prev_hash ‖ canonical JSON of the row); trigger `audit_log_no_change` raises on UPDATE/DELETE; `verifyAuditChain(pool, {from?, to?}): Promise<{ok: boolean; brokenAt?: number}>`; admin `GET /api/admin/audit/verify`.
- [ ] **Step 1: Failing tests** `UPDATE audit_log raises`, `DELETE audit_log raises`, `chain verifies`, `a tampered row (via superuser in test) breaks verification at that id`.
- [ ] **Step 2:** Change the ten listed tests first; full suite still green.
- [ ] **Step 3–5:** Migration + chain; run → PASS; commit `The audit log cannot be changed, and proves it`.

### Task 2: Feature flags, read-only mode, kill switches (104)

**Files:** migration 104, `backend/src/ops/flags.ts`, middleware `backend/src/middleware/readOnly.ts`, `my-pwa/src/pages/admin/Controls.tsx`, `my-pwa/public/maintenance.html`

**Interfaces:** `flags(key): boolean` cached 10 s; keys: `read_only`, `kill.timein`, `kill.journals`, `kill.uploads`, `kill.announcements`, `kill.templates`, `kill.imports`; `PUT /api/admin/flags/:key {enabled, reason}` (audited). Module routes check `assertModuleOn('timein')` → 503 `{message: "Time-in is paused by the administrator. Your step is kept on your phone and will be sent later.", retryAfter: 300}`.
- [ ] **Step 1: Failing tests** `read-only refuses writes with 503 and allows reads`, `the flags route stays writable in read-only mode`, `kill.timein blocks only time-in`, `offline time-in replay in read-only mode gets 503 and the step is kept` (API + E2E `offline-first` variant).
- [ ] **Step 2–5:** Implement, run, commit `Read-only mode and per-module kill switches`.

### Task 3: Shared rate limits and peak-day guard

**Files:** migration 104 (`rate_counters` unlogged), `backend/src/ops/limits.ts`, replace per-feature in-memory limiters in `server.ts:950-1013`, `:588`, `:171-193`

**Interfaces:** `limit({bucket: (req) => string, windowSec, max})` middleware backed by `rate_counters` (upsert, window start); defaults: login per account 5/15 min (keeps today's lockout), per IP 100 fails/15 min, API per user 600/min, uploads per user 60/h; `concurrency(name, max)` guard for `POST time-out`, journals, reports (default 50 in flight per process; excess → 503 + `retryAfter: 5`).
- [ ] **Step 1: Failing tests** `limits are shared across two API processes`, `limit resets after the window`, `concurrency guard sheds load with retryAfter`.
- [ ] **Step 2–5:** Implement, run, commit `Rate limits shared across instances; peak-day guard`.

### Task 4: MFA for admin and Director; sessions (105)

**Files:** migration 105, `backend/src/ops/mfa.ts`, `backend/src/ops/sessions.ts`, sign-in routes (`server.ts:6274-6318`), `my-pwa/src/pages/admin/Security.tsx`, Director profile, sign-in pages (code step)

**Interfaces:** TOTP (otplib, 30 s, 6 digits, ±1 step); enrolment `POST /api/me/mfa/enrol` → `{otpauthUrl}`; confirm `POST /api/me/mfa/confirm {code}` → 10 recovery codes shown once; sign-in for admin/director returns `{mfaRequired: true, mfaToken}` then `POST /api/auth/mfa {mfaToken, code|recoveryCode}` → token; `sessions` row per token (device from UA, IP, last_seen updated at most once a minute); `GET /api/me/sessions`, `DELETE /api/me/sessions/:id`; admin `DELETE /api/admin/accounts/:kind/:id/sessions/:sid`. Optional `admin_ip_allowlist` setting (CIDR list; empty = off).
- [ ] **Step 1: Failing tests** `admin cannot finish sign-in without a code`, `wrong code → 401 and counts toward lockout`, `recovery code works once`, `revoking one session leaves others`, `IP allow-list refuses other IPs when set`.
- [ ] **Step 2–5:** Implement, run API + E2E (admin sign-in with TOTP from a test secret), commit `MFA for the administrator and the Director; session list`.

### Task 5: Passwords issued by the system (F-25)

**Files:** `backend/src/routes/extensions.ts:1630-1667` (reset), student/supervisor create and import paths, job `accounts.send_otp`, coordinator UI (reset → "Email a one-time password" / "Print once")

**Interfaces:** server generates 12-char one-time password; email via queue (account mail does not count toward `EMAIL_DAILY_LIMIT`); "print once" returns it in the response exactly once with `audit_log` `password_slip_printed`; both set `must_change_password = true` regardless of `NODE_ENV`.
- [ ] **Step 1: Failing tests** `coordinator can no longer choose the password (body.password ignored → 400)`, `emailed OTP forces a change at first sign-in even outside production`, `print-once slip is shown once and audited`, `demo seed accounts still sign in`.
- [ ] **Step 2–5:** Implement, run, commit `One-time passwords issued by the system`.

### Task 6: "View as" (106)

**Files:** migration 106 (`impersonations`), `backend/src/ops/impersonation.ts`, middleware, `my-pwa/src/components/ViewAsBanner.tsx`, entry points on the coordinator student/supervisor record and Director student page

**Interfaces:** `POST /api/view-as {targetKind:'student'|'supervisor', targetId, reason}` (coordinator/director; target in scope else 404; admin → 403) → `{token}` with `impersonation_id`, `exp` 15 min, `readOnly: true`; every request under it audited `view_as_request`; any non-GET → 403 "Viewing as <name> is read-only"; `POST /api/view-as/end`.
- [ ] **Step 1: Failing tests** `coordinator views as an in-scope trainee`, `out-of-scope → 404`, `admin → 403`, `writes refused`, `expires at 15 min` (clock via SQL), `every request audited`; E2E `banner visible on every page while viewing as`.
- [ ] **Step 2–5:** Implement, run, commit `Read-only "view as" for coordinators and the Director`.

### Task 7: Errors, health and "Report a problem"

**Files:** `backend/src/ops/problems.ts` (extend `problem_reports`), `backend/src/routes/console.ts` (status + checks), `my-pwa/src/components/ReportProblem.tsx`, `my-pwa/src/pages/admin/Errors.tsx`, service-worker error capture in `my-pwa/src/service-worker.ts`

**Interfaces:** server errors from the foundation handler recorded as `{fingerprint (route + error class + top frame), count, first_seen, last_seen, affected_accounts (count of distinct hashed ids), release (git sha), sample_req_id}`; `GET /api/admin/errors?since=` grouped; alert email to admins when a fingerprint exceeds 20/10 min (throttled 1/h); `/api/health/ready` adds storage, email transport, queue and push checks with per-dependency status; "Report a problem" posts `{route, role, appVersion, text ≤ 1000}` and the last 5 request ids, no personal data.
- [ ] **Step 1: Failing tests** `errors group by fingerprint`, `alert sent once per hour per fingerprint`, `ready reports each dependency`, `report a problem stores no email or name`.
- [ ] **Step 2–5:** Implement, run, commit `An error dashboard and a "Report a problem" button`.

### Task 8: Bulk import with dry run and undo (107)

**Files:** migration 107, `backend/src/ops/imports.ts`, job `imports.commit`, `my-pwa/src/pages/admin/Imports.tsx` (and coordinator import screen switched to file upload)

**Interfaces:** `POST /api/imports {kind:'students'|'supervisors'|'companies'|'deployments', file (csv|xlsx ≤ 5 MB, ≤ 5,000 rows), idempotencyKey}` → dry run `{batchId, rowsOk, rowsFailed, errors:[{row, field, message}]}`; `POST /api/imports/:id/commit` → job; `POST /api/imports/:id/undo` → refuses with the blocking rows when any created entity has dependent records (attendance, documents, deployments with hours), else restores `before` for updates and deletes inserts; scope: rows must fall in the caller's grant (B).
- [ ] **Step 1: Failing tests** `dry run writes nothing`, `same idempotency key replays the same batch`, `commit then undo restores exactly`, `undo refuses after a student timed in and lists them`, `rows outside scope are errors`, `5,001 rows → 400`.
- [ ] **Step 2–5:** Implement, run API + E2E (upload an xlsx), commit `Bulk import from CSV or Excel, with dry run and undo`.

### Task 9: Backups dashboard and restore test

**Files:** job `backups.restore_test` (weekly, Sunday 03:00 Asia/Manila), `backend/src/routes/console.ts` (`restore-drill` becomes automatic + manual button), `my-pwa/src/pages/admin/Backups.tsx`, `docs/launch/DR-RUNBOOK.md` (RPO 24 h, RTO 4 h)

**Interfaces:** restore test = download latest encrypted dump → decrypt → `pg_restore` into a scratch database `internet_restore_test` → compare row counts of the 20 largest tables against the dump's manifest → drop scratch DB → record in `backup_runs` (`kind='restore_test'`, duration, ok, mismatches).
- [ ] **Step 1: Failing test** (CI has pg_dump 18) `restore test passes on a fresh backup and records its duration`, `a truncated dump fails the test and alerts`.
- [ ] **Step 2–5:** Implement, run, commit `Backups are restored and checked every week`.

### Task 10: Settings center, privacy tools, feedback, small guards

**Files:** `my-pwa/src/pages/admin/Settings.tsx` (term & year, required hours per program, retention days, support thresholds from C, notification templates, `notify_per_minute`), campus onboarding wizard `my-pwa/src/pages/admin/CampusWizard.tsx` (creates campus, colleges, programs, first coordinator grant), migration 106 tables `data_requests`, `feedback_items`, `backend/src/ops/privacy.ts` (export ZIP / deletion with legal-retention check; access log rows when restricted documents are opened), feedback board `my-pwa/src/pages/admin/Feedback.tsx` + what's-new banner (release notes from `CHANGES.md` top section), reference-data TTL cache (colleges, programs, terms, settings; 60 s), dev-only query counter failing tests above 30 queries per request, `db:seed-demo` refuses unless `APP_ENV=staging` or local.
- [ ] **Step 1: Failing tests** one per item: `settings changes are audited and validated (retention 7–365)`, `campus wizard creates a usable campus`, `data export contains only the subject's records`, `deletion is refused while legal retention applies`, `opening a restricted document writes an access log`, `feedback stores no personal data`, `seed refuses in production`, `no request exceeds 30 queries` (runs over the E2E-covered routes).
- [ ] **Step 2–5:** Implement in small commits per item.

### Task 11: Verification

- [ ] Fresh DB, UTC: full API suite, Playwright `CI=1`, chaos drills from Phase 4 item 9 that D enables (kill DB connection → ready probe red + friendly errors; email provider failing → queue retries, dead-letter visible; read-only mode during a deadline). Evidence `docs/launch/evidence/D/`. Write `docs/launch/ADMIN-RUNBOOK.md` (top 15 incidents) and `docs/launch/CAPACITY.md` (all-campus plan: stateless API, Postgres-backed sessions/limits already shared, Vercel CDN for static assets, a second Railway replica behind its load balancer, read replica for reports when the k6 saturation point says so; numbers from the Phase 4 load test). Request code review. Update audit F-12, F-15, F-20–F-23, F-25.
