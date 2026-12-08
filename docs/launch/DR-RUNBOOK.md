# INTERNet Disaster Recovery Runbook (DR-RUNBOOK)

**Objectives**
- **RPO (Recovery Point Objective):** **24 hours** — nightly `pg_dump -Fc` encrypted with `age` to Cloudflare R2 (`backups/database/daily/YYYY-MM-DD.dump.age`, 30-day lifecycle; monthly copy on the 1st kept 365 days).
- **RTO (Recovery Time Objective):** **4 hours** — time from declaring a database/volume loss to serving verified traffic again.

---

## 1. Automated Weekly Restore Test

Every **Sunday at 03:00 Asia/Manila** (Saturday 19:00 UTC), the pg-boss job `backups.restore_test` (and the manual **Run restore test** button on `/admin/backups`):
1. Downloads the latest `database/daily/*.dump.age` from Cloudflare R2.
2. Decrypts it with `BACKUP_RESTORE_AGE_IDENTITY`.
3. Restores it into a temporary scratch database (`internet_restore_test`) via `pg_restore --no-owner --no-privileges --exit-on-error`.
4. Compares exact row counts of the 20 largest tables against the live database manifest.
5. Drops `internet_restore_test` and records a `backup_runs` row (`kind = 'restore_test'`, `status`, `duration_ms`, `mismatches`).
6. Emails all active `system_admins` if the restore or count check fails.

---

## 2. Full Production Restore Procedure (RTO <= 4 h)

### Step 1: Put the site in read-only / maintenance mode (5 min)
- If the API is still reachable, turn on `read_only` in **Admin → Controls** (`/admin/controls`) so no writes are lost during recovery.
- If the API is down, Railway will answer 503 while Postgres is being rebuilt.

### Step 2: Obtain the latest verified dump and offline age private key (15 min)
- Retrieve the offline `AGE-SECRET-KEY-...` from the project owner's secure vault.
- Download the latest `backups/database/daily/YYYY-MM-DD.dump.age` from the Cloudflare R2 backup bucket (or use the latest verified local pre-deploy dump).
- Decrypt locally:
  ```bash
  cd backend
  npm run backup:decrypt -- path/to/YYYY-MM-DD.dump.age path/to/restored.dump
  ```

### Step 3: Provision or clean the target Postgres 18 database (20 min)
- On Railway, open a tunnel to the target Postgres service:
  ```bash
  railway connect Postgres --tunnel-only
  ```
- Create a clean database (or recreate `railway` on a fresh Postgres 18 instance) and restore:
  ```bash
  pg_restore --no-owner --no-privileges --clean --if-exists --exit-on-error \
    -d "postgresql://postgres:<PASSWORD>@127.0.0.1:<TUNNEL_PORT>/railway" \
    path/to/restored.dump
  ```

### Step 4: Run migrations and verify integrity (20 min)
- Deploy or restart the API service (`npm start` runs `npm run db:migrate` automatically).
- Verify `/api/health/ready` returns HTTP `200` with `database: ok`, `storage: ok`, `queue: ok`.
- Sign in as IT Admin (with MFA) and check:
  - `GET /api/admin/audit/verify` → `ok: true`
  - `/admin/status` → database latency, migrations count, upload totals
  - `/admin/accounts` → expected active accounts present

### Step 5: Re-open writes and communicate (10 min)
- Turn off `read_only` in **Admin → Controls** (`/admin/controls`).
- Post a brief notice on `/admin/notice` informing coordinators and trainees of recovery and any data window affected (<= 24 h RPO).
- Close the Railway SSH tunnel and securely delete the decrypted `.dump` file from the operator's workstation.
