# Deploying INTERNet

Frontend on **Vercel**, backend + PostgreSQL + uploaded files on **Railway**.
Do the steps in order: the backend URL is needed to build the frontend, and
the frontend URL is needed by the backend.

## Steps waiting for you

Things only the project owner can do, kept here so none is forgotten. Each
links to its full steps below.

0. **Done 2026-11-27: the Railway settings are code.** Railway stopped
   reading `railway.json` on 1 December 2026; the settings were applied from
   `.railway/railway.ts` in both environments and the two `railway.json`
   files deleted. A settings change now goes through that file.
   (Section "Railway settings as code".)
1. **Check the content security policy in production.** It is already
   enforced (`my-pwa/vercel.json`). On the live site, open the browser's
   developer tools, sign in as each role and open a few pages: the Console
   should show no line starting "Refused to". If one appears, send it
   before changing anything. (Section "Checks after deploying".)
2. **Make the server insist on privacy consent.** A week after the deploy
   that brought the current app, set `PRIVACY_CONSENT_REQUIRED=true` on the
   production backend in Railway, then check the status card says
   "Privacy notice: Asked". (Section "Privacy notice and photo retention".)
3. **Validate the old foreign keys** (optional, after a backup). Through the
   tunnel, with the port number it prints (a bare number, never
   `127.0.0.1:PORT`, which would quietly use your local database):
   `railway connect Postgres --tunnel-only` in one terminal, then in the
   `backend` folder `railway run --service Postgres npm run db:fk-orphans <port>`,
   and only if every key shows zero orphans,
   `railway run --service Postgres npm run db:fk-validate <port> confirm`.
   (Section "Validating the foreign keys".)
4. **Set up the scheduled backups** (Iteration 15): the key pair, the
   Cloudflare bucket and token, the Railway backup service. (Section
   "Scheduled backups".)
5. **Make the PDF converter** (Plan A Task 8), staging first: plan and
   apply `.railway/railway.ts` (it adds the private `gotenberg` service),
   then set `GOTENBERG_URL` on the API. Until then the app makes its own
   PDFs, as before. (Section "Exact PDFs of the official forms".)

## 0. Put the project on GitHub

Both hosts deploy from a GitHub repository. Create a **private** repository
and push this folder. The root `.gitignore` already keeps `.env` files,
`node_modules`, build output and uploaded photos out of it.

## 1. Railway: database

1. New Project > **Deploy PostgreSQL**.

## 2. Railway: backend

1. In the same project: New > **GitHub Repo** > select the repository.
2. Service Settings > **Root Directory**: `backend`.
   `.railway/railway.ts` then supplies the rest (applied with `railway
   config apply`, section "Railway settings as code"): it runs the database
   migrations before each deploy, starts the server with `npm start`, and
   uses `/api/health/ready` as the health check.
3. Service > **Volumes** > add a volume mounted at `/data`.
4. Service > **Variables**:

   | Variable | Value |
   |---|---|
   | `DATABASE_PUBLIC_URL` | `${{Postgres.DATABASE_URL}}` (type it exactly; see the note under the table) |
   | `JWT_SECRET` | a new random value (command below) |
   | `NODE_ENV` | `production` |
   | `FRONTEND_URL` | the Vercel URL from step 3 (fill in after step 3) |
   | `PRIVATE_UPLOAD_DIR` | `/data/private-uploads` |

   With `NODE_ENV=production` the server **will not start** until
   `FRONTEND_URL` (or `CORS_ORIGINS`) names the site's address: the deploy
   log says "In production FRONTEND_URL or CORS_ORIGINS must name the
   frontend's address". On a first setup that is expected until step 3 is
   done; it then starts at the next deploy. It used to start and allow
   every origin instead.

   Generate the secret with:
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"`

   Do not set `PORT`; Railway provides it.

   `DATABASE_PUBLIC_URL` must be the **reference** `${{Postgres.DATABASE_URL}}`,
   not a copy of the address. A reference follows the database: when its
   password changes, the backend gets the new one at its next deploy. A
   pasted copy keeps the old password, and the backend stops connecting.
   Despite the variable's name, this is the database's private address,
   reachable only inside Railway, which is what the backend should use. The
   eye icon always shows the resolved address; use Edit to see whether the
   value is the reference.
5. Settings > Networking > **Generate Domain**. This is the backend URL.
6. Keep the service on **one instance** and on a plan that does not sleep.
   Deadline reminders and live notifications run inside the server process.

Optional, each can be added later:

- `CORS_ORIGINS`: extra browser addresses allowed to call the API,
  comma-separated, each starting with `https://` and with no trailing
  slash. Needed when the site answers on more than one address (for
  example an old Vercel address kept beside a new one); `FRONTEND_URL` is
  always allowed and is the address used in password-reset links. In
  production at least one of the two must be set.
- `OFFLINE_MAX_AGE_HOURS_TIME_IN` (default 12), `OFFLINE_MAX_AGE_HOURS_LUNCH`
  (default 12, out for lunch and back from lunch) and
  `OFFLINE_MAX_AGE_HOURS_TIME_OUT` (default 24), each allowed 1 to 72: how old
  a step recorded while a phone was offline may be when it arrives. Older
  ones are refused. The phone shows the same limits in its "Waiting to
  send" panel (GET /api/offline/limits).
- `OFFLINE_ACTION_MAX_AGE_HOURS` (older, allowed 1 to 72): used for any of
  the three above that is not set. Leave it unset to get the defaults.
- `SUPERVISOR_DIGEST_TIME` (default `07:30`, Philippine time): when the
  supervisors' daily summary email goes out. Needs the email settings.
- `SUPERVISOR_REPORTS_SUMMARY_TIME` (default `18:00`, Philippine time):
  from when the supervisors' evening notification of the day's daily
  reports goes out (one a day, only when an intern wrote). In the app, so
  it needs no email settings.
- `COORDINATOR_DIGEST_DAY` (default `MON`) and `COORDINATOR_DIGEST_TIME`
  (default `07:30`): when the coordinators' weekly summary of alerts goes
  out. Needs the email settings.
- `PRIVACY_CONSENT_REQUIRED` (off unless `true`): the server refuses a
  time-in from a student who has not agreed to the current privacy notice.
  The app asks either way. See "Privacy notice and photo retention" below
  before setting it.
