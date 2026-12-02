# Filter, search and sort inventory (Phase 1, 2026-12-02, commit f5e29ad)

Read-only code sweep. **FE** = `my-pwa/src/`, **BE** = `backend/src/`. Srv/Cli = filtered on the server or in the browser. Caps marked *verified* were checked by hand.

## Shared pieces today
- **FilterBar + useStudentFilters** (FE `pages/coordinator/FilterBar.tsx:66`, `useStudentFilters.ts:193`): term, college, program, block, company, supervisor; URL + sessionStorage; `describeFilters` labels exports. Used by Dashboard, Students, Monitoring, Documents, Evaluations, Clearance, Analytics, Audit.
- **SavedViews** (FE `SavedViews.tsx`, BE `routes/programme.ts:120`): named filter sets per coordinator.
- **studentScope.ts** (BE `services/studentScope.ts:61,105,140`): the same six parameters plus the coordinator scope.
- **listQuery.ts** (BE `services/listQuery.ts`): optional limit/offset/q/status/from/to, max 200, only for `PAGED_LISTS` (`server.ts:466-470`).
- UI: FilterChips, SearchField, SummaryTiles, DateRangeFilter, PhoneFilters, Segmented; `usePagination` (browser) vs `serverPagination` (Students, Complaints, both Audit pages).

## Per screen

| Portal | Screen | Filters / sorts | Srv/Cli | Paged | URL | Gaps |
|---|---|---|---|---|---|---|
| Coord | Students | search, status tiles, sort, FilterBar | Srv | Srv 20 | FilterBar | `q` not escaped; unbounded if unpaged |
| Coord | Monitoring | attention/risk chips, search, dates, FilterBar | mixed | Cli | partly | flagged logs from `/discrepancies` **LIMIT 300** *verified*, intersected in browser |
| Coord | AbsenceList | search | Cli | Cli 10 | no | ignores FilterBar; LIMIT 500 |
| Coord | Documents | search, incomplete, status, requirement, dates | mostly Cli | Cli | doc_type | **LIMIT 500** *verified* |
| Coord | Evaluations | evaluator type, FilterBar | mixed | Cli | no | LIMIT 200; no score/status filter |
| Coord | Clearance | ready/not ready/cleared, search, FilterBar | mixed | none | no | 2000 cap; `truncated` never shown |
| Coord | Complaints | search, status | Srv | Srv | q | no FilterBar |
| Coord | Supervisors | search | Srv q | Cli | q | unscoped, unbounded, no FilterBar |
| Coord | Companies | search, MOA state, scope tiles | Cli | Cli | no | unbounded; no program/college/location |
| Coord | Student performance | tiles, search, 9 sorts | Cli | Cli | no | unbounded |
| Coord | Analytics | range, grouping, FilterBar | Srv | — | FilterBar | range not in URL |
| Coord | Audit | category, role, person, entity, dates, FilterBar | Srv | Srv | yes | — |
| Coord | Appeals | open/decided | Srv | none | no | LIMIT 500; no FilterBar |
| Coord | Final grade | FilterBar | Srv | none | yes | 2000 cap |
| Coord | Programs, Agency choices, Site visits | term / program / company selects | mixed | no | some | site visits LIMIT 500 |
| Coord | Global search | type-ahead | Srv (scoped) | 5 each | no | — |
| Director | Overview, Programs, Students, Approvals | college rail; status chips; search | mixed | none | college | no program/company/term filter |
| Supervisor | Interns | search, tiles, sort, team, group | Cli | none | view | unbounded; layout switch wipes params |
| Supervisor | Attendance | group, sort, 8 chips, intern, search, dates | Cli | Cli | view | **LIMIT 3000**, older logs dropped |
| Supervisor | Review queue, Documents, Journals, Tasks | tabs, chips, intern, sort | Cli | tasks only | some | documents LIMIT 1000; tasks unbounded |
| Trainee | Daily log, Tasks, Album, Schedule | chips, search, dates | Cli | some | some | tasks unbounded |
| All | Notifications | all/unread | Srv | Srv | no | — |
| Admin | Accounts | search, role | Srv | none | no | unbounded |
| Admin | Audit | group, role, person, dates | Srv | Srv | no | — |

## Announcements and messages
- Audience: all students / all supervisors / both, plus an optional company matched by **free-text name**. No trainee, department, program, college, block, term or status target. **No scope** (*verified*, `extensions.ts:1264-1279`). No preview count. History is global, LIMIT 100.
- Direct messages: one person; a coordinator may write to anyone (*verified*, `messages.ts:101`). Thread list LIMIT 50, no search.

## Exports
Monitoring CSV, Analytics CSV/PDF, Performance CSV/PDF, Clearance CSV, Grade sheet CSV/PDF, Documents ZIP, Audit CSV (10k cap), Director CSVs (**ignore chosen college**), single-record PDFs, trainee DOCX/ICS. **No XLSX export.** Most respect FilterBar and scope; several ignore on-screen search/dates.

## Dimensions vs. master prompt C2
| Dimension | Today |
|---|---|
| Campus | none |
| College, Program, Company, Supervisor | Srv (FilterBar) |
| Year level, Section | only combined as block |
| School year & term | term only (year/semester not separately filterable) |
| Subject | none |
| Branch, Municipality | none (no columns) |
| Department | none (supervisor free text) |
| Deployment status | browser chips on Clearance only |
| Work arrangement | none |
| Hours band / remaining | sort by progress only |
| Last activity | none |
| Document status | browser chips; server only for ZIP |
| Evaluation status / score | evaluator type only |
