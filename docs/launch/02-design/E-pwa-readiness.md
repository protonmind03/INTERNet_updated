# Design E — PWA readiness

Status: draft for review · 2026-12-02 · Fixes audit F-24 · Builds on what exists (manifest per role, Workbox SW, update toast, offline page, kill switch, push, IndexedDB time-in queue)

## 1. Why

Trainees use low-end Android phones on slow or patchy connections at internship sites. Most of the PWA is in good shape (198/198 PWA checks pass). What is missing is offline submission of journals and DTR/weekly reports, a guarantee that "Update available" never loses typed work, and measured performance budgets on a low-end profile.

## 2. Goals / non-goals / anti-goals

**Goals:** offline queue for daily reports (`daily_reports`, the daily journal: conflict key = student + date) and weekly reports (`journals` table, FM-AA-INT-19: conflict key = student + week; refused once the supervisor has noted it). DTR certification stays a supervisor action (`dtr_certifications`), not queued. The queue follows (same pattern as the time-in queue: IndexedDB, idempotency key, backoff, server conflict rules, visible status); safe update flow; cached template `.docx` for offline form printing (A); Lighthouse ≥ 90 on PWA/performance/accessibility/best-practices for the key screens; budgets LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1 on "Slow 4G" + 4× CPU throttle.

**Non-goals:** Background Sync API (deliberately not used today: unreliable on iOS; the app resends on reachability, start and focus); native wrappers.

**Anti-goals:** a refresh that discards a half-written journal; a queued submission silently lost; nagging push prompts.

## 3. Approach

One sensible way: generalise `offlineQueue.ts` from time-in steps to a typed queue (`kind: 'timein'|'journal'|'weekly'|'dtr_request'`), each kind with a server endpoint that accepts an idempotency key and returns `accepted | duplicate | conflict(reason)`. Conflicts: journal for a date already submitted → keep server version, show the local one as a draft to merge; weekly report after the supervisor noted it → refuse with explanation. Alternatives rejected: Background Sync (iOS), server-side drafts only (fails offline).

## 4. Update flow

- Before showing "Update available", the app flushes drafts (`useDraft` already persists to storage) and the queue; reload is offered only when no form is mid-edit, otherwise "Update after you send this" with a later prompt.
- SW versioned caches stay; template files cached per version key so pinned versions still work offline.

## 5. Push permission UX

Ask only after a meaningful action (first time-in or first submission), never on first load; one dismiss = wait 14 days. (Existing settings pages kept.)

## 6. Performance work

Code-split the coordinator and director bundles away from the trainee path; lazy-load jspdf/docx/docxtemplater (already lazy for some); font subsetting; image sizes; measured with the existing `e2e/lighthouse` runner on the five role homes plus Today, Journal, Students, Template library.

## 7. Tests

E2E offline: go offline mid-journal → submit → queued badge → online → sent once (idempotent replay); conflict case shows both versions; update toast never reloads while a form is dirty; Lighthouse thresholds asserted in CI on key screens; device matrix in Phase 4 (3 phone profiles, Chrome + Safari/WebKit).
