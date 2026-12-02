# Design A — Form template lifecycle

Status: draft for review · 2026-12-02 · Fixes audit F-01, F-11, F-16, F-17, F-28 · Rules: PR-001, PR-002, PR-070, PR-071 · Decisions: D-03, D-05, D-11, D-17, D-18

## 1. Why

PSU revises its OJT forms often, and the Director is worried that revisions slip through. They already have: 7 of the 9 forms the app prints carry the wrong revision or date, 15 of 24 official forms are not in the system, form layouts are TypeScript, and a new MOA upload deletes the old one. The Director wants the admin to update forms **inside the system** or upload new `.docx` forms **with extreme caution**.

## 2. Goals, non-goals, anti-goals

**Goals**
- Every FM-AA-INT form is a **template** with an immutable version history and one Published version at a time.
- Two ways to change a form, both creating a Draft: edit field definitions/placeholder text in the portal, or upload a new `.docx` through a guarded pipeline.
- Maker-checker: the uploader never approves; the Director approves (fallback: a second admin, flagged).
- Archive on publish; configurable retention (default 30 days) with legal hold; purge only after a verified backup; restore from backup.
- Notify coordinators and instructors in scope, with acknowledgement tracking.
- Every submission pins the template version it started on.

**Non-goals**
- A WYSIWYG layout editor (D-11: the layout is PSU's Word file).
- Online fill-in workflows for FM-16, 21, 22, 23a–c, 24 (D-19: blank official templates in the library for the beta; filled automatically: 05, 06, 08, 09, 10a, 11, 12, 15 plus the 9 already generated).

**PDF (D-20, supersedes D-18):** a Gotenberg service on Railway converts every filled .docx to PDF server-side (`POST /api/forms/render` → job → PDF in private store, cached by `(version_id, data sha256)`); trainees get PDF and .docx. Offline, the trainee can still produce the .docx in the browser; the PDF is made when back online. The jsPDF layouts (`formPdf.ts`) are deleted form by form as each moves to the library.
- E-signing notarised documents (PR-024: those stay paper; hard copies tracked).

**Anti-goals**
- A published template that silently changes the printed output of an in-flight submission.
- A macro, OLE object or remote template reaching anyone's computer.
- Purging the last copy of any version.

## 3. Approaches considered

| Approach | Trade-off | Chosen |
|---|---|---|
| **Fill the official .docx (`{{placeholders}}`) with docxtemplater** | Exact PSU layout; revision = upload | **Yes (user, D-11)** |
| Version metadata only; layouts stay in code | Least work; developer still needed per layout | No |
| In-browser layout editor | Weeks of work; drifts from Word originals | No |

**Where the fill happens:** in the **browser** for trainee forms (the version's `.docx` is cached by the service worker, so trainees can still print offline as today), and on the **server** (pg-boss job) for office reports that read many records (FM-05, 08, 09 masterlists, FM-16). Same docxtemplater code, shared package `forms-core`.

## 4. Data model (migrations 100–102)

```sql
form_templates(
  id PK, code TEXT UNIQUE /* 'FM-AA-INT-13' */, title, audience TEXT[] /* roles that fill it */,
  campus_id FK NULL /* NULL = all campuses */, retention_days INT NULL /* per-template override */,
  legal_hold BOOLEAN DEFAULT FALSE, created_at)

form_template_versions(
  id PK, template_id FK, version TEXT /* semantic '2.1' */, psu_revision TEXT /* 'Rev. 02' */,
  psu_revision_date DATE, status TEXT CHECK IN ('draft','pending_approval','published','archived','purged'),
  source_key TEXT /* private store key, randomised */, sha256 CHAR(64), size_bytes INT,
  field_schema JSONB /* [{name, label, type, required, source: 'student.name' | 'input' | 'settings.ced_name'}] */,
  change_summary TEXT NOT NULL, supersedes_version_id FK NULL,
  uploaded_by_kind, uploaded_by_id, uploaded_at,
  submitted_at, approved_by_kind, approved_by_id, approved_at, approval_reason, approval_fallback BOOLEAN,
  effective_at TIMESTAMPTZ NULL /* scheduled publish */, published_at, archived_at,
  purge_after DATE NULL, purged_at NULL, backup_key TEXT, backup_verified_at NULL)
-- one published per template:
CREATE UNIQUE INDEX ON form_template_versions(template_id) WHERE status = 'published';
-- immutability: trigger forbids UPDATE of source_key, sha256, field_schema, version once status <> 'draft'

form_field_mappings(version_id FK, from_field, to_field)   -- required when a used field is removed/renamed
template_acknowledgements(version_id FK, account_kind, account_id, acknowledged_at)
ALTER <every submission table> ADD template_version_id FK NULL
   -- documents, journals/weekly reports, final_evaluations, student_feedback_forms, overtime_requests,
   -- site_visits, hard_copies, generated forms log (new: form_outputs(student_id, version_id, generated_at, sha256))
form_settings: ojt_settings keys 'template_retention_days' (default 30, 7..365), 'template_approver' ('director')
```

**Seeding (migration 102):** the 24 official files in `docs/ojt-processes/` become version 1.0 of each template, status **`pending_approval`** (the Director approves each one through the normal maker-checker screen: the first real use of the flow, not a bypass; until approved, the app keeps printing with the corrected constants), with their PSU revision/date from the page header, after a one-off conversion that replaces blanks with placeholders (done by hand once, reviewed, committed as `seed-templates/*.docx`). FM-10b is seeded `archived` pending Q-02. The 7 wrong constants in `psuForms.ts` are corrected immediately as a quick win (audit fix plan step 1) and the file is deleted once all forms read from the library.

## 5. The upload pipeline (A3), every step mandatory

1. **Type:** extension `.docx`, magic bytes `PK\x03\x04`, `[Content_Types].xml` declares only WordprocessingML main type; reject `.docm`/`.dotm` content types.
2. **Content:** reject if any entry matches `vbaProject.bin`, `*.bin`, `embeddings/`, `activeX/`, `oleObject`; reject relationships with `TargetMode="External"` (external links, remote `attachedTemplate`, linked images); reject `customXml` with scripts; reject `w:altChunk`.
3. **Size/zip-bomb:** file ≤ 10 MB; ≤ 500 entries; total uncompressed ≤ 50 MB; compression ratio per entry ≤ 100; no path traversal names.
4. **Filename** discarded; stored under a random key in the private store (outside web root, existing `privateFileStore`).
5. **Virus scan hook** (`scanFile()`), off until ClamAV is added (D-05); when on, fail closed.
6. **Parse placeholders** (`{{student.name}}`, `{{#weeks}}…{{/weeks}}`) into `field_schema`; unknown sources flagged.
7. **Structural diff** vs. the Published version: fields added / removed / renamed (Levenshtein + position), paragraphs and tables changed, header code/revision/date changed. Rendered as a readable change report.
8. **Block publish** if a removed/renamed field is referenced by open submissions or automations, unless a field mapping is supplied.
9. **Preview:** fill with a sample trainee (fixture data, never real records), show as HTML (mammoth) and offer the `.docx`.
10. **Submit for approval** with change summary and proposed effective date.

## 6. State machine

```
draft ──submit──▶ pending_approval ──approve (Director; ≠ uploader; typed "PUBLISH FM-AA-INT-13 v2.1" + reason)──▶
   published (now, or at effective_at via job)  ──new version published──▶ archived
   archived ──purge job: after purge_after, backup verified, no legal hold──▶ purged (backup kept)
pending_approval ──reject (reason)──▶ draft
published ──rollback (Director approves)──▶ previous archived version re-published; current → archived
any archived/purged ──restore from backup──▶ draft or archived
```

All transitions in one service (`templateLifecycle.ts`), each writing the audit log (append-only, see D design) inside the same transaction.

## 7. Archive, retention, backup (A4)

- On publish: previous → `archived`, `purge_after = archived_at + coalesce(template.retention_days, setting)`.
- Retention setting: 7–365 days; shortening requires a reason; audited.
- **Backup at upload time** (not at purge time): encrypted (age, existing keys) copy to the template backup bucket with versioning (D-17) + manifest entry `{template, version, sha256, key, at}`.
- **Purge job (daily, pg-boss):** for each due version → download backup → decrypt → sha256 match → test-parse as docx → then delete from primary store and set `purged`. Any failure: skip, alert admin, keep file. `--dry-run` lists what would go. UI shows "Scheduled for deletion on <date>".
- **Retrieve from backup** screen: search by template/version, preview, restore as Draft or Archived (audited).

## 8. Notifications (A5)

- On publish, rollback or schedule: recipients = coordinators and instructors whose grants cover the template's campus (B scope), via in-app, push, email. Message: what changed, field diff summary, effective date, link.
- Acknowledgement button "I have read this"; admin sees who has not acknowledged; reminder job after 3 and 7 days.
- **In-flight pinning:** a submission stores `template_version_id` when started; it keeps that version until submitted. New submissions after `effective_at` use the new version. Printed outputs log `(version_id, sha256)` in `form_outputs`.

## 9. API

```
GET    /api/templates                         list (+ published version)       all signed-in roles (read published)
GET    /api/templates/:code/versions          history                          admin, director, coordinator
POST   /api/templates/:code/versions          upload .docx → draft (pipeline)  admin
POST   /api/templates/:code/versions/:v/edit  edit schema/text → new draft     admin
GET    /api/templates/:code/versions/:v/diff  change report                    admin, director
GET    /api/templates/:code/versions/:v/preview  sample-filled html + docx     admin, director
POST   …/:v/submit | approve | reject | schedule | rollback                    admin / director per §6
POST   /api/templates/:code/versions/:v/acknowledge                            coordinator, instructor
GET    /api/templates/backups?code=&version=  ; POST …/restore                 admin
GET    /api/templates/:code/versions/:v/file  the .docx (scope + status checked)
```

## 10. Admin UI (frontend-design pass in Phase 3)

Template library list (code, title, published rev/date, pending drafts, acknowledgements %), version timeline, upload wizard (steps 1–10 with clear red/green checks), diff view, approval screen for the Director with typed confirmation, backups screen. Mobile-usable but admin-first.

## 11. Tests (A6 + more)

- Malicious uploads rejected: `.docm`, docx with `vbaProject.bin`, OLE embed, external relationship, remote attachedTemplate, altChunk, zip bomb, path traversal, wrong magic bytes, oversize.
- Maker-checker: uploader approval → 403; coordinator approval → 403; director approval works; admin fallback only when no active director, flagged.
- Only one published version (DB constraint test).
- Purge blocked when backup missing/corrupt/sha mismatch; dry-run changes nothing; legal hold blocks.
- Retention change audited; shortening without reason → 400.
- Restore from backup creates Draft with identical sha256.
- In-flight pinning: start FM-19 on v1, publish v2, submit → stored v1; new one after effective date → v2.
- Notification fan-out: exactly the in-scope coordinators/instructors (fixture with two campuses).
- Every PR-0xx form rule mapped to a template field test.

## 12. Left to the builder

docxtemplater delimiters, diff algorithm details, mammoth styling of the HTML preview, exact reminder cadence.