- `PHOTO_RETENTION_DAYS` (off unless a whole number, at least 30): how old
  a decided log's time-in photo may be before it is removed. Once it is
  set, the server removes those photos **by itself every night at 02:30**
  Philippine time. **Set it before going live** (see "Privacy notice and
  photo retention" below).
- `LOGIN_MAX_FAILURES` (default 5): wrong passwords allowed on one account
  before a 15-minute lockout.
- `LOGIN_IP_MAX_FAILURES` (default 100): wrong passwords allowed from one
  network address, across all accounts, per 15 minutes. Keep it high if
  many users share one campus connection.
- Email (password recovery, deadline reminders, the summary emails), by
  one of two routes; see "Email" below. On Railway use the first.
  - Through a provider's HTTPS API: `EMAIL_PROVIDER` (`resend`),
    `EMAIL_API_KEY` (a secret) and `SMTP_FROM` (the sender).
  - Through SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`,
    `SMTP_FROM`.
  With neither, "Forgot password" reports that email is not configured.
- Browser push notifications: `WEB_PUSH_VAPID_PUBLIC_KEY`,
  `WEB_PUSH_VAPID_PRIVATE_KEY`, `WEB_PUSH_SUBJECT`. Generate the key pair
  with `npx web-push generate-vapid-keys`. Set all three or none.
- Object storage instead of the volume, one of:
  - a bucket on Cloudflare R2: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
    `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (see "Keeping uploaded files in
    a bucket" below);
  - Azure Blob Storage: `AZURE_STORAGE_CONNECTION_STRING`,
    `AZURE_STORAGE_CONTAINER`.

### Email

Railway closes the SMTP ports (25, 465, 587, 2525) to outbound traffic on
the Hobby plan and below, so the SMTP route cannot send from the hosted
backend there. The server therefore also sends through an email
provider's HTTPS API, which works on every plan. Resend is the provider
built in.

What it needs, in this order:

1. **A domain you own.** A provider only sends from a domain whose DNS you
   can edit. `internet-psu.vercel.app` is Vercel's, so it cannot be used.
   Without a domain of your own, a provider's test mode will only deliver
   to the address you signed up with, which is enough to try it and not
   enough for students.
2. **The domain verified with the provider.** In Resend: Domains > Add
   Domain. It shows the exact DNS records to add at your DNS host; copy
   them from there, do not type them from memory. They are:
   - **DKIM**: a TXT record the provider generates (a long key).
   - **SPF**: a TXT record on the sending subdomain that names the provider
     as allowed to send, with the MX record that goes with it.
   - **DMARC**: one TXT record at `_dmarc.<your domain>`. To start:
     `v=DMARC1; p=none;` (report only). Tighten it later.
   Wait until the provider shows the domain as verified.
3. **An API key** from the provider, with permission to send only.
4. **Three variables on the backend service**: `EMAIL_PROVIDER` = `resend`,
   `EMAIL_API_KEY` = the key (keep it hidden; never paste it into a chat or
   a screenshot), and `SMTP_FROM` = the sender, on the verified domain, for
   example `INTERNet <no-reply@your-domain>`.
5. **`FRONTEND_URL`** must already be the site's address: the reset link in
   the email is built from it.
6. Redeploy, then test: on the sign-in page choose "Forgot password", ask
   for a reset to an address you can read, and open the link in the email.
   If nothing arrives, the backend's Deploy Logs have a line starting
   `SEND PASSWORD RESET EMAIL ERROR` with the provider's reason. The log
   never contains the key or the address it was sent to.
7. **The daily number.** Also set `EMAIL_DAILY_LIMIT` to what your plan
   allows in a day. On Resend's free plan that is `100` (3,000 a month,
   100 a day, up to 3 domains; read from resend.com/pricing on 14 October
   2026, so check it again when you sign up). With it set, the server
   counts each email, stops reminders and summaries at four fifths of the
   number, and keeps the rest for password resets. Without it, a busy
   morning of deadline reminders can use the whole day and a student's
   reset email is then refused by the provider.
8. **See that it is on, without reading logs.** Sign in as a coordinator
   and open Profile. "What is switched on" says whether email is on, how
   many were sent today, and has **Send me a test email**, which sends
   one to your own account's address.

**Without a domain of your own** email cannot reach students, on any
provider. That is not a fault to fix here: leave email off. Nothing else
depends on it. A coordinator resets a student's or supervisor's password
from that person's row, and every reminder still appears in the app (and
on phones, once push is on).

If both this and the five `SMTP_*` are set, the provider's API is used.

## Railway settings as code (run by you, once, before 1 December 2026)

Railway stops reading `railway.json` files on 1 December 2026. Until now the
API's settings were in `backend/railway.json` (migrations before each
deploy, the ready check, restart on failure) and the backup service's in the
root `railway.json` (its Dockerfile, the 01:30 Manila schedule, no
restarts). They are now in `.railway/railway.ts`, which describes the whole
Railway project: the API, Postgres, both volumes, and the backup service in
production. Variables are not in it: every secret stays in the dashboard.

`railway config plan` only looks; `railway config apply` changes Railway.
Because the file describes the whole project, an apply deletes anything the
file leaves out: never apply a plan that says anything "to destroy".

In PowerShell, from the repository root (the folder with `.railway`). The
first line works around the CLI's own version check, which cannot run the
npm-installed `railway` on Windows:

```powershell
npm install
$env:_ = "$env:APPDATA\npm\node_modules\@railway\cli\bin\railway.exe"
railway link --project 2dc65d25-6681-46ea-b663-521af3c53316 --environment staging --service INTERNet_updated
railway config plan
```

The plan must read `Plan: 0 to add, 1 to change, 0 to destroy`, the change
setting the API's health check, timeout, pre-deploy command, restart policy
and start command. Then:

```powershell
railway config apply
```

Then the same for production:

```powershell
railway environment production
railway config plan
```

It must read `Plan: 0 to add, 3 to change, 0 to destroy`: the API as on
staging, and the backup service's builder, Dockerfile, schedule, restart
policy and start command. Then `railway config apply`.

**After both:** the dashboard holds what the files held, so the files can go.
(Done 2026-11-27: both applied, both `railway.json` files deleted.) After
such a change, check that staging still deploys and `/api/health/ready`
answers, and the next morning that the backup ran (Profile settings > What
is switched on > Database backup).

**From then on,** a change to a service's settings is made in
`.railway/railway.ts` and applied with plan, then apply, in each
environment; a change made only in the dashboard is undone by the next
apply.

## 3. Vercel: frontend

1. Add New > Project > import the same repository.
2. **Root Directory**: `my-pwa`. Framework preset: Vite.
3. Environment Variables: `VITE_API_URL` = the Railway backend URL from
   step 2.5, starting with `https://` and with no trailing slash.
4. Deploy. Copy the resulting URL into `FRONTEND_URL` on Railway (step 2.4)
   and redeploy the backend.

`VITE_API_URL` is read when the site is built. After changing it, redeploy.

`my-pwa/vercel.json` sets the site's security headers. Its
`Content-Security-Policy` header (enforced since commit 51549d6) names the
backend addresses the site may call (`connect-src`). **If the backend URL
ever changes, change it there as well as in `VITE_API_URL`**: a mismatch
stops the site reaching the API, with a "Refused to connect" line in the
browser console.

## Which branch deploys

Both hosts deploy the `main` branch, automatically, on every push (Vercel:
Settings > Environments > Production > Branch Tracking; Railway: service >
Settings > Source). A push to `main` therefore rebuilds the site, rebuilds
the backend, and runs any new database migration. Take a backup first when
the push contains a migration (see Backups).

## Checks on every push (GitHub Actions)

`.github/workflows/ci.yml` runs on every push: it starts a throwaway
PostgreSQL, applies the migrations, seeds the demo accounts, starts the API
and runs the API tests; separately it builds and lints the site; and a
third job drives the built site in a real browser (the tests in `e2e/`).
It needs no secrets. The result shows on the repository's Actions tab and as a tick
or cross beside each commit.

By default a failing run does **not** stop a deploy. To make it stop one:

