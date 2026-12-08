# 01 — Phase 1 audit report (Gate 1)

**Date:** 2026-12-02 · **Commit audited:** `f5e29ad` (branch `ui-redesign`, same code as production `main`) · **Method:** baseline runs on a fresh database with the clock on UTC (as CI does), three read-only code sweeps, and a hand check of every finding marked *verified*. Raw output is in `evidence/baseline/`.

## Summary

The system is solid where it has been tested hard: **325 of 325 API tests pass**, lint, route coverage, architecture check, frontend build and the 198-point PWA check all pass. Attendance, the offline time-in queue, backups, the service worker and upload checks are in better shape than most beta systems.

The gaps are in exactly the areas the Director raised:

1. **Form revisions already slipped through.** 7 of the 9 PSU forms the app prints carry the wrong revision or date, and 15 of the 24 official forms are not in the system at all. There is no template versioning.
2. **Filtering is not unified.** There is one good shared filter (FilterBar: term, college, program, block, company, supervisor), but many screens fetch a capped list and filter it in the browser, so records silently disappear. Most of the requested dimensions (department, hours band, deployment status, campus...) do not exist.
3. **The announcement audience builder cannot do what the Director asked**: no single trainee, department, program, college, or "everyone on OJT". It is also not scoped.
4. **Coordinator scope is "opt-in" per route** and several routes forget it. A coordinator without scope rows sees everything.
5. **The organisation model is thin:** no department, no deployment table, no history, no campus, no Instructor role.

**Gate 1 verdict:** the audit is complete. Not launch-ready: 3 Blockers and 14 Majors. All have a fix plan below that maps to Workstreams A–E.

---

## Baseline (evidence/baseline/)

| Check | Result | Log |
|---|---|---|
| Backend lint (time zones named) | pass | `backend-lint.log` |
| Every route named by a test | pass | `backend-route-tests.log` |
| Architecture diagram matches code | pass | `backend-architecture.log` |
| Migrations 001–093 on a fresh DB | pass (2 s) | `backend-migrate.log` |
| Demo seed | pass | `backend-seed.log` |
| **API tests** | **325 / 325 pass** (103 s, TZ=UTC) | `backend-test.log` |
| Frontend lint | pass | `frontend-lint.log` |
| Frontend build (tsc + vite) | pass | `frontend-build.log` |
| PWA check | 198 passed, 0 failed | `frontend-check-pwa.log` |
| End-to-end, all roles (Playwright, bundled Chromium, CI=1) | **143 / 143 pass**, 0 flaky (13 min) | `e2e-playwright.log` |
| Lighthouse (5 key screens) | perf 84–98, a11y 99–100; 2 screens below 90 | `lighthouse/summary.md` |

The first API run failed only because the script's test `JWT_SECRET` was shorter than the 32 characters the server requires (a correct guard); the rerun with a valid key is the one reported.

---

## Findings

Severity: **Blocker** = cannot start the Lingayen beta with it. **Major** = must be fixed before beta or has a dated plan. **Minor** = listed with an owner.

### Blockers

**F-01 — Printed PSU forms carry wrong revisions; no template lifecycle.** *Verified.*
- `my-pwa/src/lib/psuForms.ts:11-19` hard-codes code/rev/date for 9 forms. Against the official files: FM-01, 02, 13, 17, 18, 20 print *Rev. 0 (2017)* but are *Rev. 1 (14-Oct-2024)*; FM-06 prints *03-Oct-2024* instead of *14-Oct-2024*. Only FM-03 and FM-19 match.
- Form layouts are TypeScript (`pages/student/forms/formModel.ts`, `recordForms.ts`); changing a form is a redeploy.
- 15 official forms (05, 08, 09, 10a, 10b, 11, 12, 15, 16, 21, 22, 23a–c, 24) are not generated; MOA, agreement, endorsement are only trainee uploads matched by filename regex (`narrative/model.ts:66-80`).
- No submission records which form revision it used (exceptions: `final_evaluations.form_snapshot`, consent version).
- FM-15 contains two real people's names in its body (needs placeholders).
- *Reproduce:* open Print forms as a trainee, print FM-AA-INT-13; header shows Rev. 0 01-Feb-2017.
- *Fix:* Workstream A (template library, versioning, maker-checker, pinning). **Quick win done 2026-12-02 (`ccc1e45`):** the 7 constants corrected and guarded by `backend/test/form-revisions.test.cjs`, which reads the official page headers. F-01 stays open (Blocker) until A lands: the 15 missing forms and versioning remain.
- **Partly fixed 2026-12-08 (Plan A `3d06177`..`7795595`; evidence `docs/launch/evidence/A/conformance.md`, `drill.md`, `final-review-report.md`, `final-fix-report.md`).** All 24 official forms are now a versioned library: uploaded through a strict guard, approved by the Director with typed text (never by the uploader), scheduled, rolled back, backed up and purged, a form with a version in force prints from PSU's own file and its header, and stored form PDFs expire nightly via `forms.purge_renders` (`FORMS_PDF_RETENTION_DAYS`, default 7 days). *Still open:* production has no Director account, so nothing is in force there and every form still prints from the corrected constants (`psuForms.ts` kept, ruling R3); 14 of the 24 seed files have no placeholders yet; a new form code still needs a migration (PR-002); Gotenberg and the R2 template backup bucket are user infrastructure steps not yet done.

