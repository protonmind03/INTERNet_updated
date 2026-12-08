import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { emailRoute, sendEmail } from "../services/mailer";
import { checkFileStore, fileStoreKind } from "../services/privateFileStore";
import { queueState } from "../jobs/queue";

/*
|--------------------------------------------------------------------------
| ERROR DASHBOARD, READINESS CHECKS & "REPORT A PROBLEM" (Plan D Task 7)
|--------------------------------------------------------------------------
|
| Extends problem_reports (migration 048 + 107) so unhandled server errors
| from the foundation error handler are grouped by fingerprint
| (route + error class + top stack frame), track distinct hashed affected
| accounts, release SHA, and a sample request ID, and email active admins
| at most once per hour when a fingerprint exceeds 20 occurrences in 10 min.
|
| "Report a problem" accepts { route, role, appVersion, text <= 1000,
| requestIds (last 5) } and explicitly stores no personal data.
|
*/

const ALERT_WINDOW_MS = 10 * 60 * 1000;
const ALERT_THRESHOLD = 20;
const ALERT_THROTTLE_MS = 60 * 60 * 1000;
const MAX_ACCOUNT_HASHES = 500;

const ALLOWED_ROLES = new Set([
  "student",
  "supervisor",
  "coordinator",
  "instructor",
  "director",
  "admin",
  "guest",
  "unknown",
]);

export type AlertMailer = (message: {
  to: string;
  subject: string;
  text: string;
}) => Promise<unknown>;

export type ServerErrorInput = {
  route: string;
  error: unknown;
  reqId?: string;
  account?: { role: string; id: string } | null;
  now?: () => number;
  alertMailer?: AlertMailer;
};

export type GroupedErrorRow = {
  fingerprint: string;
  source: "server" | "browser" | "service_worker";
  route: string;
  label: string;
  detail: string;
  count: number;
  first_seen: string;
  last_seen: string;
  affected_accounts: number;
  release: string;
  sample_req_id: string;
};

export type UserProblemReportRow = {
  id: number;
  role: string;
  route: string;
  app_version: string;
  text: string;
  request_ids: string[];
  created_at: string;
};

export function currentRelease(env: NodeJS.ProcessEnv = process.env): string {
  const raw =
    env.RAILWAY_GIT_COMMIT_SHA ||
    env.GIT_SHA ||
    env.VERCEL_GIT_COMMIT_SHA ||
    env.COMMIT_SHA ||
    "local";
  return raw.trim().slice(0, 12) || "local";
}