- Railway: service > Settings > Source > turn on **Wait for CI**.
- Vercel: Settings > Git; look for the option to wait for GitHub checks
  before a production deployment. (Not confirmed on the Hobby plan. If it
  is not offered, Railway's switch still protects the backend and its
  migrations, and a red cross on GitHub is the signal not to trust the
  site build.)

Turn these on only after the workflow has passed once on `main`.

### Running the end-to-end tests yourself

They need the API and the built site running on this machine, with the
demo accounts (`npm run db:seed-demo` in `backend`; run it again after
pulling, since it now also makes a second demo intern for the team-task
journey). They write records (a journal, a holiday, a team and its task)
and clear them afterwards, and refuse to run against anything that is not
this machine. Two things cannot be cleared through the site and stay in
the local database: a task once it has been submitted, and notes between
a supervisor and the coordinator.

1. In `backend`: `npm run dev`
2. In `my-pwa`: `npm run build`, then `npm run preview` (the site on port 4173)
3. In `e2e`: `npm install` once, then `npm test`

If the API is not on port 5000, say where it is first:
`$env:E2E_API_URL = "http://127.0.0.1:5001"` (PowerShell). The site must
have been built to call that same address.

## 4. First login

1. Open the Vercel URL and log in as the coordinator created by the
   migration (credentials are in `CHANGES.md`).
2. The system immediately asks for a new password and blocks everything
   else until it is set, because the default one is published in this
   repository. Do this before sharing the URL with anyone.
3. Create supervisor and student accounts from the coordinator screens.
   Each starting password must have at least 12 characters with an
   uppercase letter, a lowercase letter and a number. Every new account is
   asked to replace its starting password at first login.

Changing a password signs that account out on all other devices.

The demo accounts from `npm run db:seed-demo` are for local testing only;
the script refuses to run against a hosted database.

## Backups

There are two things to back up: the **database**, and the **uploaded
files** (attendance photos, evidence, documents), which live on the `/data`
volume and are not in a database dump.

Railway's own backups (volume > **Backups** tab: manual, scheduled,
point-in-time) need the Pro plan. On Pro, set a daily schedule on both the
Postgres volume and the backend volume and skip the manual steps below. On
the trial or Hobby plan, set up the scheduled backups below; until then the
manual steps are the only backup there is.

Take a backup **before every deploy that contains a migration**, and keep
the files somewhere other than one laptop. Both contain personal data:
never commit them (`*.dump` and `backend/backups/` are git-ignored) and
never share them in a chat.

### Scheduled backups (set up by you, once)

**Not set up yet.** The code is ready (Iteration 15); nothing has been
done on Railway or Cloudflare. Until these steps are done, the manual
backups below are still the only ones.

What it does once set up:

- **Every night at 01:30 Philippine time** a small Railway service of its
  own dumps the database (`pg_dump -Fc`) over Railway's private network,
  **encrypts** it with a public key, and uploads it to a private Cloudflare
  R2 bucket. On the 1st of the month the same file is also kept as that
  month's copy.
- **Once a week**, between 02:30 and 05:00, the backend packs every
  uploaded file (photos, documents) into one encrypted ZIP in the same
  bucket, as long as the files are on its volume. Once uploads are moved to
  a bucket ("Keeping uploaded files in a bucket"), this stops by itself.
- The bucket deletes old copies by itself: nightly ones after 30 days,
  monthly ones after a year, weekly upload packs after 35 days.
- Every run is recorded. **Profile settings > What is switched on** shows
  the last good backup, any failure and its reason, and turns amber when a
  night was missed. It also asks for a restore drill once a month.

Only you can open a backup: it is encrypted to a key whose private half
never goes to Railway or Cloudflare. **Lose that private key and every
backup is unreadable.**

**1. Make the key pair** (on your computer, in the `backend` folder):

```
npm run backup:keygen
```

It prints a **public key** (`age1…`) and a **private key**
(`AGE-SECRET-KEY-…`). Save the private key in a password manager **and**
on paper kept somewhere safe, then clear the window. Never paste it into
Railway, a chat, an email or the repository. Keep the public key for step 4.

**2. Make the bucket** (Cloudflare dashboard > R2):

1. Create bucket: name `internet-backups`, location Automatic. Leave
   public access **off**.
2. In the bucket: Settings > Object lifecycle rules > Add rule, four times:

   | Rule name | Prefix | Action |
   |---|---|---|
   | nightly | `backups/database/daily/` | Delete objects 30 days after upload |
   | monthly | `backups/database/monthly/` | Delete objects 365 days after upload |
   | uploads | `backups/uploads/weekly/` | Delete objects 35 days after upload |
   | unfinished | (whole bucket) | Abort incomplete multipart uploads after 1 day |

**3. Make a token for this bucket only** (R2 > Manage API tokens > Create
API token): permission **Object Read & Write**, applied to **Specific
bucket: internet-backups**. It shows an **Access Key ID** and a **Secret
Access Key** once; your **Account ID** is on the R2 overview page. Put them
straight into Railway in step 4; do not save them anywhere else and never
paste them into a chat.

**4. Add the backup service** (Railway, the production project):

