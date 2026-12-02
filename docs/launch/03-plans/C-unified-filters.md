# Workstream C Implementation Plan: unified filter engine

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One registry-driven, server-side, scope-safe filter engine and one React filter panel used by every list, export and audience in every portal, including the Director's announcement audience builder.

**Architecture:** `backend/src/filters/` holds the registry, parser and SQL builder; every query ANDs `traineeScopeSql` from B. A `trainee_facts` materialised view (refreshed by pg-boss) carries the computed dimensions. The frontend gets `<FilterPanel>` + `useQueryFilter()` that replace FilterBar and every screen-specific filter; the 35 screens in `docs/launch/evidence/filter-inventory.md` migrate one by one.

**Tech Stack:** Postgres 18 (`pg_trgm`), Express 5, React 19, exceljs (streaming XLSX), fast-check, k6.

**Spec:** `docs/launch/02-design/C-unified-filters.md`; decision D-13; audit F-02, F-03, F-14, F-26, F-27.

## Global Constraints

- Plans Foundation and B (Tasks 1–8) merged first.
- No list filters in the browser over a capped server list; no route keeps a hard `LIMIT n` that the UI filters within.
- Page size ≤ 100; unknown filter keys → 400; values only as bind parameters.
- Options lists only show values present in the caller's scope.
- Trainee-visible wording: "Needs support", never "at risk" / "failing".
- No blinking "Live · updated" indicator anywhere (user preference); analytics may show a plain "as of" time.
- p95 < 300 ms at 12k trainees for `/api/q/trainees` (measured, `docs/launch/02-design/README.md` thresholds).
- Phone filter UI: bottom sheet, targets ≥ 44 px (existing FilterChips rule), keyboard-operable, axe clean.
- Migrations 108 (`pg_trgm`, indexes), 109 (`trainee_facts`), 110 (audience freeze + filter_views columns), each with a down file.

## Review Focus

1. A filter value containing `%`, `_`, `'` or a 5,000-character string must match literally and not error → Task 2 test.
2. A saved preset that names a department later deleted must load with that chip marked "no longer exists", not 400 the whole screen → Task 5 test.
3. A trainee who changes company between "preview" and "send" of an announcement: the frozen list is the one previewed, and the confirmation shows if the count changed → Task 7 test.
4. A coordinator opens a shared preset created by a coordinator with wider scope: results are re-scoped to the viewer, never the author → Task 5 test.
5. Offline: the cached result banner must name the time of the cached data, and sending/exporting is disabled → Task 6 E2E.

---

### Carried from the foundation review (do in Task 1, whichever of A or C starts first)

- `withStatementTimeout` (`backend/src/services/db.ts`) is still capped by the pool's driver `query_timeout` (20 s): pass a per-query `query_timeout` of `ms + 5000` inside it, and on a failed ROLLBACK release the client with the error (`client.release(err)`). Test: a `pg_sleep(21)` inside `withStatementTimeout(pool, 30000, …)` succeeds.
- `tryEnqueue` must throw on programmer errors (a `singletonKey` on a `standard` queue, an unknown queue) and only swallow runtime send failures: move the policy check before its `try`.
- `facts.refresh` needs policy `"short"` for its `singletonKey: 'facts'` to de-duplicate (`registerWorker(..., { policy: "short" })`).

### Task 1: `trainee_facts` and indexes (108, 109)

**Files:**
- Create: `backend/migrations/108_filter_indexes.sql`, `109_trainee_facts.sql` (+downs), `backend/src/filters/facts.ts`, `backend/test/filters.test.cjs`, `backend/test/fixtures/scale.cjs`
- Modify: `backend/src/jobs/registry.ts` (job `facts.refresh`, every 5 min and after placement/attendance/document/evaluation writes via `enqueue('facts.refresh', {}, {singletonKey:'facts'})`)