**F-02 — Fixed 2026-12-09 (Plan C `e747bf9`, migration 113; tests `announcements.test.cjs`, e2e `announcements.spec.ts`).** Built C5 audience builder on the unified filter engine (`trainees` & `supervisors` registries) with strict Plan B scope, `/api/announcements/preview` count + sample list, typed `confirmCount` guard when > 50 recipients, frozen `announcement_recipients` (later joiners never see old announcements), and `GET /api/announcements/:id/unread`. ~~Announcement audience builder lacks the Director's required targets and ignores scope.~~

**F-03 — Fixed 2026-12-09 (Plan C `0a658a3`..`a49baa3`, migrations 110–113; tests `filters.test.cjs`, `announcements.test.cjs`; evidence `docs/launch/evidence/C/verification.md`).** One server-side, parameterised, scope-enforced filter engine (`/api/q/:registry`, `/count`, `/options`, `/export` CSV+XLSX) over `trainee_facts` MV + 10 registries, saved dynamic/snapshot views, `<FilterPanel>`/`<FilterSheet>`/`useQueryFilter` with C3/C4 presets, and silent `LIMIT` caps removed. ~~Filters are not unified; several silently drop records.~~

### Major

| ID | Finding | Evidence | Fix (workstream) |
|---|---|---|---|
| F-04 | **Fixed 2026-12-03 (foundation `f6934a8`, `7efb388`).** ~~Global error handler answers 400 for every error and returns `error.message`.~~ Now 500 + reference code (`x-request-id`), detail only in server logs, and logged database errors carry no values. | `server.ts:10887` *verified* | done |
| F-05 | **Mostly fixed 2026-12-07 (Plan B `92a3af3`, `fc85d3d`, `1d2ab8f`, `b595037`, `1e866d1`, `4806d2b`; tests `idor.test.cjs`, `permissions.test.cjs`, `homes.test.cjs`).** Reassign, supervisors, companies, company-records, HTE MOA/status/screening, recipient lookup and announcement recipients now answer inside the scope, out-of-scope ids 404. Requirements (`POST`/`PUT /api/coordinator/requirements`, `PUT .../:id/deliverable`) follow the programs they are asked of (`services/requirementScope.ts`): a campus coordinator's new one is asked of their programs only; one aimed only outside the grant is 404 and one for every program (or beyond the grant) 403 unless the reader covers every campus; named programs and blocks must be inside the grant; only the trainees it is asked of, and their supervisors, are told. Final review fixes (2026-12-07, tests `notify-scope.test.cjs`, `instructors.test.cjs`): every coordinator notification names who it is about (`notifyCoordinators(about, ...)`, `auth/grants.ts` `coordinatorAudienceSql`) and reaches only the coordinators whose grant covers that trainee, or, for a supervisor's concern that names no intern, that supervisor; before, ten of them (concern replies, appeals, final evaluations with the score, supervisor notes with a preview, hours completed, rejected logs, completion requests, feedback forms, company feedback, documents, agency suggestions) reached every coordinator on every campus. The "your coordinator" card shows only a coordinator whose grant covers the trainee (or the supervisor), never the oldest on any campus. A supervisor's concern that names no intern is listed, counted, opened and notified for the coordinators who see that supervisor (`concernScopeSql`), not for a system grant only. Creating, editing and importing a trainee lands them inside the actor's grant: a program outside it, a supervisor outside it, or a recorded company named by text outside it answers 400 "does not exist", before anything is written. While no system-scope account is active (no active Director, no system-scope coordinator), an office coordinator may revise the shared FM-13 form and the requirements asked of every program (`sharedRecordsScope`, the `requireOffice` rule); once one is active, the system-scope rule applies. *Remains:*  what trainees and supervisors read in `GET /api/announcements`, and `DELETE /api/coordinator/announcements/:id`, are not scoped (Workstream C audience builder); the requirement list read by coordinators (`GET /api/ojt-requirements?all=1`, definitions only, no trainee) still lists every campus's requirements; a requirement saved by a campus coordinator lists the programs on their campus at that moment, so a program added later is not included; 290 routes are not yet in the permission map (`scope-allowlist.json` "unmapped"; the matrix lists representative routes). The audit log's entries about a concern that names no intern are still shown to a system grant only (`services/auditScope.ts` maps a concern to its student); the coordinator directory (`GET /api/coordinator/coordinators`) still lists every campus's coordinators. ~~**Coordinator scope gaps.** Supervisor reassign moves *all* that supervisor's interns, including out-of-scope ones; supervisors, companies, company-records and HTE MOA/status/screening routes are unscoped; any coordinator can look up any student's email and message them; announcements unscoped.~~ | `extensions.ts:1426-1447`, `messages.ts:101,190` *verified*; `server.ts:6852`, `extensions.ts:1327,1847`, `htes.ts:96-291` | B: permission matrix as data, scope enforced in one query layer; IDOR test per route |
| F-06 | **Fixed 2026-12-07 (Plan B `ddfa3f5`, `4760e3f`, `1e866d1`; tests `scope.test.cjs`, `homes.test.cjs`).** One resolver from live role grants; no grant is nothing (a coordinator without one is refused, a Director without one sees no intern). ~~**Scope fails open:** a coordinator with no `coordinator_scopes` rows sees every student.~~ | `coordinatorScope.ts:52` *verified* | B: explicit "campus-wide" scope; empty = nothing |
| F-07 | **Fixed 2026-12-07 (Plan B `fc85d3d`, `897b59b`, `9479629`, `43ca384`, `1e866d1`, `4806d2b`; tests `scope-lint.test.cjs`, `idor.test.cjs`, `homes.test.cjs`).** Every staff route resolves the scope before its handler; query helpers throw outside a scope in tests; CI `check:scope` fails an unscoped student query, and its unscoped allowlist is empty; each `// scope:` comment that stands in for a helper the lint cannot see names the check it relies on, and is pinned by a test. *Limit:* the lint reads handler text (a heuristic): a `// scope:` comment is trusted, not proven (review found one that was wrong, the requirement writes, fixed in `4806d2b`); the 290 unmapped routes are a permission-map gap, not a scope gap. ~~**Scope is opt-in per route** (`SCOPED_RECORDS` / `PERSON_ROUTES` maps); any new route is unscoped by default.~~ | `coordinatorScope.ts:82-106` | B/C: scope applied by the query builder, not remembered per route |
| F-08 | **Fixed 2026-12-07 (Plan B `6e3f622`, `307efb3`, `282fb59`, `500bbec`, `8c57b8b`; tests `departments.test.cjs`, `deployments.test.cjs`, e2e `deployment-department.spec.ts`).** Branches, departments and deployments with dates, hours, status and supervisor history; every placement write goes through `placementService`. *Minor left:* `deployments.term_id` is not updated when a trainee changes term. ~~**No deployment record, no department, no history.** Placement is `students.company_id/supervisor_id` updated in place; `supervisors.department` is free text; reassignment leaves only audit rows.~~ | M/001:28, `extensions.ts:1442` | B1: `departments`, `deployments` (with department FK, dates, hours), history |
| F-09 | **Fixed 2026-12-07 (Plan B `c78e367`, `4760e3f`, `9d1ad55`; tests `instructors.test.cjs`, e2e `instructor.spec.ts`, `role-homes.spec.ts`).** Instructor grants, sections, home and role switch. The coordinator's instructor list is paged (at most 100, with a total) and read in two queries, not one per instructor and section (final review I3). *To confirm with the user:* the provisional meanings of "Needs follow-up" (at risk) and "Pending review". ~~**No Subject Instructor role** (decision D-04), though 11 forms name the SI as an actor.~~ | `server.ts:1079` | B |
| F-10 | **Fixed 2026-12-07 (Plan B `242ebbe`, `f99a34d`; tests `org.test.cjs`, `migrations.test.cjs`).** `campuses` table; colleges, programs, students and companies carry a campus; program codes unique per campus. The Director's multi-campus UI is a non-goal (model only). ~~**No campus dimension.** Campus exists only as `institution_profile.campus_name` and inside staff ID strings; program codes are unique system-wide and would collide across campuses.~~ | M/068:28, M/037:63 | B (campus FK everywhere now; UI later) |
| F-11 | **Open after Plan A (2026-12-08).** Plan A versioned and backed up the form *templates* only. Signed MOAs were not in its tasks, and a new MOA upload still deletes the previous file (`routes/htes.ts:264`). **Uploading a new MOA deletes the old file**: no archive of signed agreements. | `htes.ts:260` *verified* | A (document versions + backup), still to do |
| F-12 | **Fixed 2026-12-08 (Plan D `2061e87`, migration 103; tests `ops.test.cjs`).** `audit_log` carries a serialized SHA-256 hash chain (`prev_hash`, `row_hash`) verified by `GET /api/admin/audit/verify`, and trigger `audit_log_no_change` blocks `UPDATE` and `DELETE` with no bypass. ~~**Audit log not enforced append-only** (no trigger / REVOKE).~~ | M/103, `services/audit.ts` | done |
| F-13 | **Fixed 2026-12-03 (foundation `6be6255`, `e1b2e69`).** Pool max 20 (`PG_POOL_MAX`), idle 30 s, connect 5 s, statement 15 s, query 20 s; HTTP request 300 s (slow phone uploads), headers 60 s, keep-alive 65 s. **Remote TLS is verified only when `PG_CA_CERT` is set**: set it on Railway (go-live step). | `services/db.ts`, `services/httpTimeouts.ts` | done; env var to set |
| F-14 | **Fixed 2026-12-09 (Plan C `658628d`, `44fbaa7`; tests `filters.test.cjs`).** Unified `/api/q/:registry` enforces server pagination (`size <= 100`) and silent `LIMIT 300/500/1000/3000/2000` caps removed from discrepancies, documents, supervisor attendance, absences, appeals, site visits, clearance, and grade sheets. ~~**Unbounded list endpoints** (~20), e.g. `/api/coordinator/monitoring`, `/performance`, `/report`, `/company-records`, `/api/admin/accounts`, `/api/supervisor/:id/interns`.~~ | `routes/query.ts`, `server.ts` | done |
| F-15 | **Fixed 2026-12-08 (Plan D `494bad1`, `53508c3`, migrations 105–106; tests `ops.test.cjs`).** RFC 6238 TOTP MFA + 10 one-time recovery codes + per-token `sessions` + optional CIDR IP allow-list for IT Admin and OJT Director; read-only "View as" impersonation (15-min expiry, scope-checked, banner, every request audited, admin refused 403 per D-21). ~~**No MFA for admins or the Director**; no impersonation (needed for support, with audit).~~ | `ops/mfa.ts`, `ops/sessions.ts`, `ops/impersonation.ts` | done |
| F-16 | **Fixed 2026-12-08 (Plan A `51a58d7`..`5041517`, `9936f49`; tests `templates-pinning.test.cjs`, e2e `forms.spec.ts`).** The database pins every submission table (8 tables, by trigger) to the version in force when the row is made. The app fills, prints and logs (`form_outputs` with version and sha256) with the pinned version, and a superseded version is accepted from the app for 30 days. *Limits:* a row started before its form's first publish keeps no pin and uses the built-in layout for its whole life. An uploaded scan is pinned to the version in force at upload, not the paper it shows. ~~**Submissions are not pinned to a template version** (in-flight safety).~~ | sweep A | A5 |
| F-17 | **Partly fixed 2026-12-08 (Plan A `e203b7e`..`e18e747`; tests `templates.test.cjs`, e2e `forms.spec.ts`).** The converted templates (FM-01, 03, 13, 15, 17, 19) carry `{{deployment.required_hours}}` in place of 486 or 400, and the filled FM-17 prints the trainee's own required hours. *Remains:* the Director's answer on hours per program (Q-05). The 14 unconverted seed files keep their printed text until a converted version is uploaded, and none of them is in force before the Director approves it. **Required hours conflict in the official forms** (486 / 400 / 600). The app correctly uses per-program hours, but forms that print a number would be wrong. | `01-process-requirements.md` PR-070 | A (placeholders) + Director Q-05 |

