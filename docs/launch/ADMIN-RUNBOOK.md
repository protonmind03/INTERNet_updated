# INTERNet System Administrator Runbook (Top 15 Incidents)

Quick-action playbook for the IT Administrator during the PSU Lingayen beta and all-campus rollout.
Every action below uses built-in admin screens (`/admin/*`) or documented CLI commands — no ad-hoc SQL edits to `audit_log` (immutable by trigger).

---

## 1. Database unreachable (`/api/health/ready` returns 503)
- **Detect:** `/api/health/ready` returns HTTP `503` with `checks.database.status = "error"`; users see a friendly 500 with a request code (`x-request-id`).
- **Action:** Check Railway Postgres service health and disk volume (`postgres-volume` 500 MB limit). Restart Postgres if crashed; if volume is full, expand the volume in Railway. If corrupted, follow [DR-RUNBOOK.md](./DR-RUNBOOK.md).

## 2. Peak-day deadline / end-of-shift surge (503 `Retry-After`)
- **Detect:** Elevated 503 responses on `POST /api/attendance`, `/api/journals`, or reports (concurrency guard cap: 50 in-flight per process).
- **Action:** No data is lost — the PWA offline queue retries time-ins automatically. If load threatens Postgres, enable a module kill switch (e.g. `kill.journals` or `kill.uploads`) on `/admin/controls`, keeping `timein` open.

## 3. Emergency maintenance / freeze writes
- **Detect:** Need to stop writes before a schema fix, backup, or incident investigation.
- **Action:** Go to **Admin → Controls** (`/admin/controls`) and enable **`read_only`** with a reason. Reads continue; writes answer `503` with `retryAfter: 300`; offline time-ins stay queued on trainees' phones; `/admin/flags` remains writable so you can turn `read_only` off.

## 4. Bad bulk import committed
- **Detect:** Wrong campus, wrong hours, or duplicate accounts imported.
- **Action:** Go to **Admin → Bulk import** (`/admin/imports`) and click **Undo** on the batch. If any created student already timed in, uploaded a document, or has an active deployment, undo refuses (`409`) and lists the exact blocking rows so nothing is orphaned.

## 5. Error spike alert email (`>20 in 10 min`)
- **Detect:** Admin receives `[INTERNet] Error spike on <route>` (throttled 1/h per fingerprint).
- **Action:** Open **Admin → Errors & health** (`/admin/errors`), inspect the fingerprint's `release` SHA, `sample_req_id`, affected account count, and stack frame. Correlate `sample_req_id` in Railway logs (`reqId`).

## 6. Email provider outage / bouncing OTPs
- **Detect:** `/api/health/ready` shows `email` issues or `accounts.send_otp.dead` jobs appear in dead-letter queue.
- **Action:** Coordinators can use the **Print once** option on password reset (returns the 12-char OTP once, audited as `password_slip_printed`, forces password change on first sign-in). Check provider credentials and `EMAIL_DAILY_LIMIT` on `/admin/status`.

## 7. Admin or Director lost TOTP MFA device
- **Detect:** Admin or Director cannot produce a 6-digit TOTP code.
- **Action:** Sign in using one of the 10 **one-time recovery codes** saved during enrolment (`POST /api/auth/mfa` with `recoveryCode`). Once signed in, re-enrol TOTP on `/admin/security` (or Director profile).

## 8. Compromised account or stolen device
- **Detect:** Suspicious sign-in or user reports a lost phone.
- **Action:** Revoke the specific session via **Admin → Security** (`DELETE /api/admin/accounts/:kind/:id/sessions/:sid`) or end all sessions and trigger a system-issued OTP reset.

## 9. Admin IP allow-list lock-out
- **Detect:** Admin gets `403` from a new ISP/network after enabling `admin_ip_allowlist`.
- **Action:** Connect from an allow-listed CIDR (or campus VPN) to update `/admin/security`. If completely locked out, update `admin_security_settings` via a Railway Postgres tunnel and re-verify.

## 10. Weekly backup restore test failed
- **Detect:** Admin receives `[INTERNet] Weekly backup restore test FAILED` or `/admin/backups` shows a red `Restore test` row.
- **Action:** Check the failure detail on `/admin/backups` (e.g., truncated dump, missing `BACKUP_RESTORE_AGE_IDENTITY`, or row-count mismatch). Run a fresh backup and click **Run restore test** again; see [DR-RUNBOOK.md](./DR-RUNBOOK.md).

## 11. Upload storage full or R2 unreachable
- **Detect:** `/api/health/ready` shows `checks.storage.status = "error"` or `/admin/status` storage test returns `502`.
- **Action:** Check `internet_updated-volume` disk usage or Cloudflare R2 credentials/quotas. Verify `PHOTO_RETENTION_DAYS` is set so nightly photo purge frees space.

## 12. Audit log integrity check failed
- **Detect:** `GET /api/admin/audit/verify` returns `ok: false, brokenAt: <id>`.
- **Action:** Treat as a P0 security incident (only a database superuser disabling the `audit_log_no_change` trigger can modify rows). Preserve Postgres logs, rotate DB credentials, and compare against the latest encrypted R2 backup.

## 13. Coordinator needs to inspect a trainee's screen ("View as")
- **Detect:** Trainee reports a UI issue that coordinator cannot reproduce.
- **Action:** Coordinator or Director starts read-only **View as** from the student/supervisor record (15-min expiry, reason required, visible banner, every write returns `403`, every request audited). Note: IT Admin cannot impersonate any user (D-21).

## 14. RA 10173 data export or deletion request
- **Detect:** Data subject submits a formal access or erasure request.
- **Action:** Open **Admin → Settings & privacy** (`/admin/settings`), log the request, click **Download ZIP** for subject-only export or **Process deletion** (automatically refused with `409` if 5-year academic OJT retention applies).

## 15. Gotenberg PDF renderer unresponsive
- **Detect:** Form PDF renders stall or fall back to client-side jsPDF.
- **Action:** Check the private `gotenberg` service in Railway (`GOTENBERG_URL=http://gotenberg.railway.internal:3000`). Restart `gotenberg`; queued `forms.render_pdf` jobs retry automatically up to 3 times with backoff.