1. New > GitHub Repo > this repository. Rename the new service `backup`.
2. Service > Settings:
   - Source > **Root Directory**: `/` (the repository root, not `backend`).
     The API service keeps `/backend`. The rest is in `.railway/railway.ts`
     (the `backup` service, production only; applied with `railway config
     apply`, section "Railway settings as code"): it builds `backup.Dockerfile` (Node
     and PostgreSQL 18's `pg_dump`), runs `npm run backup:database`, on the
     cron schedule `30 17 * * *` (17:30 UTC is 01:30 in the Philippines),
     and never restarts a run that ended.
   - Networking: add **no** public domain; it needs none.
3. Service > Variables (type the names exactly; the values from steps 1 and 3):

   | Variable | Value |
   |---|---|
   | `BACKUP_DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (typed exactly: Railway fills in the private address) |
   | `BACKUP_R2_ACCOUNT_ID` | the Account ID |
   | `BACKUP_R2_ACCESS_KEY_ID` | the token's Access Key ID |
   | `BACKUP_R2_SECRET_ACCESS_KEY` | the token's Secret Access Key |
   | `BACKUP_R2_BUCKET` | `internet-backups` |
   | `BACKUP_AGE_RECIPIENT` | the public key, `age1…` |

4. Deploy. A cron service only runs at its time. To see it work the same
   day, change the schedule to a few minutes from now (in UTC) in
   Settings > Cron Schedule, wait for the run, then set it back to
   `30 17 * * *`.

**5. Add the weekly uploads pack to the backend** (Railway, the backend
service > Variables): the same five `BACKUP_R2_*`/`BACKUP_AGE_RECIPIENT`
variables as in step 4 (not `BACKUP_DATABASE_URL`). To pack once right
away instead of waiting for the night: `railway ssh` into the backend
service, then `npm run backup:uploads-now`.

**6. Check** the next morning: Profile settings > What is switched on >
**Database backup** says "On" with last night's time and size. If it says
"Missed" or shows a failure, the line says why; the backup service's
Deployments tab on Railway has the full log (it never prints the
password or the keys). In Cloudflare, the bucket shows
`backups/database/daily/<date>.dump.age`.

Cost: Cloudflare R2 is free up to 10 GB stored a month. Thirty nightly
dumps plus twelve monthly ones of today's database are a few megabytes; the
weekly upload packs are the size of the uploads folder, five weeks of them.

### Database (run by you)

You need the Railway CLI and the PostgreSQL client tools (the same major
version as the hosted database, or newer). Once only, in the `backend`
folder:

```
npm i -g @railway/cli
railway login
railway link
```

`railway link` asks which project, environment and service: choose the
project, `production`, and the backend service.

Then, each time you want a backup, use two terminals in the `backend`
folder. The database has no public address (the safer setting), so the
first terminal opens an encrypted tunnel to it:

```
railway connect Postgres --tunnel-only
```

Leave it running. It says which local port it is listening on. Its output
may include a connection string with the password in it: read the port
number, and do not copy or screenshot the rest. In the second terminal,
with that port number in place of 12345:

```
railway run --service Postgres npm run db:backup-production 12345
```

When it finishes, press Ctrl+C in the first terminal to close the tunnel.
The port is the only thing to fill in. It writes
`backend/backups/internet-production-<date>-<time>.dump` and prints its
size. It only reads, and takes seconds.

How it works, and why not a plain `pg_dump` of `DATABASE_PUBLIC_URL`: the
backend reaches the database at `postgres.railway.internal`, an address
that exists only inside Railway, so a dump aimed at it from a laptop fails
with "could not translate host name". The script goes through the tunnel
instead and takes the user, database name and password from the Postgres
service itself, so none of them is typed or shown. **Never paste the connection string into a command or a chat: it
contains the database password.**

Railway can also give the database a public address (Postgres service >
Settings > Networking > Add Public Access), after which the command works
without `--host` and `--port`. Avoid it: anyone with the connection string
can then reach the database from anywhere.

### Uploaded files (run by you)

**Not yet tried against the hosted volume.** The packing script has been
run on a local folder only, and the download command is from Railway's CLI
reference. Do it once while nothing depends on it, and tell me what each
step printed.

1. Open a shell in the backend service (`railway ssh`, or right-click the
   service in the dashboard > Copy SSH Command) and pack the uploads:
   `npm run uploads:backup`
   It only reads the uploads. It prints how many files there are, and the
   name and size of one archive written beside the uploads folder, for
   example `/data/internet-uploads-20261012-093000.tgz`.
2. Back on your machine, download that one file from the volume, using the
   name the script printed:
   `railway volume files download /internet-uploads-20261012-093000.tgz ./internet-uploads-20261012-093000.tgz`
   (`railway volume browse /` shows what is on the volume if the path is
   not found.)
3. Check it opens: `tar -tzf internet-uploads-20261012-093000.tgz` lists the
   files, and the count should match what step 1 printed (plus one line
   for the folder itself).
4. In the service shell again, remove the archive so it does not use up the
   volume: `rm /data/internet-uploads-*.tgz`

The archive holds photos of faces and submitted documents. Keep it
somewhere other than your laptop, and never share it.

### Restore drill

A backup that has never been restored is not yet a backup. Do this once a
month; the status card reminds you.

**A scheduled backup** is encrypted. Download the newest
`backups/database/daily/<date>.dump.age` from the bucket (Cloudflare > R2 >
`internet-backups` > the file > Download), save your private key in a file
(one line, `AGE-SECRET-KEY-…`) and open the backup in the `backend` folder:

```
npm run backup:decrypt -- C:path	o6-10-17.dump.age C:path	okey.txt
```

It writes `2026-10-17.dump` beside it. Delete the key file when done.

Then restore the dump into a scratch database on your own machine and run
the tests against it:

```powershell
$bin = "C:\Program Files\PostgreSQL\18\bin"
& "$bin\createdb.exe" -U postgres internet_restore
& "$bin\pg_restore.exe" -U postgres -d internet_restore --no-owner --no-privileges --exit-on-error .\internet-prod-XXXX.dump
```

Then start the API against it on a spare port
(`DATABASE_PUBLIC_URL=...localhost.../internet_restore`, `PORT=5002`) and
compare a few row counts with production. Drop the scratch database when
done: it holds real personal data.

Finally, record it: Profile settings > What is switched on > **Record a
drill**, with a line on what you restored and checked.

This drill was run on 2026-10-10 with a local dump (made by
`npm run db:backup-local`): restore succeeded, row counts and the 16 applied
migrations matched, and all API tests passed against the restored copy.

### Local backup

`npm run db:backup-local` (in `backend`) dumps the local database and copies
the local upload folder into `backend/backups/`. It refuses any database
that is not on this machine. Options: `-- --out <folder>` and
`-- --pg-bin <folder with pg_dump>`.

## Changing the database password

Do this if the password may have been seen by someone who should not have
it. It is part of the connection address, so a screenshot of that address
is enough. Expect a minute or two when nobody can sign in.

1. Backend service > Variables > `DATABASE_PUBLIC_URL` > Edit: confirm the
   value is `${{Postgres.DATABASE_URL}}`. If it is a pasted address, replace
   it with that reference, let the backend deploy, and check that sign-in
   still works.
2. Postgres service > Database > Credentials (it may be named Config) >
   **Regenerate password**. Never edit `PGPASSWORD` or `POSTGRES_PASSWORD`
   by hand: that changes the variable, not the real password, and nothing
   can connect afterwards.
3. Redeploy the backend: Deployments > the Active one > three dots >
   Redeploy. Railway may not offer this by itself.
4. In the new deployment's Deploy Logs, look for
   `Database migrations completed.` and `Backend running on port`, with no
   `password authentication failed`. Then sign in on the site;
   `/api/health` does not touch the database, so it is not proof.

Carried out this way on 10 October 2026. The backup command needs no
change; it reads the password from Railway each time.

## The service worker, and what to do if it goes wrong

The site installs a service worker (`/service-worker.js`, built from
`my-pwa/src/service-worker.ts`). It keeps a copy of the app's own files so
the app opens with no connection, keeps the face-tracking files after
their first download, and shows push notifications. It never stores
anything from the API.

After a deploy, people who already have the site open see "Update
available" with a **Reload** action; the new version takes over only when
they press it, or the next time they open the site after closing all its
tabs.

**If a deploy leaves people stuck** (an old version that will not update,
or pages that will not load), publish the kill switch:

1. Vercel > Settings > Environment Variables: add `SW_KILLSWITCH` with the
   value `true` for Production.
2. Redeploy (Deployments > the latest > Redeploy).
3. Each device that opens the site then removes its service worker and
   everything it stored, and reloads from the network. The app keeps
   working, without offline use.
4. When the fault is fixed, delete `SW_KILLSWITCH` and redeploy. Devices
   install the normal worker again on their next visit.

Unset, `SW_KILLSWITCH` does nothing.

## Running a data script on the hosted database (run by you)

The data scripts (`db:hash-legacy-passwords`, `director:create`, `db:backfill-companies`, `db:backfill-programs`,
`db:backfill-notification-links`, `db:fk-orphans`, `db:fk-validate`,
`privacy:purge-photos`) reach the
hosted database the
way the backup does: through a tunnel, with the Railway CLI supplying the
database's settings, so nothing is typed in and no password is shown.

1. Take a backup first (see "Backups").
2. In one terminal, open the tunnel and leave it running. It prints a port
   number. It also prints the password: do not screenshot that window.
   `railway connect Postgres --tunnel-only`
3. In a second terminal, in `backend`, run the script with that port. This
   only lists what it would do:
   `railway run --service Postgres npm run db:backfill-companies PORT`
4. To make the changes, add the word `confirm` after the port:
   `railway run --service Postgres npm run db:backfill-companies PORT confirm`
5. Close the tunnel with `Ctrl+C`.

The bare word `confirm` is used instead of `--confirm` because PowerShell
and `railway run` between them drop the `--` that a flag needs. To run a
script on the staging database instead, add `--environment staging` to
both `railway` commands.

This form has been tried against a local database standing in for the
tunnel, not yet against the host. `privacy:purge-photos` is the exception:
the photos are on the server's own disk, so it still has to run there.

## Linking students to programs (run by you, once per database)

Migration 037 adds program records and 038 fills them in. A student whose
program text is already a program's name or short code ("BSIT", "BS
Information Technology") is linked the next time their account is saved,
and new students link themselves. Students who were there before, and
spellings that match nothing ("BS Info Tech"), are linked by
`db:backfill-programs`. It is run the same way as any data script above:
on **staging first**, on test data; on **production after "make it live"**,
with a fresh backup already taken.

1. Open the tunnel (for staging add `--environment staging` to both
   `railway` commands):
   `railway connect Postgres --tunnel-only`
2. In a second terminal, in `backend`, list what it would do. Nothing is
   changed:
   `railway run --service Postgres npm run db:backfill-programs PORT`
   It prints every spelling of the program typed on students, how many
   students carry it, and the program it proposes. "exact" means the
   spelling is a program's name or short code. "no proposal" means it will
   be left alone.
3. For each "no proposal" spelling you want linked, add a line to
   `backend/src/scripts/program-mapping.json` on your computer. It maps a
   spelling to a program's name or short code:
   `{ "mappings": { "BS Info Tech": "BSIT", "Information Technology": "BSIT" } }`
   Run step 2 again and check those rows now say "mapped". A spelling you
   are not sure of is better left out: it can be set on the student's form.
4. Apply it:
   `railway run --service Postgres npm run db:backfill-programs PORT confirm`
   It says how many students were linked. Running it again links nobody.
5. Close the tunnel with `Ctrl+C`.

It only sets which program a student is linked to. The program text on
each account, and majors and blocks, are not touched: majors and blocks
are set on the Programs page or the student's form. The mapping file holds
no personal data and is read from your computer; whether to commit your
edits to it is up to you.

Tried here against a local database with a correct and an incorrect
mapping file. Not yet tried through the tunnel.

## Validating the foreign keys (optional, run by you)

Migration 006 added 15 foreign keys as `NOT VALID`: the database enforces
them for every new or changed row, but has never checked the rows that
existed before. Two scripts deal with those rows. Neither is part of the
deploy.

1. Take a database backup (above).
2. Open the tunnel in a second terminal (see "Running a data script on the
   hosted database"): `railway connect Postgres --tunnel-only`, and note
   the port it listens on. Each command below takes that port as a bare
   number; `127.0.0.1:PORT` would quietly use your local database.
3. Report, read-only, from the `backend` folder:
   `railway run --service Postgres npm run db:fk-orphans <port>`
   It lists each unvalidated key and how many rows point at a missing
   parent.
4. Dry run: `railway run --service Postgres npm run db:fk-validate <port>`
   prints the statements it would run.
5. Apply: `railway run --service Postgres npm run db:fk-validate <port> confirm`
   validates only the keys with zero orphans and skips the rest. It is safe
   to run again.

If a key has orphans, do not delete rows to make it pass; send the report
and decide what those rows should point at first.

## Phone checks after a Phase 2 deploy

These were tested in desktop Chrome with a simulated phone, not on real
devices. Do them once on an Android phone (Chrome) and once on an iPhone
(Safari), with a test student account.

**Installing**
1. Android: open the site, sign in, open Profile. An "Install INTERNet"
   card shows; install from it. The icon appears on the home screen and
   opens without the browser's address bar.
2. iPhone: the sign-in page shows "Add INTERNet to your Home Screen".
   Follow the steps. Open the app from the Home Screen icon.
3. Long-press the icon (Android): Today's attendance, Tasks and
   Notifications are listed, and each opens the right page.

**Offline**
4. Open Today, Attendance, Tasks and Schedule once with a connection.
5. Turn on airplane mode and reopen the app. It opens, and each of those
   pages shows "Showing saved data from <time>".
6. Time in with a connection. Then, in airplane mode, press Start break.
   The app says it is saved on the phone and the panel says 1 step is
   waiting. Close and reopen the app: the break still shows.
7. Turn airplane mode off. Within a few seconds the app says the step was
   sent. As the supervisor, open that log: it says "Recorded while
   offline", and the break time is when the button was pressed.
8. In airplane mode with no log today, the Time in button is unavailable
   and the panel explains why.

**Camera**
9. Time in on each phone. The camera check runs, and the screen does not
   dim while you follow the prompts.

**Updates**
10. With the app open, deploy any change. Leave the app, wait a minute and
    come back to it: "Update available" shows. Press Reload: the app
    reloads once and the message is gone.

**A shared phone** (the data-safety check)
11. Sign in as student A, open the pages in step 4, type a few words in a
    report description without sending it, then sign out.
12. Turn on airplane mode. Open the app: it must show the sign-in page and
    nothing of student A.
13. Turn airplane mode off, sign in as student B, open Report: the
    description field must be empty.

**Notifications** (only once the three `WEB_PUSH_*` variables are set)
14. Android: accept the notification prompt, then have a supervisor verify
    a log. A notification arrives with the app closed; tapping it opens the
    right page.
15. iPhone: the prompt appears only in the app opened from the Home Screen.

Write down any step that does not behave as described, with the phone and browser used.

## Privacy notice and photo retention

**The notice.** A student is shown the privacy notice when they first tap
Time in, and agrees before the camera opens. The text is in
`backend/src/services/privacy.ts`. As shipped it is a draft, and the app
says so above it. To put the approved text in: replace the sections, fill
in the two bracketed gaps (how long records are kept, and the Data
Protection Officer's contact), set `placeholder` to `false`, and change
`version`. Changing the version asks every student to agree again.

**Making the server insist.** By default only the app asks. A phone that
still holds a copy of the app from before the notice would otherwise be
unable to time in, with no way to agree. Once everyone has the current app
(a week after the deploy is a safe wait), set `PRIVACY_CONSENT_REQUIRED` to
`true` on Railway and the server refuses a time-in without consent.

**Removing old photos (automatic once set).** Off until
`PHOTO_RETENTION_DAYS` is set. **It must be set before going live**: with
it unset, time-in photos are kept with no limit. Choose the number of days
with the university (at least 30), and say the same in the privacy
notice's retention text.

Once it is set, the server removes every time-in photo older than that
**by itself, each night at 02:30** Philippine time
(`backend/src/services/photoPurge.ts`, from the server's own scheduler).
It keeps the log, its times and its hours, and touches only logs that are
Verified or Rejected. Each night's run is a row in `photo_purge_runs`
(one per date, even with two copies of the server). With the variable
unset nothing runs and nothing is recorded.

Before setting it the first time, back up the uploaded files (see
"Uploaded files" above): the first night removes every photo already past
the limit.

To see or run it by hand (optional):

1. Open a shell in the backend service (`railway ssh`). While the photos
   are on that server's disk, the script cannot do this from a laptop.
2. `npm run privacy:purge-photos` prints how many photos are older than
   the limit and removes nothing.
3. `npm run privacy:purge-photos -- --confirm` removes them now instead of
   waiting for the night.

The script has been run on a local database only, not on the host.

## Before a Round 2 release goes live

As of 14 October 2026 the release also carries migrations 046
(`removed_records`), 047 (`email_daily_counts`), 048
(`problem_reports`), 049 (one new column on `attendance`, empty for
every existing log) and 050 (`attachments`). All but 049 are each a new
table and nothing else, so the backup taken before going live must be taken after
this note was written. No new
variable and no platform setting is needed for it.

Round 2 (migrations 036 to 045) reaches the test site first and the live
site second. In order:

1. "push": `ui-redesign` deploys to the test site and its own backend.
   Wait for Railway staging to go green; the migrations run by themselves.
2. On the staging backend, check Variables has `NODE_ENV` =
   `production`. A diagnostic route (`/api/test-db`) answers when it is
   anything else.
3. Run the program backfill on staging, dry run first ("Linking students
   to programs" above).
4. Walk the three portals on the test site at phone and desktop width.
   The list of pages is in `docs/AUDIT-2026-10.md`, "Round 2 review",
   R1. The demo accounts are not on staging: use accounts made there.
5. The phone checks, on a real Android phone and an iPhone (the same
   section, R6).
6. Take a fresh production database backup ("Backups" above).
7. "make it live": `main` is fast-forwarded and both hosts deploy. Wait
   for Railway production to go green, then run the program backfill on
   production.

The backend may deploy before the frontend: the frontend from before
Round 2 was run against the new backend and schema, and its own tests
pass.

## Checks after deploying

- As coordinator, Documents > Download as ZIP with a block chosen: the ZIP
  opens and its files are named student, requirement, original name. The
  server refuses more than 500 files or 500 MB in one ZIP and says so.

- `https://<backend>/api/health` returns `{"status":"ok"}`.
- Refreshing a page such as `/student/dashboard` reloads it, not a 404.
- A time-in shows the correct Philippine time.
- Upload a document, redeploy the backend, and confirm it still downloads.
- In the browser's developer tools (Network > the page > Response
  Headers): `Permissions-Policy` includes `camera=(self)` and
  `Content-Security-Policy` is present. In the Console, sign in and open a
  few pages: a line starting "Refused to" names something the policy
  blocked, and is a fault to report.
