# Workstream A Implementation Plan: form template lifecycle

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every PSU FM-AA-INT form becomes a versioned template, changed only through a guarded upload or an in-system edit, approved by the Director, archived with verified backups, announced to faculty, and pinned on every submission; trainees get exact PDFs.

**Architecture:** `backend/src/templates/` holds the upload guard, placeholder parser, diff, lifecycle state machine, backup and purge. A shared `forms-core` package (docxtemplater + PizZip) fills templates in the browser (offline) and in pg-boss jobs (office reports). Gotenberg on Railway converts filled .docx to PDF. Migrations 100–102.

**Tech Stack:** docxtemplater 3, pizzip, mammoth (HTML preview), fflate (zip inspection), Gotenberg 8 (Docker), age-encryption (existing), Cloudflare R2 (existing store, new bucket for template backups).

**Spec:** `docs/launch/02-design/A-form-template-lifecycle.md`; decisions D-03, D-05, D-11, D-17, D-19, D-20; rules PR-001, PR-002, PR-070, PR-071; audit F-01, F-11, F-16, F-17, F-28.

## Global Constraints

- Foundation + B Tasks 1–3 merged (scope for notifications, permissions for routes).
- Uploader can never approve their own version; approver is the Director; admin fallback only when no Director account is active, flagged `approval_fallback = true` (D-03).
- Typed confirmation text exactly `PUBLISH <code> v<version>` (e.g. `PUBLISH FM-AA-INT-13 v2.1`), plus a reason ≥ 10 characters.
- Retention setting `template_retention_days`: default 30, allowed 7–365; shortening needs a reason; audited.
- Required hours never come from template text (D-07): the placeholder is `{{deployment.required_hours}}`.
- Upload limits: ≤ 10 MB, ≤ 500 zip entries, ≤ 50 MB uncompressed, per-entry ratio ≤ 100.
- Virus scan hook present and **off** (`TEMPLATE_AV_SCAN=off`) until ClamAV exists (D-05); when on, fail closed.
- Sample previews use fixture data only, never a real trainee.
- Migrations 100 (templates, versions, mappings, acks), 101 (`template_version_id` on submissions + `form_outputs`), 102 (seed the 24 official forms as `pending_approval`), each with a down file.

## Review Focus

1. A docx whose `[Content_Types].xml` declares a macro-enabled main part but whose extension is `.docx` → rejected (Task 1).
2. Two admins approve/publish the same template at the same moment → exactly one Published version (unique index), the other gets 409 (Task 4).
3. Effective date in the past at approval time → publishes immediately, not "scheduled forever" (Task 4).
4. A trainee offline with a cached v1 while v2 becomes effective → their in-progress form still produces v1 and is accepted on sync (Task 7).
5. Gotenberg down → the trainee still gets the .docx and a clear "PDF will be ready when the converter is back" message; the job retries (Task 8).

---

### Task 1: Upload guard

**Files:**
- Create: `backend/src/templates/guard.ts`, `backend/test/templates-guard.test.cjs`, `backend/test/fixtures/templates/` (generated malicious samples via a fixture builder `build-fixtures.cjs`, committed builder not binaries)

**Interfaces:**
- `inspectDocx(bytes: Uint8Array): { ok: true; entries: string[] } | { ok: false; reason: GuardReason; detail: string }` with `GuardReason = 'not_zip'|'macro'|'ole'|'activex'|'external_relationship'|'remote_template'|'alt_chunk'|'too_large'|'too_many_entries'|'zip_bomb'|'path_traversal'|'wrong_content_type'`.
- `scanFile(bytes): Promise<'clean'|'skipped'|'infected'>` (returns `skipped` when `TEMPLATE_AV_SCAN=off`).
- [ ] **Step 1: Failing tests**, one per reason: `.docm` content type; `word/vbaProject.bin`; `word/embeddings/oleObject1.bin`; `word/activeX/activeX1.xml`; `TargetMode="External"` hyperlink-free external image; `attachedTemplate` pointing to `http://`; `w:altChunk`; 11 MB file; 501 entries; 1 KB entry expanding to 200 KB (ratio 200); entry `../evil.xml`; PNG renamed `.docx`. Plus `the 24 official forms pass the guard`.
- [ ] **Step 2–4:** Implement with fflate (no extraction to disk); run → PASS.
- [ ] **Step 5:** Commit `A strict guard for uploaded Word templates`.

