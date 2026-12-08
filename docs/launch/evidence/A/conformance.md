# Plan A conformance: form template lifecycle

Plan A Task 10, 2026-12-08. Branch `ui-redesign`, commits `3d06177..1f10193` (plan base `b9f2bf2`). Spec: `docs/launch/02-design/A-form-template-lifecycle.md`. Plan: `docs/launch/03-plans/A-form-template-lifecycle.md`.

Every test named below ran green in this task's full runs on a fresh UTC database:
- API: `task10-api-full.log`.
- E2E: `task10-e2e-full.log` (5 chunks on one fresh UTC database; 171 passed, 0 failed).
- Drill: `task10-drill-run1.log` and `task10-drill-run2.log`.
- Migration round-trip: `task10-roundtrip.log`.

The status column reads as follows:
- **PASS:** the rule is checked by the tests named.
- **PARTIAL:** part of the rule is checked, and the rest is stated.
- **GAP:** no test, with the reason.

Test file abbreviations:
- `guard` = `backend/test/templates-guard.test.cjs`
- `seed` = `backend/test/templates.test.cjs`
- `fields` = `backend/test/templates-fields.test.cjs`
- `life` = `backend/test/templates-lifecycle.test.cjs`
- `backup` = `backend/test/templates-backup.test.cjs`
- `notify` = `backend/test/templates-notify.test.cjs`
- `pin` = `backend/test/templates-pinning.test.cjs`
- `pdf` = `backend/test/forms-pdf.test.cjs`
- `rev` = `backend/test/form-revisions.test.cjs`
- `mig` = `backend/test/migrations.test.cjs`
- `ui` = `e2e/tests/templates.spec.ts`
- `drill` = `e2e/tests/templates-drill.spec.ts`
- `forms` = `e2e/tests/forms.spec.ts`

## Process rules (01-process-requirements.md)