- On a phone, tap Time in: the camera opens, the prompts appear, and the
  photo is taken by itself. (The camera needs https, which both hosts
  provide. The Vercel build copies the face-tracking files itself.)

## Turning push notifications on

Push is built and stays off until the backend has three variables. It
costs nothing and needs no account anywhere: the browser makers' own
services deliver the notifications. Do the test site first, then the live
site, each with **its own** key pair.

1. On your own computer, in the `backend` folder, run:

   ```
   npx web-push generate-vapid-keys
   ```

   It prints a public key and a private key. Do not paste either into a
   chat, a commit or a screenshot. The private key is a secret.
2. Railway → the **staging** backend service → Variables → add:
   - `WEB_PUSH_VAPID_PUBLIC_KEY`: the public key
   - `WEB_PUSH_VAPID_PRIVATE_KEY`: the private key
   - `WEB_PUSH_SUBJECT`: `mailto:` followed by an address you read, for
     example `mailto:` and the coordinator office's address. The push
     services use it only to reach whoever runs the server.

   All three, or none: with one or two the backend refuses to start and
   says which are missing. Railway redeploys by itself.
3. Check it: open
   `https://internetupdated-staging.up.railway.app/api/push/vapid-public-key`
   in a browser. Before, it answers "not configured". After, it shows the
   public key (which is safe to see).
