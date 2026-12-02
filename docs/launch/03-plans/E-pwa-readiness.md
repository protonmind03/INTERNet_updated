# Workstream E Implementation Plan: PWA readiness

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Daily and weekly reports can be sent offline without loss; an app update never discards typed work; push permission is asked at the right moment; key screens meet the performance budgets on a low-end phone.

**Architecture:** Generalise `my-pwa/src/lib/offlineQueue.ts` (time-in steps today) into a typed queue with per-kind server endpoints that accept an idempotency key and answer `accepted | duplicate | conflict`. The update toast consults a dirty-form registry before reloading. Performance work is code-splitting and image/font fixes measured with the existing Lighthouse runner.

**Tech Stack:** React 19, Workbox (injectManifest), IndexedDB (existing `offlineStore.ts`), Playwright, Lighthouse 12.

**Spec:** `docs/launch/02-design/E-pwa-readiness.md` (incl. the corrected table mapping); audit F-24, F-33, F-34, F-35, F-36.

## Global Constraints

- A merged (cached template files by version key, Task A7) before Task 4 here.
- No Background Sync API (iOS); resend on reachability, start and focus, as today.
- Budgets on Lighthouse mobile (Slow 4G, 4× CPU): LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1; Lighthouse PWA/perf/a11y/best-practices ≥ 90 on: landing, trainee sign-in, Student Today, Student Journal, Supervisor Review, Coordinator Dashboard, Coordinator Students, Instructor home, Admin template library, Director home.
- Queue conflict keys: daily report = student + date (`daily_reports`); weekly report = student + week (`journals`, FM-AA-INT-19), refused once the supervisor has noted it. DTR certification is not queued (supervisor action).
- No blinking "live" indicator; offline states use plain words.

## Review Focus

1. The same report queued twice on two phones of the same trainee → one stored, the second answered `duplicate` and shown as sent → Task 1 test.
2. Storage quota exceeded on a low-end phone while queuing photos → the text part is still queued and the user is told the photos need space → Task 2 test.
3. App update available while the queue still holds unsent items → no reload until the queue is empty or the user explicitly chooses later → Task 3 test.
4. Clock on the phone hours off → queued report keeps the date the trainee chose, not the device's skewed "today" → Task 1 test.
5. Push permission denied at the OS level → settings page explains how to re-enable, no repeated prompt → Task 5 test.

---

### Task 1: Server endpoints accept queued reports

**Files:** `backend/src/routes/offlineReports.ts`, `backend/test/offline-reports.test.cjs`; `offline_action_ledger` gains kinds `daily_report`, `weekly_report`

**Interfaces:** `POST /api/offline/daily-report {idempotencyKey, date, body, attachments?}` and `POST /api/offline/weekly-report {idempotencyKey, weekStart, entries}` → `200 {status:'accepted', id}` | `200 {status:'duplicate', id}` | `409 {status:'conflict', reason:'already_submitted'|'already_noted', server: {...}}`; `template_version_id` pinned (A) when present.
- [ ] **Step 1: Failing tests** `accepted then duplicate for the same key`, `same date different key → conflict with the server copy`, `weekly report after supervisor noted → conflict already_noted`, `date stays as sent even when server day differs`.
- [ ] **Step 2–5:** Implement, run, commit `Reports can arrive from an offline queue`.

### Task 2: Typed offline queue in the app

**Files:** `my-pwa/src/lib/offlineQueue.ts` (generalise), `my-pwa/src/lib/offlineStore.ts`, Journal and Daily report pages (send via queue), `my-pwa/src/components/QueueStatus.tsx`, `e2e/tests/offline-reports.spec.ts`

**Interfaces:** `enqueue(kind: 'timein'|'daily_report'|'weekly_report', payload, {idempotencyKey})`, `onQueueChange(cb)`, `pending(): QueueItem[]`, conflicts surface as `QueueItem.state = 'conflict'` with both versions for a merge view; quota errors split photos from text.
- [ ] **Step 1: Failing E2E** `offline mid-report → send → "Waiting to send" → online → sent once`, `conflict shows both versions and keeps the local one as a draft`, `quota exceeded keeps the text and explains photos`; existing time-in offline specs still pass.
- [ ] **Step 2–5:** Implement, run `CI=1`, commit `Daily and weekly reports send from an offline queue`.

### Task 3: Safe update flow

**Files:** `my-pwa/src/lib/serviceWorker.ts`, `my-pwa/src/lib/dirtyForms.ts`, `useDraft` callers

**Interfaces:** `markDirty(formId)`, `markClean(formId)`, `anyDirty(): boolean`; update toast shows "Update after you send this" while `anyDirty() || pending().length > 0`, re-prompts when both clear; reload only on explicit tap.
- [ ] **Step 1: Failing E2E** `update waits while a journal is being typed`, `update waits while the queue is not empty`, `drafts survive the reload`.
- [ ] **Step 2–5:** Implement, run, commit `Updates never interrupt unsent work`.

### Task 4: Offline forms from cached templates

**Files:** `my-pwa/src/service-worker.ts` (cache `templates-<versionId>`), forms pages
- [ ] **Step 1: Failing E2E** `offline trainee produces the .docx of a cached published version`, `old version caches are removed after a new one is used online`.
- [ ] **Step 2–5:** Implement, run, commit `Official forms work offline`.

### Task 5: Push permission timing

**Files:** `my-pwa/src/lib/pushDevice.ts`, `Onboarding.tsx`, `PushNotificationSettings.tsx`

**Interfaces:** ask only after the first time-in or first submission; a dismissal waits 14 days (`localStorage push_prompt_after`); OS-denied state shows how to re-enable.
- [ ] **Step 1: Failing E2E** `no prompt on first load`, `prompt after first time-in`, `dismiss waits 14 days`, `denied shows instructions and no prompt`.
- [ ] **Step 2–5:** Implement, run, commit `Ask for notifications at the right moment`.

### Task 6: Performance and Lighthouse fixes

**Files:** `my-pwa/vite.config.ts` (manual chunks: coordinator, director, admin, instructor away from the trainee path), `e2e/lighthouse/run-lighthouse.mjs` (add the screens in Global Constraints; assert thresholds), Supervisor Review layout (reserve space for late content: F-33), landing script cost (F-34), console errors (F-35: identify each; fix real ones, document test-setup ones), Coordinator Dashboard ARIA role (F-36)
- [ ] **Step 1:** Make the Lighthouse runner fail below thresholds → it fails today on Supervisor Review (CLS 0.15) and Landing (perf 84).
- [ ] **Step 2:** Fix each; rerun until every listed screen passes; save reports summary to `docs/launch/evidence/E/`.
- [ ] **Step 3:** Commit per fix.

### Task 7: Verification

- [ ] Fresh DB, UTC: full API suite, Playwright `CI=1`, Lighthouse thresholds in CI, device matrix (Pixel 5, Galaxy A-class low-end profile, iPhone SE; Chrome + WebKit) for the offline and update journeys. Request code review. Update audit F-24, F-33–F-36.