export function hashAccount(role: string, id: string): string {
  return createHash("sha256")
    .update(`${role}:${id}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Extracts the top meaningful stack frame (file:line), stripping absolute
 * host paths so fingerprints stay stable across deploys.
 */
export function topStackFrame(error: unknown): string {
  const stack =
    error && typeof error === "object" && "stack" in error && typeof (error as { stack?: unknown }).stack === "string"
      ? (error as { stack: string }).stack
      : "";
  if (!stack) return "no-frame";
  const lines = stack
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "));
  const appLine = lines.find((line) => !line.includes("node_modules") && !line.includes("node:internal")) ?? lines[0];
  if (!appLine) return "no-frame";
  // Strip Windows/POSIX leading paths up to src/ or backend/
  const normalized = appLine
    .replace(/\\/g, "/")
    .replace(/\([^)]*?(src\/[^)]+)\)/, "($1)")
    .replace(/\s+/g, " ")
    .slice(0, 160);
  return normalized || "no-frame";
}

export function normalizeRoute(route: string): string {
  return route.split("?")[0].replace(/\s+/g, " ").trim().slice(0, 200) || "unknown";
}

export function serverErrorFingerprint(route: string, errorClass: string, topFrame: string): string {
  return createHash("sha256")
    .update(["server", route, errorClass, topFrame].join("\u0000"))
    .digest("hex")
    .slice(0, 40);
}

export async function recordServerError(
  pool: Pick<Pool, "query">,
  input: ServerErrorInput
): Promise<{ fingerprint: string; count: number; alerted: boolean }> {
  const nowMs = (input.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const route = normalizeRoute(input.route);
  const errObj = input.error && typeof input.error === "object" ? (input.error as { name?: unknown; code?: unknown }) : null;
  const errorClass =
    typeof errObj?.name === "string" && errObj.name.trim()
      ? errObj.name.trim().slice(0, 80)
      : "Error";
  const code =
    typeof errObj?.code === "string" && /^[A-Z0-9_]{3,30}$/.test(errObj.code)
      ? errObj.code
      : "";
  const frame = topStackFrame(input.error);
  const fingerprint = serverErrorFingerprint(route, errorClass, frame);
  const label = `${errorClass}${code ? ` (${code})` : ""}`.slice(0, 200);
  const detail = frame.slice(0, 200);
  const release = currentRelease();
  const sampleReqId = typeof input.reqId === "string" ? input.reqId.trim().slice(0, 80) : "";
  const accountHash = input.account ? hashAccount(input.account.role, input.account.id) : null;

  const upsert = await pool.query<{
    times: number;
    window_count: number;
    last_alerted_at: Date | null;
  }>(
    `INSERT INTO problem_reports AS p (
       fingerprint, source, label, detail, route, times,
       first_seen, last_seen, release, sample_req_id,
       account_hashes, window_count, window_started_at
     )
     VALUES (
       $1, 'server', $2, $3, $4, 1,
       $5::timestamptz, $5::timestamptz, $6, $7,
       CASE WHEN $8::text IS NULL THEN '{}'::text[] ELSE ARRAY[$8::text] END,
       1, $5::timestamptz
     )
     ON CONFLICT (fingerprint) DO UPDATE SET
       times = p.times + 1,
       last_seen = $5::timestamptz,
       release = EXCLUDED.release,
       sample_req_id = CASE WHEN EXCLUDED.sample_req_id <> '' THEN EXCLUDED.sample_req_id ELSE p.sample_req_id END,
       account_hashes = CASE
         WHEN $8::text IS NULL THEN p.account_hashes
         WHEN $8::text = ANY(p.account_hashes) THEN p.account_hashes
         WHEN COALESCE(cardinality(p.account_hashes), 0) >= $9 THEN p.account_hashes
         ELSE array_append(p.account_hashes, $8::text)
       END,
       window_started_at = CASE
         WHEN p.window_started_at IS NULL OR ($5::timestamptz - p.window_started_at) > make_interval(secs => $10)
           THEN $5::timestamptz
         ELSE p.window_started_at
       END,
       window_count = CASE
         WHEN p.window_started_at IS NULL OR ($5::timestamptz - p.window_started_at) > make_interval(secs => $10)
           THEN 1
         ELSE p.window_count + 1
       END
     RETURNING times, window_count, last_alerted_at`,
    [
      fingerprint,
      label,
      detail,
      route,
      nowIso,
      release,
      sampleReqId,
      accountHash,
      MAX_ACCOUNT_HASHES,
      Math.floor(ALERT_WINDOW_MS / 1000),
    ]
  );

  const row = upsert.rows[0];
  let alerted = false;
  if (row && row.window_count > ALERT_THRESHOLD) {
    const claimed = await pool.query<{ fingerprint: string }>(
      `UPDATE problem_reports
       SET last_alerted_at = $2::timestamptz
       WHERE fingerprint = $1
         AND (last_alerted_at IS NULL OR ($2::timestamptz - last_alerted_at) >= make_interval(secs => $3))
       RETURNING fingerprint`,
      [fingerprint, nowIso, Math.floor(ALERT_THROTTLE_MS / 1000)]
    );
    if (claimed.rows.length > 0) {
      alerted = await sendErrorSpikeAlert(pool, {
        fingerprint,
        route,
        label,
        windowCount: row.window_count,
        release,
        sampleReqId,
        alertMailer: input.alertMailer,
      });
    }
  }

  return { fingerprint, count: row?.times ?? 1, alerted };
}

async function sendErrorSpikeAlert(
  pool: Pick<Pool, "query">,
  info: {
    fingerprint: string;
    route: string;
    label: string;
    windowCount: number;
    release: string;
    sampleReqId: string;
    alertMailer?: AlertMailer;
  }
): Promise<boolean> {
  const mailer: AlertMailer | null =
    info.alertMailer ??
    (emailRoute() !== null
      ? (msg) => sendEmail({ kind: "account", to: msg.to, subject: msg.subject, text: msg.text })
      : null);
  if (!mailer) return false;
  try {
    const admins = await pool.query<{ email: string }>(
      `SELECT email FROM system_admins WHERE is_active = TRUE AND COALESCE(email, '') <> ''`
    );
    let sentAny = false;
    for (const admin of admins.rows) {
      try {
        await mailer({
          to: admin.email,
          subject: `[INTERNet] Error spike on ${info.route}`,
          text: [
            `A server error exceeded ${ALERT_THRESHOLD} occurrences in 10 minutes.`,
            ``,
            `Route: ${info.route}`,
            `Error: ${info.label}`,
            `Count (10 min): ${info.windowCount}`,
            `Release: ${info.release}`,
            `Sample request ID: ${info.sampleReqId || "none"}`,
            `Fingerprint: ${info.fingerprint}`,
            ``,
            `Alerts for this fingerprint are throttled to at most once per hour.`,
          ].join("\n"),
        });
        sentAny = true;
      } catch {
        // Best-effort alert; never crash the request error handler.
      }
    }
    return sentAny;
  } catch {
    return false;
  }
}

export async function listGroupedErrors(
  pool: Pick<Pool, "query">,
  options: { since?: Date; limit?: number } = {}
): Promise<GroupedErrorRow[]> {
  const since = options.since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const found = await pool.query<GroupedErrorRow>(
    `SELECT
       fingerprint,
       source,
       route,
       label,
       detail,
       times::int AS count,
       first_seen,
       last_seen,
       COALESCE(cardinality(account_hashes), 0)::int AS affected_accounts,
       release,
       sample_req_id
     FROM problem_reports
     WHERE last_seen >= $1
     ORDER BY times DESC, last_seen DESC
     LIMIT $2`,
    [since.toISOString(), limit]
  );
  return found.rows;
}

export function parseProblemReportBody(
  body: unknown
):
  | {
      ok: true;
      value: {
        role: string;
        route: string;
        appVersion: string;
        text: string;
        requestIds: string[];
      };
    }
  | { ok: false; message: string } {
  if (!body || typeof body !== "object") {
    return { ok: false, message: "Describe the problem before sending." };
  }
  const data = body as Record<string, unknown>;
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (text.length < 5) {
    return { ok: false, message: "Describe the problem in at least 5 characters." };
  }
  if (text.length > 1000) {
    return { ok: false, message: "Keep the description to 1,000 characters or fewer." };
  }
  const rawRole = typeof data.role === "string" ? data.role.trim().toLowerCase() : "unknown";
  const role = ALLOWED_ROLES.has(rawRole) ? rawRole : "unknown";
  const route =
    typeof data.route === "string" ? normalizeRoute(data.route) : "";
  const appVersion =
    typeof data.appVersion === "string" ? data.appVersion.replace(/\s+/g, " ").trim().slice(0, 40) : "";
  const rawIds = Array.isArray(data.requestIds) ? data.requestIds : [];
  const requestIds: string[] = [];
  for (const item of rawIds) {
    if (requestIds.length >= 5) break;
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (/^[A-Za-z0-9._-]{1,64}$/.test(cleaned)) {
      requestIds.push(cleaned);
    }
  }
  return { ok: true, value: { role, route, appVersion, text, requestIds } };
}

export async function recordUserProblemReport(
  pool: Pick<Pool, "query">,
  report: {
    role: string;
    route: string;
    appVersion: string;
    text: string;
    requestIds: string[];
  }
): Promise<{ id: number; created_at: string }> {
  const inserted = await pool.query<{ id: number; created_at: string }>(
    `INSERT INTO user_problem_reports (role, route, app_version, text, request_ids)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id::int AS id, created_at`,
    [report.role, report.route, report.appVersion, report.text, report.requestIds]
  );
  return inserted.rows[0];
}

export async function listUserProblemReports(
  pool: Pick<Pool, "query">,
  options: { since?: Date; limit?: number } = {}
): Promise<UserProblemReportRow[]> {
  const since = options.since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const found = await pool.query<UserProblemReportRow>(
    `SELECT id::int AS id, role, route, app_version, text, request_ids, created_at
     FROM user_problem_reports
     WHERE created_at >= $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [since.toISOString(), limit]
  );
  return found.rows;
}