4. On a phone, open the test site, sign in, go to **Profile →
   Notifications → This device → Turn on for this device**, allow the
   browser's question, then press **Send a test**. A notification titled
   "INTERNet test notification" should arrive within a few seconds, also
   with the app closed. On an iPhone this only works in the app opened
   from the Home Screen.
5. Repeat steps 1 to 4 for the **production** backend with a new key
   pair, when you are ready.

**Replacing the keys later** is safe: each device makes a new
subscription by itself the next time the app is opened on it. Until then
that device gets nothing, so do it at a quiet hour.

**Turning push off again:** delete the three variables. The app stops
offering it and the in-app notification list is unaffected.

**What a notification shows.** The same title and sentence as the in-app
notification, on the phone's lock screen. It can name a task or a
student. Someone who does not want that turns it off per kind of
notification, or for the device, in Profile.

**Checked on 13 October 2026**, on this computer with throwaway keys and
desktop Chrome: turning on, a test, a real "New task assigned"
notification opening `/task`, turning off, and a device recovering after
the keys were replaced. **Not checked:** any phone, Safari, Firefox, or
delivery with the app fully closed.

## Keeping uploaded files in a bucket

Time-in photos, documents and task files are on the backend's own disk
(a Railway volume). A volume has no backup of its own. A bucket on
Cloudflare R2 keeps them somewhere durable instead.

**Before you start, two things to know.**
- R2's free allowance is 10 GB of storage a month, 1 million writes and
  10 million reads, with no charge for downloads (read from
  developers.cloudflare.com/r2/pricing on 14 October 2026). A year of
  photos for a few hundred students fits well inside it.
- Cloudflare may ask for a payment card to turn R2 on, even for the free
  allowance. I could not confirm this from their pages; you will see it
  when you try. If you would rather not give one, stay on the volume and
  keep using `npm run uploads:backup`.

**Steps, test site first.**

1. In the Cloudflare dashboard: R2 → Create bucket. Name it, for
   example, `internet-files-staging`. Leave it private (the default).
   Do not turn on public access or a public address: files are only ever
   read through the backend, which checks who is asking.
   **Lifecycle rules:** add only one, "Abort incomplete multipart uploads
   after 1 day". Never a rule that deletes objects after some days, as the
   backup bucket has: here that would delete students' photos and
   documents. (Old time-in photos are removed by the photo clean-up,
   which also updates the records.)
2. R2 → Manage API tokens → Create API token. Permission: **Object Read
   & Write**, limited to that one bucket. It shows an Access Key ID and a
   Secret Access Key once. Do not paste either into a chat, a commit or a
   screenshot.
