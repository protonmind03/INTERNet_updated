# Design D — System Administrator operations

Status: draft for review · 2026-12-02 · Fixes audit F-04, F-12, F-13, F-15, F-20 to F-23, F-25 · Decisions: D-14, D-15

## 1. Why

During the Lingayen beta the admin must **detect, absorb and recover**: see errors before users report them, run bulk work safely, survive deadline-day load on modest Railway capacity, and restore when something breaks. Today: errors all answer 400 and leak messages; the DB pool has no limits; no MFA; maintenance is a banner; no feature flags; no import undo; audit log not enforced append-only.

## 2. Evaluation of every item (build / extend / defer)

| Item | Today | Decision | Why |
|---|---|---|---|
| Error handler 500 + generic message + correlation ID | 400 + raw message | **Build now** (quick win) | Leaks internals; hides real faults |
| Structured logging with correlation IDs | console.error | **Build** (pino, JSON, `x-request-id`) | Needed to trace any beta issue |
| Error dashboard grouped by frequency / users / release | problems log (30-day) | **Extend** problems log (D-14) | Self-hosted |
| Health / readiness / dependency checks, status page | present | **Extend**: storage, email, queue, push checks + alert emails | Mostly there |
| Client error capture incl. service worker; "Report a problem" | client-errors endpoint | **Build** button (role, route, app version; no personal data) | Beta feedback |
| CSV/XLSX bulk import with dry run, row errors, idempotency, **batch undo** | JSON, 200 rows, dry run | **Extend**: file upload parsed server-side (exceljs), 5,000 rows, `import_batches` + undo | Beta onboarding of a whole campus |
| Bulk actions as background jobs, progress, retries, dead-letter, retry button | none | **Build** on pg-boss (D-15) | Fan-out and exports block requests today |
| Rate limiting per user/IP/endpoint | per feature, in memory | **Extend**: one middleware, Postgres-backed counters (shared across instances) | Survives restarts and scale-out |
| Request timeouts, pool limits, statement timeout | none | **Build now** (quick win): pool max 20, idle 30 s, connect 5 s, statement_timeout 15 s, server timeout 30 s; TLS verify with CA when available | F-13 |
| Pagination everywhere, N+1 detection | ~20 unbounded | **Via C** + a dev-only query counter that fails tests above N queries per request | |
| Caching of reference data | none | **Build** small in-process TTL cache (colleges, programs, terms, settings) | Read-heavy |
| Read-only mode, maintenance page, feature flags / kill switches | banner only | **Build**: `feature_flags` table; middleware refuses writes in read-only mode with a friendly 503 page; per-module kill switches (time-in, journals, uploads, announcements, templates) | Peak-day control |
| Concurrency guard on peak days | none | **Build**: per-endpoint concurrency limiter on DTR/time-out and deadline submissions (queue then 503 with retry-after); client offline queue already retries | End-of-shift surge |
| Throttled notification sending | email daily budget | **Extend** to the job queue (rate per minute) | |
| Horizontal scaling plan | — | **Document only** (stateless app, shared Postgres-backed sessions/limits, CDN via Vercel, read replica later) | Not needed for Lingayen |
| MFA for admins and Director | none | **Build** TOTP (RFC 6238) required for admin and director; optional for coordinators; recovery codes | Highest-privilege accounts |
| View and revoke sessions | end all sessions | **Extend**: `sessions` table (device, IP, last seen), revoke one | |
| Password / lockout policy | present | keep | |
| IP allow-list for admin | none | **Build** optional setting (off by default) | Cheap |
| "View as user" impersonation | none | **Build** (D-21): **coordinators and the Director view as trainees or supervisors in their scope**; read-only (every write refused), banner, reason required, 15 min, every request audited. The IT admin cannot impersonate anyone (keeps `admin.ts:36-38`). | Support during beta without passwords |
| Role-change approvals | none | **Build**: grants to coordinator/director need Director approval (B) | |
| Immutable audit log | convention | **Build**: trigger blocks UPDATE/DELETE; hash chain column; search + export (exists) | F-12 |
| Coordinator sets user passwords | coordinator chooses | **Change**: system generates a one-time password emailed to the owner, forced change everywhere (not only production) | F-25 |
| Privacy tools: consent records, export/delete requests, access logs, retention settings | partial | **Build** data-subject request queue (export as ZIP, deletion with legal-retention check), access log on restricted documents, retention settings page | RA 10173 |
| Settings center | ojt_settings whitelist | **Extend**: academic term/year, required hours per program, retention days, at-risk thresholds, notification templates, campus onboarding wizard | |
| Backup & restore dashboard, restore test button, DR runbook | backups present, drill manual | **Extend**: automated weekly restore test into a scratch DB (row counts + checksums), RPO 24 h / RTO 4 h documented | |
| Beta feedback board, what's-new banner, usage analytics | none | **Build** feedback → triage board (admin), release notes banner; **defer** usage analytics beyond page-view counts per role | Privacy-light |
| Staging seed/reset tool (disabled in production) | seed-demo | **Extend** with a guard (refuses unless `APP_ENV=staging`) | |
| Admin runbook (top 15 incidents) | — | **Write** in Phase 4 | |

