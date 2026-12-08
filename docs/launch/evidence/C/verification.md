# Plan C — Unified Filter Engine & Audience Builder Verification Evidence

Date: 2026-12-09
Branch: `ui-redesign`
Plan: `docs/launch/03-plans/C-unified-filters.md`
Spec: `docs/launch/02-design/C-unified-filters.md`

## Deliverables & Commits

| Task | Scope | Commit | Verification |
|---|---|---|---|
| Task 1 | `110_filter_indexes.sql` (`pg_trgm` + B-tree/composite indexes), `111_trainee_facts.sql` (`trainee_facts` MV + unique/composite indexes), `facts.refresh` pg-boss job (every 5 min, `policy: "short"`), `support_*` thresholds in `ojtSettings.ts` | `0a658a3` | `filters.test.cjs` + `migrations.test.cjs` 6/6 pass; `EXPLAIN` confirms index scan on 3,000 rows |
| Task 2 | `registry.ts`, `parse.ts`, `build.ts`, 10 domain registries (`trainees`, `supervisors`, `companies`, `documents`, `attendance`, `journals`, `evaluations`, `concerns`, `site_visits`, `audit`) | `2d542f7` | Review Focus #1 (literal `%`, `_`, `'`, SQL injection, 5,000-char rejection) + 25 randomized scope & monotonicity property tests pass |
| Task 3 | `routes/query.ts`: `GET /api/q/:registry`, `/count`, scoped `/options`, role permissions, admin 403 on trainee registries / 200 on audit, page size <= 100 | `658628d` | `filters.test.cjs` + `check:scope` green |
| Task 4 | `filters/export.ts`: unpaged CSV & XLSX exports running `buildQuery`, `describeSpec` header line, 1 h owner-only private-store download, audited `export`, Director chosen-college parity (F-27) | `a489b4b` | Export parity & scope isolation tests pass |
| Task 5 | `112_filter_views_segments.sql`, `filters/views.ts` (`annotateStaleSpec`, `evaluateSavedView`, `freezeSnapshotIds`), `GET/POST/PUT/DELETE /api/filter-views`, `GET /api/filter-views/:id/apply` | `3694d1e` | Shared view re-scoping, snapshot scope intersection, stale clause annotation (`stale: true`, not 400) verified |
| Task 6 | `useQueryFilter.ts`, `FilterPanel.tsx`, `FilterSheet.tsx`, `FilterChipsRow.tsx`, `e2e/tests/filters.spec.ts` | `705b211` | URL `?f=` base64url sync, scoped options, offline `savedFetch` banner + disabled exports, accessible phone bottom sheet (>=44 px, keyboard trap); `tsc -b` + `vite build` + `eslint` 0 errors |
| Task 7 | `113_announcement_audience.sql`, `routes/announcements.ts` (C5 presets, `/preview`, `POST /api/announcements` with typed `confirmCount` > 50 guard & frozen `announcement_recipients`, `/unread`, `announcement.send` job), F-02 drift fix in `extensions.ts` & `supervisorDesk.ts`, upgraded `Announcements.tsx` | `e747bf9` | `announcements.test.cjs` 4/4 pass + `migrations.test.cjs` 3/3 pass (full `113 -> 093 -> 113` rollback) |
| Task 8 | Removed silent `LIMIT 300/500/1000/3000/2000` caps (F-14), wired `director/Reports.tsx` to `/api/q/trainees/export` CSV+XLSX respecting chosen college (F-27), added C3/C4 `presets.ts`, migrated `instructor/Trainees.tsx` to `FilterPanel` | `44fbaa7`, `a49baa3` | `eslint` + `tsc -b` + `check:scope` (452 routes) green |
| Task 9 | `e2e/load/filters.js` (50 VUs, 20 representative specs, p95 < 300 ms budget), audit closures for F-02, F-03, F-14, F-26, F-27 | HEAD | Full local filter + announcement + migration suite + frontend build/lint verified |

## Audit Findings Closed
- **F-02**: Announcement audience builder built on unified filter engine (`trainees`/`supervisors` registries), scoped via `currentScope()`, previewed before send with typed `confirmCount` guard when > 50, and frozen into `announcement_recipients` so later joiners never see old announcements.
- **F-03**: Unified server-side filter engine (`/api/q/:registry`, `/count`, `/options`, `/export`), `trainee_facts` MV with all C2 dimensions, scoped option lists, CSV + XLSX exports, saved dynamic/snapshot views, and `<FilterPanel>` + `useQueryFilter`.
- **F-14**: Silent hard `LIMIT` caps (`300`, `500`, `1000`, `3000`, `2000`) removed from discrepancies, documents, supervisor attendance, absences, appeals, site visits, clearance, and grade sheets; server pagination enforced via `/api/q/:registry` (`size <= 100`).
- **F-26**: Literal `%`, `_`, and `\` escaped in `build.ts` (`ILIKE ... ESCAPE '\'`) and verified against injection strings in `filters.test.cjs`.
- **F-27**: Director reports (`director/Reports.tsx`) now export CSV and XLSX via `/api/q/trainees/export` using the chosen college filter.
