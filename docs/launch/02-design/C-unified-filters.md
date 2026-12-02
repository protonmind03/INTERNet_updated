# Design C — Unified filter engine and audience builder

Status: draft for review · 2026-12-02 · Fixes audit F-02, F-03, F-14, F-26, F-27 · Depends on B (scope resolver, departments, deployments) · Decision: D-13

## 1. Why

The Director requires that **all filter features be resolved**. Today there is one good shared filter (FilterBar, six dimensions) used on eight coordinator screens; everything else filters capped lists in the browser, so records silently vanish (discrepancies capped at 300, documents 500, supervisor attendance 3000). The announcement audience builder cannot reach a single trainee, a department, a program, a college or "everyone on OJT", and ignores scope.

## 2. Goals, non-goals, anti-goals

**Goals**
- One engine: a server-side, parameterised, paginated, sortable query builder plus one React filter component, used by every list, export and audience in every portal.
- Scope from B is ANDed onto every query by the engine itself: a filter can only narrow.
- All C2 dimensions; per-portal presets (C3 instructor chips, C4 coordinator features).
- URL-synced state, saved presets (private/shared), dynamic segments vs static snapshots.
- Preview count and recipient list before any bulk action or announcement.
- Exports (CSV, **XLSX**, PDF) run the same query as the screen.
- p95 < 300 ms at 10k trainees on seeded data.
- Mobile bottom-sheet UI, keyboard-operable, WCAG 2.2 AA; "showing cached results" offline.

**Non-goals**
- Arbitrary nested boolean trees (D-13: one level of OR groups is enough).
- Full-text search engine (Postgres `pg_trgm` covers typo tolerance).

**Anti-goals**
- Any list that filters in the browser over a capped server response.
- A filter option list that reveals names outside scope.
- Labels like "at risk" or "failing" shown to trainees (use "Needs support").

## 3. Approaches considered

| Approach | Trade-off | Chosen |
|---|---|---|
| **Grow FilterBar + studentScope into one registry-driven engine over a per-trainee summary view** | Reuses tested code and URL/saved-view behaviour; fast | **Yes (user)** |
| Generic AND/OR query DSL end to end | Most flexible; hard to keep scope-safe; heavy on phones | No |
| Keep per-screen filters, just add server params | Least work; doesn't meet "no ad-hoc filters" | No |

## 4. Architecture

```
React <FilterPanel registry="trainees"> ──URL ?f=…──▶ GET /api/q/trainees?f=…&sort=…&page=…
                                                       │
                                     parseFilter(f) → validate against registry (whitelist)
                                                       │
                                     buildSql(filter) AND traineeScopeSql(scope)   ← B, always
                                                       │
                                     SELECT … FROM trainee_facts tf … LIMIT/OFFSET (keyset for big lists)
```

### 4.1 `trainee_facts` (one row per trainee per term)

A view, materialised and refreshed by the job queue every 5 minutes and on key writes (D-15): campus, college, program, year level, section/block, term, school year, semester, subject (from instructor_sections), instructor, company, branch, department, supervisor, municipality, deployment status, work arrangement, required hours, hours rendered, hours remaining, **hours band** (0–25 / 25–50 / 50–75 / 75–99 / 100), expected-pace delta, last activity at, missing-DTR streak, weeks without journal, documents missing / pending / rejected counts, evaluation status and score, at-risk flags. Indexed on every column used as a filter; `pg_trgm` index on name/student ID/email.

Freshness is shown as "as of 2 min ago" only on the analytics page; lists never show a blinking live indicator (standing user preference).

### 4.2 Registry (whitelist)

```ts
// backend/src/filters/registry.ts
dimension('department', { kind: 'multi', column: 'tf.department_id', options: scopedOptions('departments') })
dimension('hours_band', { kind: 'multi', values: ['0-25','25-50','50-75','75-99','100'] })
dimension('last_activity', { kind: 'dateRange', column: 'tf.last_activity_at' })
dimension('q', { kind: 'text', columns: ['tf.name','tf.student_id','tf.email'], trigram: true })
```

Kinds: `multi` (any-of, with `not` for exclusions), `range`, `dateRange`, `bool`, `isEmpty`, `text`. Filter JSON: `{all:[clause…], any:[[clause…]…], not:[clause…]}`: AND of `all`, AND of each OR group in `any`, AND NOT of `not`. Unknown keys → 400. Values bound as parameters only.

Registries: `trainees`, `supervisors`, `companies`, `documents`, `attendance`, `journals`, `evaluations`, `concerns`, `site_visits`, `audit`. Each declares its base table/view, scope join and dimensions.

### 4.3 Options lists are scoped

`GET /api/q/:registry/options?dim=…` returns only values present in the caller's scope (fixes the FilterBar options leak).

### 4.4 API contract