/*
|--------------------------------------------------------------------------
| EXTENDED READINESS CHECKS (/api/health/ready)
|--------------------------------------------------------------------------
*/

let cachedStorageCheck: { ok: boolean; checkedAt: number } | null = null;
const STORAGE_CACHE_MS = 30_000;

async function checkStorageCached(): Promise<{ status: "ok" | "error"; kind: "disk" | "object_storage" }> {
  const kind = fileStoreKind() === "disk" ? "disk" : "object_storage";
  const now = Date.now();
  if (cachedStorageCheck && now - cachedStorageCheck.checkedAt < STORAGE_CACHE_MS) {
    return { status: cachedStorageCheck.ok ? "ok" : "error", kind };
  }
  try {
    await Promise.race([
      checkFileStore(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("storage timeout")), 2500)),
    ]);
    cachedStorageCheck = { ok: true, checkedAt: now };
    return { status: "ok", kind };
  } catch {
    cachedStorageCheck = { ok: false, checkedAt: now };
    return { status: "error", kind };
  }
}

export async function checkReadiness(
  pool: Pick<Pool, "query">,
  deps: { pushConfigured: () => boolean }
): Promise<{
  ok: boolean;
  status: "ok" | "unavailable";
  checks: {
    database: { status: "ok" | "error"; latencyMs?: number };
    storage: { status: "ok" | "error"; kind: "disk" | "object_storage" };
    email: { status: "ok" | "unconfigured"; transport: "api" | "smtp" | "none" };
    queue: { status: "ok" | "starting" | "degraded"; state: string };
    push: { status: "ok" | "unconfigured" };
  };
}> {
  const dbStart = Date.now();
  let dbOk = false;
  try {
    await Promise.race([
      pool.query("SELECT 1"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
    ]);
    dbOk = true;
  } catch {
    dbOk = false;
  }
  const dbLatency = Date.now() - dbStart;

  const storage = await checkStorageCached();
  const route = emailRoute();
  const email = {
    status: (route !== null ? "ok" : "unconfigured") as "ok" | "unconfigured",
    transport: (route ?? "none") as "api" | "smtp" | "none",
  };
  const qState = queueState();
  const queue = {
    status: (qState === "running" ? "ok" : qState === "starting" ? "starting" : "degraded") as
      | "ok"
      | "starting"
      | "degraded",
    state: qState,
  };
  const push = {
    status: (deps.pushConfigured() ? "ok" : "unconfigured") as "ok" | "unconfigured",
  };

  return {
    ok: dbOk,
    status: dbOk ? "ok" : "unavailable",
    checks: {
      database: dbOk ? { status: "ok", latencyMs: dbLatency } : { status: "error" },
      storage,
      email,
      queue,
      push,
    },
  };
}