### Minor (owner: dev team unless noted)

| ID | Finding | Evidence |
|---|---|---|
| F-20 | **Fixed 2026-12-08 (Plan D `3bf9fcc`, migration 104; tests `ops.test.cjs`).** `feature_flags` table with `read_only` mode (writes answer 503 + `retryAfter`, reads stay up, `/api/admin/flags` stays writable) and per-module kill switches (`kill.timein`, `journals`, `uploads`, `announcements`, `templates`, `imports`), plus `Controls.tsx` and `maintenance.html`. ~~Maintenance mode is a banner only; nothing enforces read-only; no feature flags / kill switches.~~ | `ops/flags.ts`, `middleware/readOnly.ts` |
| F-21 | **Fixed 2026-12-08 (Plan D `18632c6`, migration 108; tests `ops.test.cjs`).** Server-side CSV/XLSX bulk import up to 5 MB / 5,000 rows (`POST /api/imports`) with dry run, idempotency-key replay, caller-scope validation, pg-boss `imports.commit` job, and batch undo refusing when created rows have dependent records (Review Focus #5). ~~Bulk import capped at 200 rows, JSON only, no batch undo.~~ | `ops/imports.ts`, `routes/imports.ts` |
| F-22 | **Fixed 2026-12-08 (Plan D `f2dde4b`, migration 107; tests `ops.test.cjs`).** Structured pino JSON logging + `x-request-id` correlation IDs; foundation error handler groups server errors by fingerprint (`route + class + top frame`) with distinct hashed affected accounts, release SHA, sample req ID, >20/10m 1/h admin alert email, `GET /api/admin/errors`, extended `/api/health/ready`, `Errors.tsx`, `ReportProblem.tsx`, and SW error capture. ~~Logging is `console.error` only; no correlation IDs; no error grouping dashboard (the problems log exists).~~ | `ops/problems.ts`, `pages/admin/Errors.tsx` |
| F-23 | **Fixed 2026-12-08 (Plan D `99eae6b`, migration 104; tests `ops.test.cjs`).** Shared Postgres `rate_counters` (`UNLOGGED`) backs login, API (600/min), and upload (60/h) limits across API replicas (verified with two processes), plus `concurrency(50)` peak-day load-shedding guard. ~~Rate limits are per feature and in memory (reset on restart, not shared across instances).~~ | `ops/limits.ts` |
| F-24 | **Fixed 2026-12-09 (Plan E `96fb636`, `d7d5ffb`, migration 114; tests `offline-reports.test.cjs`, e2e `offline-reports.spec.ts`).** Daily reports (`POST /api/offline/daily-report`) and weekly reports (`POST /api/offline/weekly-report`) queue offline in IndexedDB (`offlineReportQueue.ts`) with idempotency replay, `QuotaExceededError` text preservation, 409 conflict side-by-side merge UI (`QueueStatus.tsx`), and safe SW update deferral (`dirtyForms.ts`, `serviceWorker.ts`). ~~Journals are drafts-only offline; no offline DTR submission. Time-in queue is good.~~ | `offlineReportQueue.ts`, `routes/offlineReports.ts` |
| F-25 | **Fixed 2026-12-08 (Plan D `7b75947`; tests `ops.test.cjs`).** Coordinator password reset rejects caller-supplied passwords (`400`) and issues a system-generated 12-char OTP via `accounts.send_otp` email job (outside daily budget) or audited print-once slip (`password_slip_printed`), forcing password change in every environment while keeping demo seed accounts usable. ~~Coordinator sets the new password for a student/supervisor (knows it); `must_change_password` only enforced when `NODE_ENV=production`.~~ | `ops/otp.ts`, `extensions.ts` |
| F-26 | **Fixed 2026-12-09 (Plan C `2d542f7`; tests `filters.test.cjs`).** `build.ts` escapes `%`, `_`, and `\` in `ILIKE ... ESCAPE '\'` and binds all values as parameters; verified with literal wildcard & injection tests. ~~Search `q` not escaped for `%`/`_`.~~ | `filters/build.ts` |
| F-27 | **Fixed 2026-12-09 (Plan C `a489b4b`, `44fbaa7`; tests `filters.test.cjs`).** `director/Reports.tsx` exports CSV & XLSX via `/api/q/trainees/export` with the chosen college filter (`useChosenCollege`). ~~Director CSV exports ignore the chosen college.~~ | `director/Reports.tsx`, `filters/export.ts` |
| F-28 | **Fixed for template uploads 2026-12-08 (Plan A `3d06177`..`aade25b`; tests `templates-guard.test.cjs`, e2e `templates-drill.spec.ts`).** `templates/guard.ts` reads the zip and its XML strictly. It refuses macros, OLE, ActiveX, outside links and templates, altChunk, DTDs, scripts in pictures, size and zip-bomb limits, and path tricks. The 18 harmful samples were refused through the upload screen (`evidence/A/drill.md`). The virus scan hook is off until ClamAV exists (D-05), and fails closed when on. Trainee `.docx` uploads still have only the ZIP check, which this finding calls fine for today. ~~`.docx` uploads are checked only as ZIP (PK header); no macro/OLE/external-link check. Fine for trainee uploads today; **must be strict for template upload** (A3).~~ | `server.ts:1826-1878` |
| F-29 | `check:route-tests` checks that a route's path is named in a test, not its method or behaviour. | `check-route-tests.ts` |
| F-30 | `server.ts` is 10,982 lines and `api.test.cjs` 15,810 lines: parallel workstreams will conflict there. Phase 3 adds new code in route/service modules and new test files. | `wc -l` |
| F-31 | Psychological test (FM-01 note) not in the requirements pack. Owner: Director (Q-07). | M/078 |
| F-32 | **Partly fixed 2026-12-07 (Plan B `6e3f622`, `f84b21a`, `c5ae045`, `9d1ad55`; tests `profiles.test.cjs`, e2e `supervisor-profile.spec.ts`, `role-homes.spec.ts`).** Supervisor: employee ID, position, signing authority, capacity, e-signature, valid ID check, privacy consent, verification status, completeness meter (also on the supervisor's home); companies: accreditation, municipality, branches, department slots. *Remains:* the designation letter and valid ID are recorded as a reference and date, not uploaded; privacy consent shows a banner but does not block a supervisor; capacity is stored but nothing warns above it; the new company fields are not on the read-only company page. ~~Supervisor profile lacks employee ID, signing authority, PRC licence, capacity, e-signature, valid ID, privacy consent, verification status; companies lack accreditation status, branch, slots per department, municipality.~~ | sweep §4 |

---

## Inventories

### Roles today

| Role | Table | Login | Scope today |
|---|---|---|---|
| Student | `students` | email or student ID | own records (inline checks) |
| Supervisor | `supervisors` | email | `students.supervisor_id = me` (inline) |
| Coordinator | `coordinators` + `coordinator_scopes` | email | colleges/programs if rows exist; **else everything** |
| Director | `directors` | email | whole system |
| System admin | `system_admins` | email | operational; refused student content (`admin.ts:36`) |
| Instructor | — | — | — |

JWT HS256, 12 h, revocation list + `auth_version`; lockout 5 tries / 15 min per account; no MFA.

### Data model (core)

```mermaid
erDiagram
  colleges ||--o{ programs : has
  programs ||--o{ majors : has
  programs ||--o{ blocks : has
  terms ||--o{ blocks : in
  programs ||--o{ students : enrolls
  blocks ||--o{ students : sections
  terms ||--o{ students : term
  companies ||--o{ students : "placed at (in place, no history)"
  supervisors ||--o{ students : supervises
  companies ||--o{ supervisors : employs
  companies ||--o{ company_programs : accepts
  coordinators ||--o{ coordinator_scopes : scoped_to
  students ||--o{ attendance : logs
  students ||--o{ final_evaluations : rated
  supervisors { text department "free text" }
  companies { date moa_start; date moa_expiry; int slots; numeric latitude }
```

Missing for the master prompt: `campuses`, `departments`, `branches`, `deployments` (+ history), `instructors` / `instructor_sections`, `form_templates` / `form_template_versions`.

### Filters today

The full table (35 screens) is in `evidence/filter-inventory.md`. Summary: one shared FilterBar (6 dimensions, URL-synced, saved views) used on 8 coordinator screens; everything else is screen-specific and mostly browser-side.

### PWA

Present: manifest per role with maskable icons and shortcuts, Workbox service worker with versioned caches, update toast, offline page, kill switch, push, IndexedDB time-in queue with idempotency and backoff. Missing: offline journal/DTR submission (drafts only), Background Sync (deliberately not used).

### Admin and ops

Present: health and readiness, encrypted nightly DB + weekly upload backups, account unlock / end sessions / deactivate, system status, problems log, audit search + CSV, maintenance banner, email/push tests. Partial or missing: see F-12, F-13, F-15, F-20 to F-23.

---

## Not done in Phase 1 (honest list)

- **A hand-driven browser smoke with console and network capture per role** was not done; the Playwright suite (every portal, every role, run below) stands in for it. A Chrome-driven pass is scheduled for Phase 4 together with the UAT scripts.
- No load test yet (Phase 4; thresholds are set in the Phase 2 plan).
- Lighthouse covers 5 screens; Instructor and Template-library screens don't exist yet and the Director/admin homes are not in the runner (add in Phase 4).

## E2E and Lighthouse

**Playwright: 143 / 143 passed, 0 flaky** (13.0 min; `CI=1`, bundled Chromium, fresh DB, TZ=UTC, phone viewport, fake camera). Covers every role's portal, the full trainee lifecycle pieces (time-in with camera and offline voucher, reports, rejections and appeals, clearance, completion decision, final grade, hard copies, overtime, monitoring plan, semesters), the Director and admin portals, and axe checks. Log: `evidence/baseline/e2e-playwright.log`.

**Lighthouse (mobile, one run per page)**: `evidence/baseline/lighthouse/summary.md`

| Page | Perf | A11y | BP | LCP | TBT | CLS |
|---|---|---|---|---|---|---|
| Landing | **84** | 100 | 100 | 0.9 s | **640 ms** | 0.001 |
| Trainee sign-in | 98 | 100 | 96 | 1.6 s | 170 ms | 0 |
| Student: Today | 92 | 100 | 96 | 2.3 s | 290 ms | 0 |
| Supervisor: Review | **88** | 100 | 96 | 2.0 s | 260 ms | **0.15** |
| Coordinator: Dashboard | 93 | 99 | 96 | 1.8 s | 260 ms | 0.072 |

"Enable text compression" is an artefact of the local `vite preview` server (production is served compressed by Vercel) and is not a finding.

Additional findings from this run:

| ID | Sev. | Finding |
|---|---|---|
| F-33 | Minor | **Fixed 2026-12-09 (Plan E Task 6).** Reserved vertical skeleton space (`min-h-[320px]`) on Supervisor Review (`dashboardsp.tsx`), isolated staff portal bundles via `manualChunks` in `vite.config.ts`, and moved `WhatsNewBanner` to a non-shifting floating overlay. ~~Supervisor Review has CLS 0.15 (budget ≤ 0.1) and perf 88 (target ≥ 90).~~ |
| F-34 | Minor | Landing page perf 84: 640 ms total blocking time. |
| F-35 | Minor | "Browser errors were logged to the console" on 4 of 5 audited screens: to be identified (likely failed requests in the test setup, possibly real). |
| F-36 | Minor | Coordinator Dashboard: "ARIA roles on incompatible elements" (a11y 99). |
| F-37 | Minor | **Tests that depend on the clock.** `e2e/tests/pictures.spec.ts` `freshStudent()` times in at "now − 60 min"; between 00:00 and 01:00 Manila (16:00–17:00 UTC, when CI could run) that is yesterday, so 3 journeys fail (seen 2026-12-03 00:13 Manila, `evidence/foundation-midnight-run/playwright.log`); an API time-in test answered `TOO_EARLY` in the same hour. Fix: create the time-in at a fixed Manila time of the test's own day. Owner: the next plan that touches e2e (B Task 6). |

---

## Fix plan (order)

1. **Now (no design needed):** correct the 7 form revision constants (F-01 quick win); error handler 500 + generic message (F-04); pool limits and timeouts (F-13). Small, separately reviewable commits.
2. **Workstream B first** (roles, campus, departments, deployments, permission matrix): every other workstream depends on scope being right. Fixes F-05 to F-10.
3. **Workstream C** (unified filter engine) on top of B's scope layer. Fixes F-02, F-03, F-14, F-27.
4. **Workstream A** (form templates) in parallel with C: it touches different tables. Fixes F-01, F-11, F-16, F-17, F-28.
5. **Workstream D** (admin power tools): F-12, F-15, F-20 to F-23.
6. **Workstream E** (PWA): F-24 and Lighthouse targets.