| Rule | What it asks | Tests | Status |
|---|---|---|---|
| PR-001 | Every generated form prints the code, revision and date of the version **in force**, never a constant in code. | `forms` "trainee prints FM-17 from the library with the published revision in the header" (the Word file's header carries the published Rev. 9); `forms` "a feedback form started on v1 still prints v1 online after v2 is in force"; `fields` "reads the page header of all 24 official forms as MANIFEST records it"; `seed` "MANIFEST revisions equal the official headers"; `rev` "<code> prints the official revision and date" (the fallback). | PARTIAL. A form with a published version prints from PSU's file, so it carries that version's header. Until the Director approves each form, the app keeps its built-in layout with the corrected constants (ruling R3), and `form-revisions.test.cjs` guards those constants against the official headers. Production has no Director yet, so every form there still prints from the constants. |
| PR-002 | The register is data: a new revision of any form, or a new form (FM-04, -07, -14), is an admin action, not a code change. | New revision: `life` "upload: a .docx becomes a draft with its fields…", "publish archives the previous version"; `ui` "admin uploads FM-19 v1.1…", "director approves with typed text and it publishes"; `drill` 2 and 2b. Register as data: `seed` "MANIFEST lists the 24 official forms", "24 templates seeded, none published". | PARTIAL. A new revision of a form already in the register is an admin action, end to end. A new form **code** (FM-04, -07, -14) is not: there is no route or screen that creates a `form_templates` row. That still needs a migration. GAP: the design never specified this, so it is not a defect in what was built. |
| PR-070 / D-07 | Required hours are set per program and filled in; no form text is authoritative. | `seed` "the converted forms carry their key placeholders; constants are gone" (FM-01, 03, 13, 15, 17 and 19 carry `{{deployment.required_hours}}`; 486 and 400 are gone); `life` "edit: text and field changes…" (the placeholder becomes a field); `forms` "trainee prints FM-17…": the filled Word file's NUMBER OF HOURS equals the trainee's `required_hours`. That assertion was added in this task (`1f10193`). | PASS |
| PR-071 / D-08 | Each form is per campus: templates carry a campus placeholder; signatory names come from campus settings; FM-15's two real names become placeholders. | `seed` "the converted forms carry their key placeholders…" (`{{campus.name}}` on FM-01, 02, 03, 06, 13, 17, 18, 19 and 20; FM-15 has `{{campus.coordinator_name}}` and `{{campus.ced_name}}` and no LAZO or JUNIO); `fields` "SOURCES admits every placeholder of the 10 official forms…". | PARTIAL. The templates are correct. But the app fills `campus.name` from the institution profile's single campus name, not per campus. Nothing fills `campus.coordinator_name` or `campus.ced_name`, because no campus setting holds them, and FM-15 is not a form the app fills. GAP until campus signatory settings exist (Plan B campus model, D-08). |
| PR-024 | (Named by the spec as a non-goal: notarised documents stay paper.) | none needed | n/a |

## Global constraints of the plan

| Constraint | Tests | Status |
|---|---|---|
| **D-03.** The uploader never approves. The approver is the Director. An admin may approve only when no Director account is active, and that approval is flagged `approval_fallback = true`. | `life`: "uploader cannot approve (403)", "coordinator cannot approve (403)", "admin approves only when no director is active and it is flagged", "a seeded version is never approved under the admin fallback: only the Director (I1)", "A uploads, B edits, A cannot approve…(I2)", "the fallback admin may not be an account the uploader made (I4)", "…made after the version was uploaded (I4)", "an edit of the archived seed FM-10b… still needs the Director (N1)", "the versions list tells the admin and the Director whether a Director is active…". `ui` "admin uploads FM-19…" (the uploader has no Approve or Publish control). `drill` 2 (same check). | PASS |
| **Typed confirmation and reason.** The approver types exactly `PUBLISH <code> v<version>` and gives a reason of at least 10 characters. | `life` "director approves with exact typed text", "wrong typed text → 400" (lower case, a missing `v`, a trailing space, the wrong version, empty, and a 7-character reason all refused); `ui` "director approves with typed text and it publishes" (the button stays disabled for a wrong word or a short reason); `drill` 2b. Rollback uses `ROLLBACK <code> v<version>`: `life` "rollback re-publishes the previous version and is audited", `drill` 3. | PASS |
| **Retention.** `template_retention_days` defaults to 30 and allows 7 to 365. Shortening needs a reason. Changes are audited. | `seed` "template retention: 30 days by default, 7 to 365 allowed; the Director approves"; `backup` "retention shortening without reason → 400", "retention change is audited", "deletion dates count from the Manila date of archiving (M3)"; `ui` "admin restores…" (the Form retention screen). | PASS |
| **Hours placeholder.** Required hours never come from template text; the placeholder is `{{deployment.required_hours}}` (D-07). | As PR-070 above. | PASS |
| **Upload limits.** At most 10 MB, at most 500 zip entries, at most 50 MB uncompressed, and a ratio of at most 100 per entry. | `guard` "rejects an 11 MB file", "rejects 501 entries", "rejects a 1 KB entry expanding to 200 KB", "rejects more than 50 MB uncompressed in all", "rejects an entry that inflates past its declared size"; `drill` 1 (11 MB, 501 entries and the zip bomb uploaded through the screen and refused on "Within the size limits"). | PASS |
| **Virus scan hook.** `TEMPLATE_AV_SCAN=off` until ClamAV exists (D-05). When on, it fails closed. | `guard` "treats an unset TEMPLATE_AV_SCAN as off", "treats any value other than on/off as on (fails closed)", "returns skipped when TEMPLATE_AV_SCAN=off", "fails closed when on and no scanner is available", "passes the scanner's answer through when on"; `life` "upload: the virus scan, when on, fails closed". | PASS. No real scanner is tested, because none exists (D-05). |
| **Previews use fixture data only.** Never a real trainee. | `life` "preview fills only fixture data and lists unknown sources" (a real trainee's name never appears); `ui` and `drill` 2 ("Filled with a made-up trainee"). The sample data is `backend/src/forms-core/sample.ts`. | PASS |
| **Migrations with down files.** 100 (templates, versions, mappings, acks), 101 (`template_version_id` on submissions and `form_outputs`), 102 (seed the 24 official forms as `pending_approval`). | `seed` "24 templates seeded, none published", "published uniqueness holds", "a non-draft version cannot be edited", "every submission table can name the template version it used…"; `mig` "rollback refuses below 093 and without a down file"; `task10-roundtrip.log` (fresh database, migrate to 102, `db:rollback -- --to 099` leaves no Plan A table, column, function or setting, migrate again: schema identical, 8659 lines; the 24 seeded rows identical). | PASS |

## Review Focus (plan)

| # | Item | Tests | Status |
|---|---|---|---|
| 1 | A `.docx` whose `[Content_Types].xml` declares a macro-enabled main part is rejected. | `guard` "rejects a .docm content type", "rejects a vbaProject content type"; `drill` 1 ".docm content type": refused through the upload screen on "A Word .docx file", with nothing stored. | PASS |
| 2 | Two admins approve or publish one template at the same moment: exactly one is published (unique index), and the other gets 409. | `life` "concurrent publish → one published, other 409"; `seed` "published uniqueness holds" (the partial unique index); `life` "a version sent before another was published must be sent again (409)". | PASS |
| 3 | An effective date already past at approval publishes at once, never "scheduled forever". | `life` "effective date in the past publishes now", "schedule: a date for a waiting version, and a new date (past: now) for an approved one", "scheduled version publishes when due"; `ui` (N3: the screen refuses to "schedule" a time already past). | PASS |
| 4 | A trainee offline with a cached v1 while v2 comes into force: the form in progress still produces v1 and is accepted on sync. | `pin` "a weekly report started on v1 stays v1 after v2 is published", "the app may name only the version in force or one superseded in the last 30 days; never older, never purged (M1)", "the 30-day rule is one database function…day 29 accepted, day 31 refused", "an in-progress report started on v1 still fills from v1 online once v2 is in force…(I1)", "an output log sent again is recorded once…(M3)"; `forms` "offline trainee with the copy kept on the phone still produces the docx", "a feedback form started on v1 still prints v1 online after v2 is in force". | PASS. The offline-then-sync path is proven at the API (a superseded pin is accepted) and online in the browser. No single browser test goes offline, waits for v2 to publish, and then syncs. |
| 5 | Gotenberg down: the trainee still gets the .docx and a clear "PDF will be ready when the converter is back" message, and the job retries. | `pdf` "converter down: the .docx is still served, and the job is retried until it gives up", "a failed conversion is retried…", "with no converter set up the API says so…, and nothing is queued", "N2: a done render whose PDF is gone…". | PARTIAL. The server side is tested. The app's wording is "The PDF will follow. Your Word file is saved in your downloads now." (`FormButtons.tsx`), and no browser test drives the converter-down path (Task 8 R2, parked). With Gotenberg up, `forms` "trainee saves FM-17 as an exact PDF…" passes. |

## Gaps written in this task

- `drill` 1 drives a refused upload through the wizard for 18 harmful samples. It closes Task 9's N2 gap ("upload wizard refused-file path untested"): each sample fails exactly one check, with the plain sentence, no check says "Passed", and no version or file is stored.
- `drill` 3 is a real browser rollback (Task 9 concern "no real browser rollback"). It has no field mapping, because FM-15 has no rows in use.
- `forms` FM-17: the hours assertion (PR-070).

## Not covered by any test

- PR-002 new form codes (above).
- PR-071 campus signatory names (above).
- Review Focus 5's message in the browser (above).