3. Railway → the **staging** backend → Variables → add all four:
   `R2_ACCOUNT_ID` (your Cloudflare account id, shown on the R2 page),
   `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (the
   bucket's name). With only some of them set the backend refuses to
   start and its log names the missing ones. Do not also set the Azure
   variables: with both, it refuses to start.
4. When Railway has redeployed, sign in to the test site as a
   coordinator → Profile → **What is switched on** → Uploaded files
   should say "Object storage". Press **Check file storage**. It writes a
   small file to the bucket, reads it back and removes it, and says so.
   If it fails, the backend's log has a line starting
   `STORAGE CHECK ERROR` with Cloudflare's reason.
5. Upload a real document as a student and open it again.

**Files uploaded before the switch** stay on the volume and still open:
the backend looks in the bucket first and on the disk second. To move
them into the bucket as well, on the server:

```
railway ssh
npm run uploads:copy-to-bucket
```

That only counts. To copy:

```
npm run uploads:copy-to-bucket -- --confirm
```

It skips what is already in the bucket, reads each copy back before
counting it, never deletes anything from the volume, and can be run
again. Keep the volume until you have seen it report nothing left to
copy.

**Going back** is deleting the four variables. New files then go to the
volume again; files that went to the bucket meanwhile would no longer be
found, so copy them back out first or do not go back.

**Production** is the same with its own bucket and its own token. Take
an uploads backup first (`npm run uploads:backup`).

**Checked on 14 October 2026**, on this computer, against a stand-in
bucket that speaks the same protocol: a new upload goes to the bucket
and not the disk, opens again, an older file on the disk still opens,
the check button, and the copy script (count, copy, run again).
**Not checked:** Cloudflare R2 itself. No account was used. The first
real proof is step 4 above.

## The official form templates' files (automatic; nothing to run)

Migration 102 records the 24 official PSU forms (version 1.0 of each, waiting
for the Director's approval) without their files. The files themselves
(`backend/seed-templates/*.docx`) are put in the private file store by the
**server when it starts** (`backend/src/templates/seed.ts`), not by
`npm run db:migrate`:

- On Railway, `db:migrate` is the pre-deploy command. It runs in a separate
  container that does not have the `/data` volume, so a file written there
  would be lost while the database said it was stored. The server's own
  container has the volume (or the bucket, when the four `R2_*` settings are
  set), so the files are written there.
- Each start checks every seeded file is really in the store. A file that has
  gone missing is stored again under the **same key** when the file in
  `seed-templates/` is the one recorded (same sha256). A different file is
  never put under the key: the log says so (`Form template seeding problem:`),
  and the version stays without its file until someone looks.
- A purged version is left alone. Seeding never stops the server from starting
  or serving; a failure is logged and the next start tries again.
- Works the same with the files on the disk (`PRIVATE_UPLOAD_DIR`, `/data` on
  Railway) and in a bucket.

To run it by hand, where the file store is mounted (the API service's shell on
Railway, or locally):

```powershell
cd backend
npm run templates:seed
```

It prints what it stored or put back, and exits 1 when an entry had a problem.

## Exact PDFs of the official forms (run by you, once per environment)

A trainee's form that is filled from a published template can be saved as a
PDF made on the server from the university's own Word file (Plan A Task 8,
`backend/src/templates/pdf.ts`). The conversion is done by Gotenberg
(`gotenberg/gotenberg:8.40.0`, LibreOffice inside), a service of its own on
Railway's private network: it has no public address. Without it, or before
`GOTENBERG_URL` is set, the app makes its own PDF in the browser, exactly as
before; nothing else changes.

1. Staging first. From the repository root, as in "Railway settings as code":

   ```powershell
   railway link --project 2dc65d25-6681-46ea-b663-521af3c53316 --environment staging --service INTERNet_updated
   railway config plan
   ```

   The plan must read `Plan: 1 to add, 0 to change, 0 to destroy`: the
   service `gotenberg`, from the image `gotenberg/gotenberg:8.40.0`, with the
   private network name `gotenberg` and no domain. Anything "to destroy":
   stop and ask. Then `railway config apply`.
2. In the dashboard, check the `gotenberg` service is running (its deploy
   log ends with Gotenberg's "server started" line) and that it has **no**
   public domain under Settings > Networking.
3. On the **INTERNet_updated** service, add the variable
   `GOTENBERG_URL` = `http://gotenberg.railway.internal:3000` and redeploy.
   (Variables are not in `.railway/railway.ts`; this one is not a secret.)
4. Check: sign in as a trainee, open a form whose template is published
   (Fill and print), choose Save, then PDF. "The PDF is being made" shows,
   and a PDF with the university's header is saved within a few seconds.
   If the converter is down, the Word file is saved instead and the app
   says the PDF will follow.
5. Then the same for production (`railway environment production`, plan,
   apply, the variable).

Optional settings on the API: `FORMS_PDF_RETRY_DELAY_SECONDS` (default 10),
the first wait before a failed conversion is tried again; each retry waits
longer, 3 retries in all. A conversion is given 30 seconds.

## Seeing that something is going wrong

**In the app.** A coordinator's Profile → "What is switched on" ends with
"Problems the system noticed in the last 7 days". Each line is one kind
of fault, how many times it happened and when it last did. A fault on
the server shows the label of its log line (for example `ASSIGN TASK
ERROR`) and the kind of error; one in a browser shows the crash message
and the page. Neither says who was using the system, and a server
fault's own message is never kept, because it can quote something a
person typed. A fault not seen for 30 days drops off.

To find the full detail of a server fault, search the backend's log on
Railway for the same label.

**For the host.** `/api/health` says the server is running.
`/api/health/ready` also asks the database and answers 503 when it does
not reply within three seconds. Railway checks `/api/health/ready` when it
deploys the backend (`.railway/railway.ts`; before it, `backend/railway.json`
since Iteration 16), so a deploy that cannot reach its database is not put
into service and the running version stays. A Healthcheck Path changed only
in the dashboard is undone by the next `railway config apply`.

**No outside monitoring service is used.** Nothing about faults leaves
the system, so there is no account to create and nothing to add to the
privacy notice. The cost is that nobody is told by email or phone when a
fault happens: someone has to look at the card. If the list should ever
go to an outside service instead, that is a separate decision, because
crash reports would then leave the system.

## Phone checks for the offline time-in

None of this has run on a real phone. Do it on the test site, with a
student who has no log today, before it goes live.

1. Sign in as the student with a connection, and wait for the Today page.
2. Turn on airplane mode. Tap **Time in**. The dialog should say there is
   no connection and offer **Time in without a photo**. The camera must
   not open.
3. Confirm. A message says the time-in was saved on this phone. The
   button now offers **Out for lunch**; no second Time in is offered.
4. Tap **Out for lunch** and confirm. It is saved on the phone too.
5. Close the app completely, wait a minute, open it again, still in
   airplane mode. The day should still show the time-in and lunch, marked
   as waiting.
6. Turn airplane mode off. Within about a minute a message says the
   steps were sent. On the Attendance page the log says "Time-in recorded
   with no connection, so there is no photo. Your supervisor has to
   confirm it."
7. As the supervisor: the log is in the review queue marked "Offline
   time-in, no photo", a notification says so, it is NOT among the logs
   offered by "Verify all", and opening it shows a warning in place of a
   photo and the button "They were at work: verify" (after the student
   has timed out).
8. Set the phone's clock an hour ahead, repeat step 2 and 3, reconnect:
   the time-in should be refused with "That time is in the future", and
   the student told.

**What a supervisor should be told.** A time-in with no photo proves
nothing by itself. The system's only safeguard is that it cannot count
until the supervisor says the intern was there. If a student's time-ins
are often offline, that is something to ask about.

## Pictures on entries: what to check and what to decide

**On a phone, on the test site** (none of this has run on a real one):

1. Time out with a picture taken by the camera and one chosen from the
   gallery. Both should appear small in the dialog, with a size well
   under the original's. Give one a caption, move it, remove the other.
2. An iPhone photo in HEIC: on Safari it should be accepted (Safari can
   open it). On Chrome for Android a HEIC file should be refused with a
   sentence saying how to send it another way.
3. Write a weekly report with three pictures; a fourth cannot be added.
4. File a concern with a picture. Sign in as that student's supervisor:
   the picture must not be visible anywhere.
5. Open a picture and swipe between pictures.
6. With mobile data on, on Android Chrome: pictures should show their
   size and wait to be tapped. (Only browsers that report the kind of
   connection do this; iPhones do not, and load pictures straight away.)

**Storage.** A picture is at most 4 MB and usually 100 to 400 kB after
the app has made it smaller. Three per entry, on every time-out and
weekly report, adds up over a term: this is the best reason yet to move
uploads to a bucket (see "Keeping uploaded files in a bucket").

**A decision owed: how long pictures are kept.** `PHOTO_RETENTION_DAYS`
(the nightly removal, and `npm run privacy:purge-photos`) covers time-in
photos only. Pictures attached
to entries are kept with no limit, like documents. If they should also
expire, say after how long and whether a concern's pictures are an
exception, and the purge can be extended.

## Phone checks for passkeys

Iteration 22. A trainee may add a passkey (their phone's screen lock) in Profile, Security and
device; Lunch break, End break and Time out then ask for it. It never stops a step: without it the
step is recorded as "Not confirmed", and the supervisor sees which. The relying party is
`FRONTEND_URL`'s host, so run these on the deployed address (HTTPS), not on localhost.

Nothing new is set on Railway or Vercel for this: `FRONTEND_URL` (and `CORS_ORIGINS`, if a second
domain is in use) are already set.

On an Android phone (Chrome) and on an iPhone (Safari), each with the app **installed from the Home
Screen** and opened from its icon:

1. Sign in as a test trainee. Profile, Security and device, Passkeys: **Add a passkey**. The phone
   asks for its fingerprint, face or PIN. The passkey is listed with today's date.
2. Time in. Attendance: **Lunch break**, **Confirm**. The phone asks for the screen lock; give it.
   As the supervisor, open that log: it says "Lunch break: Confirmed with passkey".
3. **End break**, **Confirm**, and this time **cancel** the screen-lock prompt. The step is still
   recorded. The supervisor's log says "End break: Not confirmed".
4. With a connection, open the app once (it collects the next days' vouchers and their passkey
   challenges). Turn on airplane mode. **Time out**: the phone asks for the screen lock and the
   time-out waits under "Waiting to send". Turn airplane mode off: it is sent, and the supervisor's
   log says "Time out: Confirmed with passkey" and "Sent later".
5. On a second device signed in as the same trainee, add another passkey; both are listed. Remove
   one; steps on that device stop asking for it.
6. iPhone only: if the passkey was saved to iCloud Keychain, confirm a step on another Apple device
   signed in to the same Apple ID: it is accepted (a synced passkey's counter stays 0, which is
   expected).
7. A trainee on the strict level (a rejected time-in photo): End break opens the camera check first;
   **Skip the camera check** still records End break, and the supervisor sees "camera check not
   run".


## The OJT Director's account (run by you, once)

The Director portal (`/director`) needs an account; there is no sign-up.
Through the tunnel (see "Running a data script on the hosted database"):

1. `railway run --service Postgres npm run director:create <port> email=<the Director's email> name="<their full name>"`
2. It prints a temporary password once: give it to the Director. They
   must set their own at first sign-in.

From that moment the coordinators no longer manage the programs and their
hours, the OJT rules or the coordinator accounts: the Director does. Until
then the coordinators keep those powers and their Home says no Director
account exists yet. To turn an account off:
`railway run --service Postgres npm run director:create <port> email=<email> deactivate`.
Once an administrator account exists (below), they can do both from Accounts.

## Before grades are released (Phase 1.5)

The final OJT grade is half the HTE's evaluation and half the
instructor's (the OJT rule "Final grade split", 50 unless changed on the
Director's Rules page). Before the first release, confirm with the
registrar or the OJT office:

- **Rounding and the scale.** Every percentage is rounded to 2 decimals,
  half up (89.625 is 89.63), as the university computes a GWA. The final
  grade is also shown on the 1.00 to 5.00 scale, using the common
  Philippine table (97 and up 1.00, 94 1.25, 91 1.50, 88 1.75, 85 2.00, 82
  2.25, 79 2.50, 76 2.75, 75 3.00, below 75 5.00). **Check it against
  PSU's own table**; if it differs, change `GRADE_SCALE` in
  `services/finalGrade.ts`.
- **The split and the weights: pending.** HTE 50 / instructor 50, and the
  instructor's four scores (logs, punctuality, preparation, conduct) 25
  each, until the university confirms them. A term's weights are set
  through `PUT /api/coordinator/terms/<id>/grade-weights` (no page yet).
- **The supervisor's form.** The HTE half uses the weighted
  FM-AA-INT-13 grade; a form still without weights uses its average on
  the same scale.

A student sees a final grade only once it is released from the grade
sheet (Evaluations), and keeps the released value until it is released
again.

## The location check at time-in (Phase 2.1)

Off by default. Before turning it on (Director, Rules, "Location check at
time-in"): set each company's location and radius on its page, and make
sure students have agreed to privacy notice draft-6 (it describes the
check). Only the distance from the company is kept, never a position.
`vercel.json` now allows geolocation for the site itself; the next
frontend deploy carries it.

## The system administrator's account (run by you, once)

The admin portal (`/admin/sign-in`; no public page links to it) is for
the university's IT/MIS person. It manages accounts, system status,
backups, the production warnings, the maintenance notice and the audit
log, and cannot open students' records, documents, photos or grades.

1. `railway run --service Postgres npm run admin:create <port> email=<their email> name="<their full name>" campus=LN`
2. It prints the account's ID and a temporary password once: give the
   password to them. They must set their own at first sign-in.

The ID is the system's: the year, the campus (`campus=`, Lingayen `LN` when
left out; AC, AS, BGU, BIN, IN, LN, SC, SM, UR) and the next administrator
number there, 001 to 099, such as `26-LN-002`. Coordinators get the next
number in their campus's block the same way (Lingayen 600-699), chosen by
campus on the coordinators page (`backend/src/services/staffIds.ts`).

When an administrator makes or reactivates an OJT Director or
administrator account, every other active Director and administrator is
told in the app and by email, naming who did it.

From that moment the coordinators' System status shows only whether
something is wrong; the administrator has the details. Temporary passwords
and new accounts made from Accounts are **emailed** to their owner, so set
up email first ("Seeing that something is going wrong" and the
`EMAIL_*`/`SMTP_*` settings); without it those two actions are refused.
To turn an account off:
`railway run --service Postgres npm run admin:create <port> email=<email> deactivate`.