```
GET  /api/q/:registry?f=<json>&sort=<col:dir>&page=<n>&size=<≤100>   → {rows, total, page, size, asOf}
GET  /api/q/:registry/count?f=…                                       → {total}
GET  /api/q/:registry/options?dim=…&f=…                               → {values:[{id,label,count}]}
POST /api/q/:registry/export {f, format:'csv'|'xlsx'|'pdf', columns}  → job id (pg-boss) → download link
GET/POST/DELETE /api/filter-views  (existing filter_views table, gains registry, shared_with, kind:'dynamic'|'snapshot', snapshot_ids)
```

## 5. Frontend

- `<FilterPanel>`: desktop = filter row with chips; phone = bottom sheet with large targets (≥44 px, existing FilterChips rule), one-handed. Active filters as removable chips; "Clear all".
- `useQueryFilter(registry)`: URL ↔ state (`?f=` compact encoding), saved presets, quick chips.
- Offline: last result cached via `savedFetch`; banner "Showing saved results from <time>"; actions that change data are disabled offline except the existing queues.

### Presets per portal

- **Instructor (C3):** My sections, Behind schedule, No journal this week, Missing requirements, Pending my review, Evaluation pending, Needs follow-up, Inactive 7+ days.
- **Coordinator (C4):** every feature row in the master prompt table, e.g. Placement: Unplaced, MOA expiring ≤ 60 days, Capacity left > 0; DTR: Unapproved entries, Late/absent this week; Documents: Missing, Pending review, Rejected, Expiring, by form & version (needs A).
- **Supervisor:** existing chips, moved onto the engine (server-side), no more 3000 cap.
- **Director:** college rail + program/company/term/status, all server-side.

### Screens migrated (all 35 from `evidence/filter-inventory.md`)

Order: those that silently drop data first (Monitoring flags, Documents, Supervisor attendance, Evaluations, Clearance), then those without FilterBar (Complaints, Supervisors, Companies, Appeals, AbsenceList, Director pages), then the rest. Each migration deletes the screen's own filter code.

## 6. Audience builder (C5)

Built on the `trainees` and `supervisors` registries:

| Audience | Filter |
|---|---|
| A specific trainee | `student_id = X` |
| Trainees in a department of an agency | `company = A AND department = D` |
| All trainees in an agency | `company = A` |
| All trainees in a program | `program = BSIT` |
| All trainees in a college | `college = CCS` |
| All currently on OJT | `deployment_status = deployed` |
| **Added:** Needs support | at-risk flags (thresholds in admin settings: pace %, DTR streak, journal weeks, inactivity days, evaluation score) |
| **Added:** Not yet deployed / seeking; recently deployed (≤14 days); near completion (≥90%); completed; dropped/terminated/on leave | deployment status + dates + hours band |
| **Added:** Pending requirements | documents missing > 0, or a named requirement missing |
| **Added:** By supervisor, by company with expiring MOA, by work arrangement, by municipality, by term/batch/section, by instructor | dimensions |
| **Added (supervisor audience):** Supervisors owing evaluations; supervisors with incomplete profiles | `supervisors` registry |
| Custom combination + exclusions | `all` + `not` |

**Rejected:** "by religion/sex" (sensitive personal data under RA 10173, no business need); "by GPA" (no source).

Send flow: build audience → **preview count + expandable recipient list** → channels (in-app, push, email; SMS deferred D-10) → schedule or send now → confirmation dialog with typed count when > 50 recipients → job fans out → read receipts (existing `announcement_reads`) → "not read" list with reminder.

Recipients are **frozen at send** (stored list), fixing the drift where later joiners see old announcements (F-02). Saved segments: dynamic (re-evaluated at each use) or snapshot (fixed ids).

## 7. Performance

- Seed 12,000 trainees across 2 campuses (fixture generator in `backend/test/fixtures/scale.ts`).
- `EXPLAIN ANALYZE` checked into `evidence/filters/` for the 20 most common filters; budget p95 < 300 ms measured by a k6 scenario hitting `/api/q/trainees` with random valid filters.
- Keyset pagination for lists > 10k; `count` uses the same WHERE.

## 8. Tests

1. Registry unit tests: unknown key → 400; injection strings stay parameters.
2. Table-driven: for each dimension, the fixture's expected set equals the API set.
3. Property-based (fast-check): random filter trees → engine result ⊆ scope; `count` = `rows.length` over all pages; adding a clause never grows the set.
4. **Scope never exceeded:** a Lingayen coordinator with every possible filter never sees the second campus; options lists likewise.
5. Export parity: CSV/XLSX row ids = screen row ids for the same `f`.
6. Audience: each C5 audience resolves to exactly the expected recipients; frozen list unchanged after a new trainee joins.
7. E2E: each migrated screen keeps its filter in the URL across refresh; phone bottom sheet keyboard and screen-reader pass (axe).

## 9. Left to the builder

Materialised view vs. table maintained by triggers (pick by measured refresh cost); exact URL encoding; XLSX library (`exceljs`, streaming).