### Task 2: Schema and seeding (100, 101, 102)

**Files:**
- Create: migrations 100–102 (+downs), `backend/seed-templates/*.docx` (the 24 official files with `{{placeholders}}`), `backend/seed-templates/MANIFEST.json` (`{code, file, psu_revision, psu_revision_date, title, audience, status}`), `docs/launch/evidence/A/placeholder-review.md` (per form: placeholders added, text unchanged otherwise)
- Test: `backend/test/templates.test.cjs`

**Interfaces:** tables and columns exactly as design §4; immutability trigger raises on update of `source_key, sha256, field_schema, version` when `status <> 'draft'`; unique published index; `ALTER` adds nullable `template_version_id` to `documents`, `journals`, `daily_reports`, `final_evaluations`, `student_feedback_forms`, `overtime_requests`, `site_visits`, `hard_copies`; new `form_outputs(id, student_id, version_id, sha256, format ('docx'|'pdf'), generated_at)`. Seed: 24 templates (10b `archived`, the others `pending_approval`), PSU revision/date from MANIFEST; FM-15 body names replaced by `{{campus.coordinator_name}}` and `{{campus.ced_name}}` (PR-071).
- [ ] **Step 1: Failing tests** `24 templates seeded, none published`, `published uniqueness holds`, `a non-draft version cannot be edited`, `MANIFEST revisions equal the official headers` (reuse the header reader from `form-revisions.test.cjs`, moved to `test/helpers-docx.cjs`).
- [ ] **Step 2:** Do the placeholder conversion by hand (Word-equivalent XML edits via the docx skill's unpack/edit/pack), one form at a time; `placeholder-review.md` records each.
- [ ] **Step 3–4:** Migrations; run → PASS; rollback round-trip.
- [ ] **Step 5:** Commit `Form templates, versions and the 24 official forms awaiting approval`.

### Task 3: Placeholder parser and structural diff

**Files:**
- Create: `backend/src/templates/fields.ts`, `backend/src/templates/diff.ts`, `packages/forms-core/` (`fill.ts`, `sources.ts`, shared by backend and my-pwa via a workspace path import)

**Interfaces:**
- `parseFields(bytes): FieldSchema` where `FieldSchema = Array<{ name: string; label: string; type: 'text'|'date'|'number'|'loop'|'checkbox'; required: boolean; source: string /* 'student.name' | 'input' | 'campus.ced_name' | ... */ }>`; unknown `source` roots flagged `unknownSource: true`.
- `SOURCES`: the allowed data sources (`student.*`, `deployment.*`, `company.*`, `department.*`, `supervisor.*`, `campus.*`, `term.*`, `weeks[]`, `days[]`, `input`).
- `diffVersions(prev: {bytes, schema}, next: {bytes, schema}): DiffReport` = `{ fieldsAdded, fieldsRemoved, fieldsRenamed: [{from,to,confidence}], paragraphsChanged: number, tablesChanged: number, header: {codeChanged, revisionChanged, dateChanged} }`; rename = same position and Levenshtein ≤ 3, or same label.
- `fillTemplate(bytes, data): Uint8Array` (docxtemplater, paragraphLoop, nullGetter → empty string).
- [ ] **Step 1: Failing tests** on fixture pairs: add a field, remove a field, rename `{{student.fullname}}`→`{{student.name}}`, header revision 1→2; `fillTemplate` puts the trainee's name into FM-17 and loops days.
- [ ] **Step 2–5:** Implement, run → PASS, commit `Template fields, fill and a readable change report`.

### Task 4: Lifecycle service and API

**Files:**
- Create: `backend/src/templates/lifecycle.ts`, `backend/src/routes/templates.ts`
- Test: `backend/test/templates.test.cjs`

**Interfaces:**
- `uploadVersion(ctx, code, bytes, {version, changeSummary}): Promise<Version>` (guard → scan → store random key → backup copy (Task 5) → parse → draft)
- `editVersion(ctx, code, fromVersion, {schemaPatch, textPatches: [{find, replace}]}, changeSummary)` → new draft (never overwrites)
- `previewVersion(ctx, id): Promise<{ html: string; docx: Uint8Array; unknownSources: string[] }>` — fills with the fixture trainee from `packages/forms-core/sample.ts` (never a real record) and converts to HTML with mammoth; PDF preview through Task 8 once it lands.
- `submitVersion`, `approveVersion(ctx, id, {confirmText, reason, effectiveAt?})`, `rejectVersion(ctx, id, reason)`, `rollback(ctx, code, {toVersionId, reason})` (Director approval inline, same typed text with `ROLLBACK`), `publishDue()` (job `templates.publish_due` every minute)
- Block publish when `diff.fieldsRemoved ∪ fieldsRenamed.from` intersects fields used by submissions with that template's open (unsubmitted) rows or by automations, unless `form_field_mappings` cover each.
- Routes exactly as design §9 with `ROUTE_PERMISSIONS` entries.
- [ ] **Step 1: Failing tests** `uploader cannot approve (403)`, `coordinator cannot approve (403)`, `director approves with exact typed text`, `wrong typed text → 400`, `admin approves only when no director is active and it is flagged`, `publish archives the previous version`, `concurrent publish → one published, other 409`, `preview fills only fixture data and lists unknown sources`, `effective date in the past publishes now`, `scheduled version publishes when due`, `removed field in use blocks publish without mapping`, `rollback re-publishes the previous version and is audited`, every transition writes `audit_log`.
- [ ] **Step 2–5:** Implement, run → PASS, commit `Template lifecycle with Director approval`.

### Carried from the foundation review

If Plan C has not landed first, do its "Carried from the foundation review" items (C plan, before its Task 1) at the start of this task: the purge and render jobs need `withStatementTimeout` to really exceed 20 s, and `tryEnqueue` to throw on misuse.

### Task 5: Backup, retention, purge, restore

**Files:**
- Create: `backend/src/templates/backup.ts`, jobs `templates.purge` (daily 02:30 Asia/Manila), `templates.backup_verify`
- Modify: settings (keys `template_retention_days`, per-template `retention_days`, `legal_hold`), `backend/src/routes/templates.ts` (backups search/restore, settings)

**Interfaces:** `backupVersion(version, bytes)` → encrypted copy in bucket `R2_TEMPLATE_BACKUP_BUCKET` (versioning on) + manifest row; `verifyBackup(version): Promise<{ok, reason?}>` = download → decrypt → sha256 equal → `inspectDocx` ok; `purgeDue({dryRun}): Promise<{purged: id[], skipped: [{id, reason}]}>`; `restoreFromBackup(ctx, versionId, as: 'draft'|'archived')`.
- [ ] **Step 1: Failing tests** `purge skips when backup is missing`, `purge skips on sha mismatch`, `purge skips under legal hold`, `dry run changes nothing`, `purge deletes primary only after verification`, `retention shortening without reason → 400`, `retention change is audited`, `restore gives a draft with the same sha256`, `UI shows scheduled deletion date` (API returns `purge_after`).
- [ ] **Step 2–5:** Implement (backup tests use the local-disk store and a local "bucket" dir), run → PASS, commit `Archived templates are purged only after a verified backup`.

### Task 6: Notifications and acknowledgements

**Files:**
- Create: job `templates.notify`, `my-pwa/src/components/TemplateNotice.tsx`
- Modify: notifications kinds (migration 100 adds kind `template_published`), `backend/src/routes/templates.ts` (`POST …/acknowledge`, `GET …/acknowledgements`)

**Interfaces:** recipients = faculty with `coordinator` or `instructor` grants covering the template's campus (`resolveScope`), channels in-app + push + email; message has change summary, diff counts, effective date, link; reminders at +3 and +7 days to non-acknowledgers.
- [ ] **Step 1: Failing tests** `publish notifies exactly the in-scope coordinators and instructors` (two-campus fixture), `acknowledge records once`, `admin sees who has not acknowledged`, `reminders go only to non-acknowledgers`.
- [ ] **Step 2–5:** Implement, run → PASS, commit `Faculty are told about new form versions and acknowledge them`.

### Task 7: Pinning and filling in the app

**Files:**
- Modify: `my-pwa/src/pages/student/forms/*` (`formModel.ts`, `recordForms.ts`, `formOutput.ts`, `FormButtons.tsx`, `useFormData.ts`) to fetch `GET /api/templates/:code/published` (+ file) and fill with `forms-core`; service worker caches template files by version key; every submission route sets `template_version_id` at creation and keeps it; delete `my-pwa/src/lib/psuForms.ts` and `backend/test/form-revisions.test.cjs` once all 9 generated forms read from the library (replaced by Task 2's MANIFEST test)
- Test: `backend/test/templates.test.cjs`, `e2e/tests/forms.spec.ts`

- [ ] **Step 1: Failing tests** `a weekly report started on v1 stays v1 after v2 is published`, `a new weekly report after the effective date uses v2`, `form_outputs logs version and sha256`; E2E `trainee prints FM-17 from the library with the published revision in the header`, `offline trainee with cached v1 still produces the docx`.
- [ ] **Step 2–5:** Implement, run API + E2E → PASS, commit `Forms are filled from the published template and pinned`.

### Task 8: PDF via Gotenberg

**Files:**
- Create: `.railway/` service definition for `gotenberg/gotenberg:8` (internal network only), `backend/src/templates/pdf.ts`, job `forms.render_pdf`
- Modify: `FormButtons.tsx` (PDF button calls `POST /api/forms/render`, polls job), delete `my-pwa/src/pages/student/forms/formPdf.ts` per form as each moves

**Interfaces:** `renderPdf(docx: Uint8Array): Promise<Uint8Array>` → `POST ${GOTENBERG_URL}/forms/libreoffice/convert` (timeout 30 s); cache key `(version_id, sha256(data))`; on failure the job retries ×3 with backoff and the UI says the PDF will follow.
- [ ] **Step 1: Failing tests** (Gotenberg in Docker locally / CI service): `a filled FM-13 converts to a one-or-more page PDF whose text contains the trainee name and "FM-AA-INT-13"`, `converter down → docx still served, job retried`.
- [ ] **Step 2–5:** Implement, run → PASS, commit `Exact PDFs of the official forms`.

### Task 9: Admin and Director screens

**Files:**
- Create: `my-pwa/src/pages/admin/templates/` (`Library.tsx`, `VersionTimeline.tsx`, `UploadWizard.tsx`, `DiffView.tsx`, `Backups.tsx`, `RetentionSettings.tsx`), `my-pwa/src/pages/director/TemplateApprovals.tsx`, `my-pwa/src/pages/coordinator/TemplateNotices.tsx`, `e2e/tests/templates.spec.ts`

- [ ] **Step 1: Failing E2E** `admin uploads FM-19 v1.1, sees the diff and preview, submits`, `director approves with typed text and it publishes`, `coordinator acknowledges`, `admin restores an archived version from backup`, axe on each screen.
- [ ] **Step 2–5:** Implement (load `frontend-design`; Director approval screen shows the diff first, then the typed confirmation), run → PASS, commit `Template library, approvals and backups screens`.

### Task 10: Verification

- [ ] Every PR-0xx form rule in `01-process-requirements.md` maps to ≥ 1 test (table in `docs/launch/evidence/A/conformance.md`).
- [ ] Drill: upload each malicious fixture through the UI; publish; roll back; purge dry run; purge; restore; record times. Evidence `docs/launch/evidence/A/`.
- [ ] Fresh DB, UTC: full API suite, Playwright `CI=1`, rollback round-trip 099↔102. Request code review. Update audit F-01, F-11, F-16, F-17, F-28.