**Interfaces:**
- View columns exactly: `student_id, name, email, campus_id, college_id, program_id, year_level, block_id, term_id, academic_year, semester, instructor_ids int[], subject_codes text[], company_id, branch_id, department_id, supervisor_id, municipality, deployment_status, work_arrangement, required_hours, hours_rendered, hours_remaining, hours_band ('0-25'|'25-50'|'50-75'|'75-99'|'100'), pace_delta_pct, last_activity_at, missing_dtr_streak, weeks_without_journal, docs_missing, docs_pending, docs_rejected, evaluation_status ('none'|'pending'|'done'), evaluation_score numeric, needs_support boolean, refreshed_at`. `needs_support` uses thresholds from `ojt_settings` keys `support_pace_pct` (default -15), `support_dtr_streak` (3), `support_journal_weeks` (2), `support_inactive_days` (7), `support_eval_score` (75).
- `refreshFacts(pool): Promise<void>` (`REFRESH MATERIALIZED VIEW CONCURRENTLY`).
- [ ] **Step 1: Failing tests** `facts match the source tables for the org fixture` (hours_rendered equals the attendance sum per trainee; band boundaries 25/50/75/100 exact: 25% → '25-50', 99.9% → '75-99', 100% → '100'), `needs_support follows the thresholds`, `refresh runs as a job`.
- [ ] **Step 2–4:** Implement, run, PASS; `EXPLAIN` of a 3-filter query uses indexes (assert no `Seq Scan on trainee_facts` with 12k rows from `scale.cjs`).
- [ ] **Step 5:** Commit `A per-trainee fact view for filtering`.

### Task 2: Registry, parser and SQL builder

**Files:**
- Create: `backend/src/filters/registry.ts`, `backend/src/filters/parse.ts`, `backend/src/filters/build.ts`, `backend/src/filters/registries/*.ts` (trainees, supervisors, companies, documents, attendance, journals, evaluations, concerns, site_visits, audit)
- Test: `backend/test/filters.test.cjs`