**Deferred with reasons:** SMS (D-10), Sentry (D-14), read replicas and multi-instance (not needed at Lingayen scale; plan documented), detailed product analytics (privacy).

## 3. Data model (migrations 103–107)

```
feature_flags(key PK, enabled, read_only_mode BOOL, updated_by, updated_at, reason)
sessions(id PK, account_kind, account_id, token_hash, device, ip, created_at, last_seen_at, revoked_at)
mfa_factors(account_kind, account_id, secret_enc, confirmed_at, recovery_codes_hash TEXT[])
impersonations(id, actor_kind, actor_id, target_kind, target_id, reason, started_at, ends_at, ended_at)
import_batches(id, kind, file_sha256, idempotency_key UNIQUE, status, rows_total, rows_ok, rows_failed, created_by, committed_at, undone_at)
import_batch_rows(batch_id, row_no, entity_kind, entity_id, action:'insert'|'update', before JSONB, error TEXT)
rate_counters(bucket, window_start, count)  -- unlogged table
audit_log: + prev_hash, row_hash; trigger forbids UPDATE/DELETE
data_requests(id, subject_kind, subject_id, kind:'export'|'delete', status, decided_by, reason, completed_at)
feedback_items(id, account_kind, role, route, app_version, body, status, triaged_by)
pg-boss schema (its own)
```

## 4. Tests

Error handler returns 500 without internals; correlation ID echoed; read-only mode refuses writes with 503 and allows reads; kill switch blocks one module only; import dry run writes nothing; commit then undo restores `before` exactly; idempotency key replay is a no-op; audit log UPDATE/DELETE raise; hash chain verifies; MFA required for admin/director sign-in; impersonation banner present, writes refused, every request audited, expires at 15 min; rate limit shared across two API processes; restore test job reports matching row counts.

## 5. Calls made after the builder check (2026-12-02)

- **Audit trigger vs. tests:** the API tests that delete/update `audit_log` rows (`api.test.cjs` 5633, 5643, 5658, 5684, 5740, 6129, 8346, 8491, 10361, 13372) are changed to read only rows they created (marker in `details`) instead of cleaning up; the trigger has no bypass.
- **Forced password change:** applies to every newly issued temporary password in every environment; the seeded demo accounts keep the existing non-production bypass (`server.ts:789-791`) so demos and tests still sign in.
- **One-time passwords:** emailed through the job queue (outside the daily email budget for account mail); fallback is a coordinator "print once" slip (shown once, audited) when email bounces or is missing.
- **pg-boss moves to the foundation step** (before B), because A (scheduled publish, purge) and C (exports, fan-out) need it. Migration numbers are assigned in build order in the plans.

## 6. Left to the builder

pino transport, TOTP library (`otplib`), exact limits after the k6 baseline.