**Interfaces:**
- `type Clause = { dim: string; op: 'in'|'notIn'|'between'|'isEmpty'|'notEmpty'|'eq'|'text'; values?: unknown[]; from?: string|number; to?: string|number }`
- `type FilterSpec = { all: Clause[]; any: Clause[][]; not: Clause[] }` (any = AND of OR-groups, one level)
- `defineRegistry({ name, from: string /* SQL FROM incl. joins */, scope: (scope, offset) => {sql, values}, dimensions: Record<string, Dimension>, sorts: Record<string, string>, defaultSort })`
- `parseFilter(registry, raw: string|undefined): FilterSpec` → throws `BadFilter` (400) on unknown dim/op, wrong value type, > 50 clauses, text > 200 chars.
- `buildQuery(registry, spec, scope, {sort, page, size}): { sql, countSql, values }` — WHERE = scope AND all AND (each any-group OR'd) AND NOT(not); text uses `ILIKE` with `%`/`_` escaped **and** `similarity() > 0.3` for typo tolerance.
- [ ] **Step 1: Failing tests** table-driven per dimension on the org fixture (expected id sets written in the test), plus `unknown key → 400`, `injection strings stay literal`, `% and _ match literally`, `5,000-char value → 400`.
- [ ] **Step 2: Property tests (fast-check):** random specs → result ⊆ scope; adding an `all` clause never grows the set; `count` equals rows across all pages; LN coordinator never receives an AL trainee for any spec.
- [ ] **Step 3–4:** Implement; run → PASS.
- [ ] **Step 5:** Commit `Filter registry, parser and scope-safe SQL builder`.

### Task 3: Query API and scoped options

**Files:**
- Create: `backend/src/routes/query.ts`
- Test: `backend/test/filters.test.cjs`

**Interfaces:**
- `GET /api/q/:registry?f=&sort=&page=&size=` → `{rows, total, page, size, asOf}`; `GET /api/q/:registry/count?f=` → `{total}`; `GET /api/q/:registry/options?dim=&f=` → `{values:[{id,label,count}]}`; permission from B `ROUTE_PERMISSIONS` (`resource` per registry, `read`). `f` is base64url JSON of `FilterSpec`.
- [ ] **Step 1: Failing tests** `options never list out-of-scope values`, `count equals total`, `page size above 100 → 400`, `supervisor registry returns only own trainees`, `admin gets 403 on trainee registries`.
- [ ] **Step 2–4:** Implement, run → PASS.
- [ ] **Step 5:** Commit `One query API for every list`.

### Task 4: Exports on the engine (CSV, XLSX, PDF)

**Files:**
- Create: `backend/src/filters/export.ts`, job `export.run`
- Modify: `routes/query.ts` (`POST /api/q/:registry/export {f, format, columns}` → `{jobId}`; `GET /api/jobs/:id` → `{state, downloadUrl?}`), remove the separate export SQL in `extensions.ts:4332` (`/report`), `programme.ts:198` (ZIP keeps its route but takes `f`), `director/Reports.tsx` CSVs (now `f` with the chosen college)

**Interfaces:** export rows = exactly `buildQuery` rows without paging; header line states the filter in words (reuse `describeFilters` logic server-side as `describeSpec(registry, spec)`); files in the private store, link valid 1 h, audited `export`.
- [ ] **Step 1: Failing tests** `CSV ids equal screen ids for the same f`, `XLSX ids equal screen ids`, `Director export respects the chosen college` (F-27), `export of another scope is impossible`.
- [ ] **Step 2–4:** Implement, run → PASS.
- [ ] **Step 5:** Commit `Exports run the screen's own query`.

### Task 5: Saved presets and segments (110)

**Files:**
- Create: `backend/migrations/110_filter_views_segments.sql` (+down)
- Modify: `backend/src/routes/programme.ts:120` (filter views): columns `registry`, `spec jsonb`, `shared_with ('private'|'campus'|'college')`, `kind ('dynamic'|'snapshot')`, `snapshot_ids text[]`

**Interfaces:** `GET/POST/PUT/DELETE /api/filter-views?registry=`; a shared view is evaluated in the **viewer's** scope; a snapshot stores ids at save and is re-intersected with the viewer's scope on load; stale dimension values come back flagged `stale: true` on that clause.
- [ ] **Step 1: Failing tests** `shared preset is re-scoped to the viewer`, `snapshot ids never widen scope`, `deleted department in a preset is flagged stale, not 400`, existing saved views migrate to `registry='trainees'`.
- [ ] **Step 2–5:** Implement, run, commit `Saved presets and segments on the engine`.

### Task 6: `<FilterPanel>` and `useQueryFilter`

**Files:**
- Create: `my-pwa/src/components/filters/FilterPanel.tsx`, `FilterSheet.tsx` (phone), `FilterChipsRow.tsx`, `my-pwa/src/lib/useQueryFilter.ts`, `e2e/tests/filters.spec.ts`
- Modify: delete `my-pwa/src/pages/coordinator/FilterBar.tsx` and `useStudentFilters.ts` at the end of Task 8

**Interfaces:** `useQueryFilter(registry: string, opts?: {presets?: Preset[]; remember?: boolean}) → { spec, setClause, removeClause, clear, query: {rows,total,loading,asOf,fromCache}, options(dim), page, setPage, sort, setSort }`; URL key `f` (base64url) + `sort` + `page`; `Preset = { id, label, spec, chip?: boolean }`. Offline: `fromCache` true → banner "Showing saved results from <time>"; export/send buttons disabled.
- [ ] **Step 1: Failing E2E** `filter survives refresh via the URL`, `phone bottom sheet: open, choose, apply with keyboard only`, `offline shows saved results with their time and disables export`, axe on open sheet.
- [ ] **Step 2–4:** Implement (load `frontend-design` skill; PSU palette), run `CI=1` → PASS.
- [ ] **Step 5:** Commit `One filter panel for every list`.

### Task 7: Announcement audience builder (C5)

**Files:**
- Modify: `backend/src/routes/extensions.ts:1231-1300` and `:1708-1722` (announcements create/list/read) → new `backend/src/routes/announcements.ts`; `my-pwa/src/pages/coordinator/Announcements.tsx`; migration 110 adds `announcement_recipients(announcement_id, recipient_kind, recipient_id)` and `announcements.spec jsonb`, `scheduled_for`, `channels text[]`
- Test: `backend/test/announcements.test.cjs`, `e2e/tests/announcements.spec.ts`

**Interfaces:** `POST /api/announcements/preview {registry:'trainees'|'supervisors', spec}` → `{total, sample:[{id,name}] (first 50), previewToken}`; `POST /api/announcements {previewToken, title, body, channels:['inapp','push','email'], scheduledFor?, confirmCount?}` — when `total > 50`, `confirmCount` must equal the previewed total (typed in the UI); recipients frozen into `announcement_recipients`; fan-out job `announcement.send` throttled (D setting `notify_per_minute`, default 300); read receipts from `announcement_reads`; `GET /api/announcements/:id/unread`. Presets for every audience row in design §6 (incl. added ones; "by sex/religion" not offered).
- [ ] **Step 1: Failing tests** one per C5 audience resolving to the exact fixture set (specific trainee; department of an agency; whole agency; program BSIT; college; all deployed; needs support; not deployed; recently deployed ≤14 d; near completion ≥90%; completed; dropped/terminated/on leave; pending requirements; by supervisor; expiring MOA ≤60 d; work arrangement; municipality; term/section; instructor; supervisors owing evaluations; supervisors with incomplete profiles; custom + exclusion "BSIT at Company X except completed"), plus `frozen list unchanged after a new trainee joins`, `confirmCount mismatch → 409`, `scope never exceeded`, `a later joiner does not see an old announcement` (F-02 drift).
- [ ] **Step 2–4:** Implement backend then UI (preview count + expandable list, typed count for > 50, schedule), run API + E2E → PASS.
- [ ] **Step 5:** Commit `Announcements reach exactly the audience previewed`.

### Task 8: Migrate every screen

**Files:** every screen row in `docs/launch/evidence/filter-inventory.md`, in this order: (1) Monitoring flags, Documents, Supervisor attendance, Evaluations, Clearance (remove LIMIT 300/500/3000/200/2000 caps; show totals); (2) Complaints, Supervisors, Companies, Appeals, AbsenceList, Director Overview/Programs/Students/Approvals; (3) Student performance, Analytics, Programs, Agency choices, Site visits, Final grade, Admin accounts, both Audit pages; (4) Supervisor Interns/Review/Documents/Journals/Tasks; (5) Trainee Daily log, Tasks, Album, Schedule; (6) Instructor presets (C3) and Coordinator per-feature presets (C4 table).

**Interfaces:** each screen: `const f = useQueryFilter('<registry>', {presets})`; its old filter state, chips and `usePagination` over fetched lists are deleted; its backend list route either becomes a registry or is deleted in favour of `/api/q/...`. `PAGED_LISTS` in `server.ts:466-470` and `listQuery.ts` are deleted when the last user goes.
- [ ] One commit per group (6 commits), each with: an E2E per screen `filters stay in the URL and match the server count`; the full API suite green; the screen's old code removed (grep for its old filter state names returns nothing).
- [ ] After group 6: delete `FilterBar.tsx`, `useStudentFilters.ts`, `listQuery.ts`; `check-scope` and route checks green.

### Task 9: Performance and verification

- [ ] k6 script `e2e/load/filters.js`: 12k-trainee seed from `scale.cjs`, 50 VUs, random valid specs from a fixed list of 20, threshold `http_req_duration{p(95)}<300`. Save output + `EXPLAIN ANALYZE` of the 20 specs to `docs/launch/evidence/C/`.
- [ ] Fresh DB, UTC: full API suite, property tests (1,000 runs), Playwright `CI=1`, Lighthouse on Students and Supervisor attendance. Request code review. Update audit F-02, F-03, F-14, F-26, F-27.
