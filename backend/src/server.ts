// Must stay first: the service modules below read process.env when imported.
import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { requestId } from "./middleware/requestId";
import { logger } from "./services/logger";
import { type QueryResult } from "pg";
import http from "node:http";
import { createPool } from "./services/db";
import { MAX_SHIFT_HOURS } from "./services/attendanceColumns";
import type { JobName } from "./jobs/registry";
import { httpError, NotFound } from "./services/httpError";
import { startQueue, stopQueue, registerWorker, enqueue, listJobs, tryEnqueue } from "./jobs/queue";
import { serverTimeouts } from "./services/httpTimeouts";
import multer from "multer";
import { createHash, randomBytes } from "node:crypto";
import path from "path";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import webpush from "web-push";
import {
  deletePrivateFile,
  isAzureBlobStorageConfigured,
  readPrivateFile,
  savePrivateFile,
} from "./services/privateFileStore";
import { isEmailConfigured, sendEmail, useEmailBudget } from "./services/mailer";
import { claimEmail, returnEmail } from "./services/emailBudget";
import { createProblemKeeper, problemFromBrowser, watchServerErrors } from "./services/problems";
import { runPhotoPurgeIfDue } from "./services/photoPurge";
import { runUploadsPackIfDue } from "./services/backups";
import { stripImageMetadata } from "./services/imageMetadata";
import { requireCorsOrigins } from "./services/corsOrigins";
import { type AccountRole } from "./services/accountRoles";
import { outsideScopeAnswer, resolveScope, tokenRoles, withScope } from "./auth/scope";
import { registerClearanceRoutes } from "./routes/clearance";
import { registerSupervisorProfileRoutes } from "./routes/supervisorProfile";
import { suspendedMayWrite } from "./services/profileCompleteness";
import { registerRoleRoutes } from "./routes/roles";
import { coordinatorAudienceSql, type CoordinatorAudience } from "./auth/grants";
import { registerInstructorRoutes } from "./routes/instructor";
import { registerInstructorAccountRoutes } from "./routes/instructorAccounts";
import { registerDirectorRoutes } from "./routes/director";
import { readOnlyMiddleware } from "./middleware/readOnly";
import { initFlagsPool } from "./ops/flags";
import { concurrency, limit, readHits, recordHit } from "./ops/limits";
import { activeImpersonation, auditImpersonationRequest } from "./ops/impersonation";
import { clearOtpIssued, isOtpForced } from "./ops/otp";
import { commitImportBatch } from "./ops/imports";
import { runBackupRestoreTest } from "./ops/restoreTest";
import { refreshFacts } from "./filters/facts";
import { installQueryCounter, queryCounterMiddleware } from "./ops/queryCounter";
import { checkReadiness, recordServerError } from "./ops/problems";
import { registerImportRoutes } from "./routes/imports";
import { registerOpsCenterRoutes } from "./routes/opsCenter";
import { registerQueryRoutes } from "./routes/query";
import { deliverFrozenAnnouncement, registerAnnouncementRoutes } from "./routes/announcements";
import { registerLoginRoutes } from "./routes/logins";
import { registerStudentBasicsRoutes } from "./routes/studentBasics";
import { registerTimeClockRoutes } from "./routes/timeClock";
import { registerAttendanceFixRoutes } from "./routes/attendanceFixes";
import { registerSupervisorAttendanceRoutes } from "./routes/supervisorAttendance";
import { registerStudentHomeRoutes } from "./routes/studentHome";
import { registerNotificationInboxRoutes } from "./routes/notificationInbox";
import { registerScheduleViewRoutes } from "./routes/scheduleView";
import { registerCoordinatorAccountRoutes } from "./routes/coordinatorAccounts";
import { registerCoordinatorOversightRoutes } from "./routes/coordinatorOversight";
import { registerTaskRoutes } from "./routes/tasks";
import { registerEvaluationRoutes } from "./routes/evaluations";
import { registerProfileRoutes } from "./routes/profiles";
import { registerSupervisorInternRoutes } from "./routes/supervisorInterns";
import { registerOjtSettingsRoutes } from "./routes/ojtSettings";
import { registerOfflineReportRoutes } from "./routes/offlineReports";
import { checkSession, createSession } from "./ops/sessions";
import { registerAdminRoutes } from "./routes/admin";
import { registerFinalGradeRoutes } from "./routes/finalGrades";
import { registerHteRoutes } from "./routes/htes";
import { registerOvertimeRoutes } from "./routes/overtime";
import { registerGeofenceRoutes } from "./routes/geofence";
import { registerDepartmentRoutes } from "./routes/departments";
import { registerCompanyChoiceRoutes } from "./routes/companyChoices";
import { registerMonitoringPlanRoutes } from "./routes/monitoringPlan";
import { registerHardCopyRoutes } from "./routes/hardCopies";
import { registerCompletionDecisionRoutes } from "./routes/completionDecision";
import { registerSemesterRoutes } from "./routes/semesters";
import { BCRYPT_HASH, BCRYPT_ROUNDS } from "./services/passwordHash";
import {
  publishNotification,
  closeNotificationStreams,
  missedNotifications,
  readAfter,
  registerNotificationStream,
  sendCatchUp,
  startPostgresNotificationListener,
} from "./services/liveNotifications";
import { startDeadlineReminderScheduler } from "./services/deadlineReminders";
import { startTimeOutReminderScheduler } from "./services/timeOutReminders";
import { startSupervisorDigestScheduler } from "./services/supervisorDigest";
import { startAutoCountScheduler } from "./services/autoCount";
import { allowsChannel, categoryOf } from "./services/notificationPreferences";
import { startDigestScheduler } from "./services/digests";
import { sendCoordinatorDigests } from "./services/insights";
import { auditMiddleware } from "./services/audit";
import { registerAcademicRoutes } from "./routes/academics";
import { registerSupervisorDeskRoutes } from "./routes/supervisorDesk";
import { registerProgrammeRoutes } from "./routes/programme";
import { projectionsChanged } from "./services/projection";
import { registerDeliverableRoutes } from "./routes/deliverables";
import { registerTraineeRecordRoutes } from "./routes/traineeRecord";
import { registerConsoleRoutes } from "./routes/console";
import { registerOfflineTimeInRoutes } from "./routes/offlineTimeIn";
import { registerAppealRoutes } from "./routes/appeals";
import { registerMessageRoutes } from "./routes/messages";
import { registerFormPrefillRoutes } from "./routes/formPrefill";
import { registerAccountDetailRoutes } from "./routes/accountDetails";
import { registerProjectionRoutes } from "./routes/projections";
import { registerAttachmentRoutes } from "./routes/attachments";
import { registerInstitutionRoutes } from "./routes/institution";
import { notificationKind, type NotificationKind } from "./services/notificationKinds";
import { registerPasskeyRoutes } from "./routes/passkeys";
import {
  bindFilters,
  filterConditions,
  filterOfStudent,
  readStudentFilters,
  type StudentFilters,
} from "./services/studentScope";
import {
  buildListQuery,
  readListRequest,
  type ListOptions,
  type ListRequest,
} from "./services/listQuery";
import { clientErrorRecord, createRateLimiter } from "./services/clientErrors";
import {
  notificationLink,
  safeLink,
  type NotificationEntity,
} from "./services/notificationLinks";
import { registerExtensionRoutes } from "./routes/extensions";
import { PH_TIME_ZONE, usePhilippineProcessTime } from "./services/phTime";
import {
  isLivenessPrompt,
  requiredPrompts,
  syncLivenessStrict,
  type LivenessLevel,
  type LivenessPrompt,
} from "./services/liveness";
import { describeSeedReport, seedTemplateFiles } from "./templates/seed";
import { publishDue, type Tell } from "./templates/lifecycle";
import { backupAlerts, purgeDue, verifyBackups } from "./templates/retention";
import { NOTICE_TYPE, sendTemplateNotices, type Emailer } from "./templates/notify";
import { registerTemplateRoutes } from "./routes/templates";
import { purgeOldRenders, RENDER_ATTEMPTS, retryDelaySeconds, runRender } from "./templates/pdf";

// Attendance timestamps are stored as Philippine wall-clock time. Node must
// read them in the same zone, or a host running on UTC shifts every
// displayed time by eight hours (services/phTime.ts).
usePhilippineProcessTime();

const app = express();

// First, so every answer (404s and errors included) carries x-request-id.
app.use(requestId);
app.use(queryCounterMiddleware());

// Hosting platforms put the API behind one reverse proxy. Without this,
// req.ip is the proxy's address and every user shares one rate limit.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

/*
|--------------------------------------------------------------------------
| MIDDLEWARE
|--------------------------------------------------------------------------
*/

// In production only the deployed frontend (FRONTEND_URL, plus any extra
// comma-separated origins in CORS_ORIGINS) may call the API from a browser,
// and with neither set the server refuses to start (services/corsOrigins.ts).
// Development allows every origin.
const allowedOrigins = requireCorsOrigins(process.env);

// Standard security headers. The frontend lives on another origin and
// downloads files from this API, so cross-origin reads stay allowed here
// and are restricted by CORS and per-record authorization instead.
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

app.use(allowedOrigins ? cors({ origin: allowedOrigins, exposedHeaders: ["x-request-id"] }) : cors({ exposedHeaders: ["x-request-id"] }));

// Crash reports from the browser. Registered before the general body parser
// so it can have a much smaller size limit of its own. See
// services/clientErrors.ts for what is kept.
const clientErrorBody = express.json({ limit: "8kb" });
const clientErrorAllowed = createRateLimiter(10, 60_000);
app.post("/api/client-errors", (req, res) => {
  clientErrorBody(req, res, (parseError?: unknown) => {
    if (parseError) {
      const tooLarge =
        (parseError as { type?: string }).type === "entity.too.large";
      return res
        .status(tooLarge ? 413 : 400)
        .json({ message: tooLarge ? "Report too large." : "Report not readable." });
    }
    if (!clientErrorAllowed(req.ip || "unknown")) {
      return res.status(429).json({ message: "Too many reports. Try again later." });
    }
    const record = clientErrorRecord(req.body);
    if (!record) {
      return res.status(400).json({ message: "A report needs a message." });
    }
    console.error("CLIENT ERROR:", JSON.stringify(record));
    const clientSource = req.body?.source === "service_worker" ? "service_worker" : "browser";
    void problemKeeper.keep(problemFromBrowser(record, clientSource));
    return res.status(204).end();
  });
});

app.use(express.json());

// Unauthenticated liveness probe for the hosting platform's health check.
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// The same question asked properly: can the server reach its database?
// "ok" or not, and nothing else, so it is safe for anyone to ask. A host's
// health check pointed here takes a server that has lost its database out
// of service instead of leaving it up and failing every request.
app.get("/api/health/ready", async (_req, res) => {
  try {
    const ready = await checkReadiness(pool, { pushConfigured: isWebPushConfigured });
    return res.status(ready.ok ? 200 : 503).json({ status: ready.status, checks: ready.checks });
  } catch {
    return res.status(503).json({ status: "unavailable" });
  }
});

// API answers carry personal records, so neither the browser nor anything
// between it and this server may keep a copy. The two public, non-personal
// routes are left alone, and the event stream sets its own header.
const CACHEABLE_PATHS = new Set(["/api/health", "/api/health/ready", "/api/push/vapid-public-key"]);
app.use("/api", (req, res, next) => {
  if (!CACHEABLE_PATHS.has(req.originalUrl.split("?")[0])) {
    res.setHeader("Cache-Control", "private, no-store");
  }
  next();
});

// In production, never send raw server/database error text to clients.
// Handlers include `error: error.message` in 500 responses for local
// debugging; this strips it before the response leaves the server.
if (process.env.NODE_ENV === "production") {
  app.use((_req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body?: unknown) => {
      if (
        res.statusCode >= 500 &&
        body &&
        typeof body === "object" &&
        "error" in body
      ) {
        const { error: _hidden, ...safeBody } = body as Record<string, unknown>;
        return originalJson(safeBody);
      }
      return originalJson(body);
    };
    next();
  });
}

/*
|--------------------------------------------------------------------------
| DATABASE
|--------------------------------------------------------------------------
*/

console.log(
  "DATABASE_PUBLIC_URL exists:",
  !!process.env.DATABASE_PUBLIC_URL
);

const databaseUrl = process.env.DATABASE_PUBLIC_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_PUBLIC_URL must be configured before starting the API.");
}
if (/USER:PASSWORD@HOST:PORT\/DATABASE/i.test(databaseUrl)) {
  throw new Error(
    "DATABASE_PUBLIC_URL still contains template values; configure backend/.env."
  );
}

let parsedDatabaseUrl: URL;
try {
  parsedDatabaseUrl = new URL(databaseUrl);
} catch {
  throw new Error(
    "DATABASE_PUBLIC_URL must be a valid PostgreSQL URL. Keep credentials in backend/.env."
  );
}
if (
  !["postgres:", "postgresql:"].includes(parsedDatabaseUrl.protocol) ||
  !parsedDatabaseUrl.hostname ||
  parsedDatabaseUrl.pathname.length < 2
) {
  throw new Error(
    "DATABASE_PUBLIC_URL must include a PostgreSQL scheme, host, and database name."
  );
}

const pool = createPool(databaseUrl);
installQueryCounter(pool);

const vapidPublicKey = process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
const vapidSubject = process.env.WEB_PUSH_SUBJECT;
if ([vapidPublicKey, vapidPrivateKey, vapidSubject].some(Boolean)) {
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    throw new Error(
      "WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY, and WEB_PUSH_SUBJECT must all be configured together."
    );
  }
  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
}

function isWebPushConfigured(): boolean {
  return Boolean(vapidPublicKey && vapidPrivateKey && vapidSubject);
}

// The page a tapped push notification opens, by recipient and subject, so
// the tap lands on the thing the notification is about.
const pushTargets: Record<
  AccountRole,
  { fallback: string; byType: Record<string, string> }
> = {
  director: { fallback: "/director/notifications", byType: {} },
  admin: { fallback: "/admin/notifications", byType: {} },
  student: {
    fallback: "/notifications",
    byType: {
      attendance: "/daily-log",
      task: "/task",
      document: "/documents",
      schedule: "/schedule",
    },
  },
  supervisor: {
    fallback: "/supervisor/notifications",
    byType: {
      attendance: "/supervisor/attendance",
      task: "/supervisor/tasks",
      document: "/supervisor/documents",
      complaint: "/supervisor/complaints",
    },
  },
  coordinator: {
    fallback: "/coordinator/notifications",
    byType: {
      attendance: "/coordinator/monitoring",
      document: "/coordinator/documents",
      complaint: "/coordinator/complaints",
    },
  },
};

async function sendWebPush(
  recipient: { role: AccountRole; id: string },
  notification: {
    title: string;
    message: string;
    id: number;
    type?: string;
    link?: string | null;
  }
): Promise<{ sent: number; failed: number }> {
  const result = await pool.query<{ id: number; subscription: webpush.PushSubscription }>(
    `SELECT id, subscription FROM web_push_subscriptions WHERE role = $1 AND account_id = $2`,
    [recipient.role, recipient.id]
  );
  const outcomes = await Promise.all(
    result.rows.map(async (row): Promise<boolean> => {
      try {
        await webpush.sendNotification(
          row.subscription,
          JSON.stringify({
            title: notification.title,
            body: notification.message,
            notificationId: notification.id,
            // The stored link first; the older type table only if a
            // notification somehow has none.
            url:
              notification.link ||
              pushTargets[recipient.role].byType[notification.type || ""] ||
              pushTargets[recipient.role].fallback,
          }),
          { TTL: 86400 }
        );
        return true;
      } catch (error) {
        const statusCode =
          typeof error === "object" && error !== null && "statusCode" in error
            ? Number(error.statusCode)
            : 0;
        if (statusCode === 404 || statusCode === 410) {
          await pool.query(
            "DELETE FROM web_push_subscriptions WHERE id = $1",
            [row.id]
          );
        } else {
          console.error("WEB PUSH DELIVERY ERROR:", error);
        }
        return false;
      }
    })
  );
  const sent = outcomes.filter(Boolean).length;
  return { sent, failed: outcomes.length - sent };
}

// Each kind of fault the server logs is also counted in the database, so a
// coordinator can see it (services/problems.ts). The log itself is unchanged.
const plainErrorLog = console.error.bind(console);
const problemKeeper = createProblemKeeper(pool, { log: plainErrorLog });
watchServerErrors(problemKeeper.keep);

// Emails are counted against the day's allowance, when one is set.
useEmailBudget({
  claim: (kind) => claimEmail(pool, kind),
  giveBack: () => returnEmail(pool),
});

pool.on("error", (error) => {
  console.error(
    "Unexpected PostgreSQL pool error:",
    error
  );
});

/*
|--------------------------------------------------------------------------
| AUTH HELPERS (JWT + PASSWORD HASHING)
|--------------------------------------------------------------------------
|
| Every stored password is a bcrypt hash; `hashPassword` is used
| everywhere a password is written. `verifyPassword` accepts nothing
| else: a value that is not a bcrypt hash (an account made before
| passwords were hashed) always fails. `npm run db:hash-legacy-passwords`
| hashes such rows once, before go-live (docs/GO-LIVE-CHECKLIST.md).
|
*/

function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("JWT_SECRET must contain at least 32 characters.");
  }
  if (/replace-this/i.test(secret)) {
    throw new Error(
      "JWT_SECRET still contains the .env.example placeholder; set a random value."
    );
  }
  return secret;
}

const JWT_SECRET = requireJwtSecret();

// Writes the audit log (services/audit.ts). Registered here, ahead of every
// route that changes a record, so none of them can be missed.
app.use(auditMiddleware(pool, JWT_SECRET));

// Plan D Task 2: read-only maintenance mode & per-module kill switches (cached 10 s).
initFlagsPool(pool);
app.use(readOnlyMiddleware(pool));

// Plan D Task 3: shared Postgres rate limits across replicas + peak-day concurrency guards.
const API_RATE_LIMIT_PER_MIN = Math.max(1, Number(process.env.API_RATE_LIMIT_PER_MIN) || 600);
const UPLOAD_RATE_LIMIT_PER_HOUR = Math.max(1, Number(process.env.UPLOAD_RATE_LIMIT_PER_HOUR) || 60);
const bearerBucket = (prefix: string) => (req: express.Request): string | null => {
  if (!req.path.startsWith("/api/")) return null;
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  const hash = createHash("sha256").update(header.slice(7)).digest("hex").slice(0, 24);
  return `${prefix}:${hash}`;
};
const apiRateLimiter = limit({
  pool,
  bucket: bearerBucket("api"),
  windowSec: 60,
  max: API_RATE_LIMIT_PER_MIN,
  message: "Too many requests. Please slow down and try again in a moment.",
});
const uploadRateLimiter = limit({
  pool,
  bucket: (req) => {
    if (req.method !== "POST") return null;
    const p = req.path;
    if (p === "/api/documents" || p === "/api/attachments" || p === "/api/attendance" || p === "/api/attendance/offline-time-in") {
      return bearerBucket("upload")(req);
    }
    return null;
  },
  windowSec: 3600,
  max: UPLOAD_RATE_LIMIT_PER_HOUR,
  message: "Too many uploads in the last hour. Please try again later.",
});
app.use((req, res, next) => apiRateLimiter(req, res, next));
app.use((req, res, next) => uploadRateLimiter(req, res, next));
const timeOutGuard = concurrency("time-out");
const journalsGuard = concurrency("journals");
const reportsGuard = concurrency("reports");
app.use("/api", (req, res, next) => {
  const p = req.path;
  if (req.method === "PUT" && /^\/attendance\/[^/]+\/(?:late-)?time-out\/?$/.test(p)) return timeOutGuard(req, res, next);
  if (req.method === "PUT" && p.startsWith("/journals/")) return journalsGuard(req, res, next);
  if (req.method === "GET" && (p === "/coordinator/report" || p.startsWith("/director/reports"))) return reportsGuard(req, res, next);
  return next();
});

/*
|--------------------------------------------------------------------------
| PAGED LISTS
|--------------------------------------------------------------------------
|
| See services/listQuery.ts. The list routes named here take optional
| limit, offset, q, status, from and to. Badly written values are refused
| once, here, before the route runs.
|
*/

const PAGED_LISTS = [
  /^\/api\/coordinator\/(students|supervisors|complaints|documents|discrepancies)\/?$/,
  /^\/api\/supervisor\/attendance\/[^/]+\/?$/,
  /^\/api\/notifications\/(student|supervisor|coordinator)\/[^/]+\/?$/,
];

app.use((req, res, next) => {
  if (req.method !== "GET" || !PAGED_LISTS.some((pattern) => pattern.test(req.path))) {
    return next();
  }
  const read = readListRequest(req.query as Record<string, unknown>);
  if ("problem" in read) return res.status(400).json({ message: read.problem });
  res.locals.list = read.request;
  return next();
});

/**
 * Runs a list route's query. With none of the paging or filter parameters
 * it is the same query as ever and `page` is empty. With them, the rows are
 * the page asked for and `page` carries `total`, `limit` and `offset`.
 */
async function listQuery(
  req: express.Request,
  options: ListOptions,
  sql: string,
  params: unknown[] = []
): Promise<{ rows: any[]; page: { total?: number; limit?: number; offset?: number } }> {
  const request = (req.res?.locals.list as ListRequest | undefined) ?? null;
  const built = request ? buildListQuery(sql, params.length, options, request) : null;
  if (!request || !built) {
    const result = await pool.query(sql, params);
    return { rows: result.rows, page: {} };
  }
  const [rows, count] = await Promise.all([
    pool.query(built.rowsSql, [...params, ...built.values]),
    built.countSql
      ? pool.query<{ total: string }>(built.countSql, [...params, ...built.countValues])
      : null,
  ]);
  return {
    rows: rows.rows,
    page: count
      ? { total: Number(count.rows[0].total), limit: request.limit ?? undefined, offset: request.offset }
      : {},
  };
}
/**
 * One account's notifications, newest first. Asked for plainly it is the
 * whole list, as it always was. With `limit` and `offset` it is one page
 * and the answer also carries `total` and `unread` (every unread one, not
 * only those on the page); `status=unread` leaves out the ones already read.
 */
async function notificationList(
  req: express.Request,
  column: "student_id" | "supervisor_id" | "coordinator_id" | "director_id" | "admin_id",
  accountId: string,
  cap: string
) {
  const request = req.res?.locals.list as ListRequest | undefined;
  const unreadOnly = request?.status === "unread";
  // Iteration 21: ?kind=action or ?kind=info, for the bell's two tabs.
  const kindFilter =
    req.query.kind === "action" ? " AND COALESCE(kind, 'action') = 'action'" : req.query.kind === "info" ? " AND kind = 'info'" : "";
  const { rows, page } = await listQuery(
    req,
    { order: "created_at DESC, id DESC" },
    `
    SELECT id, ${column}, title, message, type, is_read, created_at,
           link, entity_type, entity_id, kind, action_required, acted_at
    FROM notifications
    WHERE ${column} = $1${unreadOnly ? " AND is_read = FALSE" : ""}${kindFilter}
    ORDER BY created_at DESC, id DESC
    ${cap}
    `,
    [accountId]
  );
  if (page.total === undefined) return { notifications: rows };
  const unread = unreadOnly
    ? page.total
    : Number(
        (
          await pool.query<{ count: string }>(
            `SELECT COUNT(*) AS count FROM notifications WHERE ${column} = $1 AND is_read = FALSE`,
            [accountId]
          )
        ).rows[0].count
      );
  return { notifications: rows, ...page, unread };
}

const accountTables = {
  student: { table: "students", idColumn: "student_id" },
  supervisor: { table: "supervisors", idColumn: "supervisor_id" },
  coordinator: { table: "coordinators", idColumn: "coordinator_id" },
  director: { table: "directors", idColumn: "director_id" },
  admin: { table: "system_admins", idColumn: "admin_id" },
} as const;

const genericResetMessage =
  "If an active account matches that email, password-reset instructions will be sent.";

app.post("/api/auth/password-reset/request", async (req, res) => {
  const role = req.body?.role as keyof typeof accountTables;
  const email =
    typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!(role in accountTables) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: "Enter a valid role and email address." });
  }
  if (!isEmailConfigured() || !process.env.FRONTEND_URL) {
    return res.status(503).json({
      message: "Password recovery is temporarily unavailable. Contact your OJT coordinator.",
    });
  }

  const ipHash = createHash("sha256")
    .update(String(req.ip || req.socket.remoteAddress || "unknown"))
    .digest("hex");
  const ipLimit = await pool.query<{ attempt_count: number }>(
    `
    INSERT INTO password_reset_ip_limits(ip_hash, window_started_at, attempt_count)
    VALUES ($1, NOW(), 1)
    ON CONFLICT (ip_hash) DO UPDATE
    SET attempt_count = CASE
          WHEN password_reset_ip_limits.window_started_at < NOW() - INTERVAL '15 minutes'
            THEN 1
          ELSE password_reset_ip_limits.attempt_count + 1
        END,
        window_started_at = CASE
          WHEN password_reset_ip_limits.window_started_at < NOW() - INTERVAL '15 minutes'
            THEN NOW()
          ELSE password_reset_ip_limits.window_started_at
        END
    RETURNING attempt_count
    `,
    [ipHash]
  );
  if (Number(ipLimit.rows[0]?.attempt_count) > 5) {
    return res.status(429).json({
      message: "Too many password-reset requests. Try again in 15 minutes.",
    });
  }

  let frontendUrl: URL;
  try {
    frontendUrl = new URL(process.env.FRONTEND_URL);
  } catch {
    console.error("FRONTEND_URL must be an absolute HTTP or HTTPS URL.");
    return res.status(503).json({
      message: "Password recovery is temporarily unavailable. Contact your OJT coordinator.",
    });
  }
  if (
    !["http:", "https:"].includes(frontendUrl.protocol) ||
    (frontendUrl.protocol !== "https:" &&
      !["localhost", "127.0.0.1"].includes(frontendUrl.hostname))
  ) {
    console.error("FRONTEND_URL must use HTTPS except for local development.");
    return res.status(503).json({
      message: "Password recovery is temporarily unavailable. Contact your OJT coordinator.",
    });
  }

  const emailHash = createHash("sha256").update(email).digest("hex");
  const throttle = await pool.query(
    `
    INSERT INTO password_reset_requests(email_hash, requested_at)
    VALUES ($1, NOW())
    ON CONFLICT (email_hash) DO UPDATE
      SET requested_at = NOW()
      WHERE password_reset_requests.requested_at < NOW() - INTERVAL '60 seconds'
    RETURNING email_hash
    `,
    [emailHash]
  );
  if (throttle.rows.length === 0) {
    return res.json({ message: genericResetMessage });
  }

  const account = accountTables[role];
  const found = await pool.query<{ id: string; email: string; name: string }>(
    `SELECT ${account.idColumn} AS id, email, name FROM ${account.table}
     WHERE LOWER(email) = $1 AND is_active = TRUE`,
    [email]
  );
  if (found.rows.length === 0) {
    return res.json({ message: genericResetMessage });
  }

  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE password_reset_tokens SET used_at = NOW()
       WHERE role = $1 AND account_id = $2 AND used_at IS NULL`,
      [role, found.rows[0].id]
    );
    await client.query(
      `INSERT INTO password_reset_tokens(role, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 minutes')`,
      [role, found.rows[0].id, tokenHash]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("CREATE PASSWORD RESET TOKEN ERROR:", error);
    return res.status(500).json({ message: "Could not start password recovery." });
  } finally {
    client.release();
  }

  const resetUrl = new URL("/reset-password", frontendUrl);
  resetUrl.searchParams.set("token", rawToken);
  // The email goes out after the reply. Waiting for the mail server here
  // made a known address answer slower than (and, on a mail failure,
  // differently from) an unknown one, which told a caller which emails exist.
  void sendEmail({
    kind: "account",
    to: found.rows[0].email,
    subject: "Reset your INTERNet account password",
    text: `Hello ${found.rows[0].name},\n\nUse this link within 30 minutes to set a new password:\n${resetUrl.href}\n\nIf you did not request this, ignore this message.`,
  }).catch(async (error) => {
    console.error("SEND PASSWORD RESET EMAIL ERROR:", error);
    await pool
      .query(
        "UPDATE password_reset_tokens SET used_at = NOW() WHERE token_hash = $1",
        [tokenHash]
      )
      .catch((cleanupError) =>
        console.error("EXPIRE UNSENT RESET TOKEN ERROR:", cleanupError)
      );
  });

  return res.json({ message: genericResetMessage });
});

// scope: pre-auth reset; acts only on the one student the reset token names, and returns no trainee (checked Plan B Task 10).
app.post("/api/auth/password-reset/confirm", async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const password =
    typeof req.body?.password === "string" ? req.body.password : "";
  if (!/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    return res.status(400).json({ message: "This password-reset link is invalid or expired." });
  }
  if (passwordPolicyError(password)) {
    return res.status(400).json({
      message: "Use 12–128 characters with at least one uppercase letter, one lowercase letter, and one number.",
    });
  }

  const tokenHash = createHash("sha256").update(token).digest("hex");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reset = await client.query<{
      role: keyof typeof accountTables;
      account_id: string;
    }>(
      `SELECT role, account_id FROM password_reset_tokens
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       FOR UPDATE`,
      [tokenHash]
    );
    if (reset.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        message: "This password-reset link is invalid or expired.",
      });
    }

    const { role, account_id: accountId } = reset.rows[0];
    const account = accountTables[role];
    const updated = await client.query(
      `UPDATE ${account.table}
       SET password = $1, auth_version = auth_version + 1,
           must_change_password = FALSE
       WHERE ${account.idColumn} = $2 AND is_active = TRUE`,
      [await hashPassword(password), accountId]
    );
    clearOtpIssued(role, accountId);
    if (updated.rowCount !== 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        message: "This password-reset link is invalid or expired.",
      });
    }
    await client.query(
      `UPDATE password_reset_tokens SET used_at = NOW()
       WHERE role = $1 AND account_id = $2 AND used_at IS NULL`,
      [role, accountId]
    );
    await client.query("COMMIT");
    closeNotificationStreams({ role, id: accountId });
    return res.json({ message: "Password updated. You can now sign in." });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("CONFIRM PASSWORD RESET ERROR:", error);
    return res.status(500).json({ message: "Could not update the password." });
  } finally {
    client.release();
  }
});

// BCRYPT_ROUNDS and BCRYPT_HASH: services/passwordHash.ts.
const PASSWORD_POLICY_MESSAGE =
  "Use 12–128 characters with at least one uppercase letter, one lowercase letter, and one number.";

/** Returns the reason a new password is unacceptable, or null if it is fine. */
function passwordPolicyError(password: unknown): string | null {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128 ||
    !/[a-z]/.test(password) ||
    !/[A-Z]/.test(password) ||
    !/\d/.test(password)
  ) {
    return PASSWORD_POLICY_MESSAGE;
  }
  return null;
}

// Forcing a first-login password change is enforced on the deployed system
// only, so local demo accounts and the API tests keep working unchanged.
const ENFORCE_PASSWORD_CHANGE = process.env.NODE_ENV === "production";
const PASSWORD_CHANGE_PATH =
  /^\/api\/(students|supervisors|coordinators|directors|admins)\/[^/]+\/password\/?$/;

function passwordChangeBlocks(
  req: express.Request,
  mustChangePassword: boolean | undefined,
  role?: string,
  id?: string
): boolean {
  const enforced = ENFORCE_PASSWORD_CHANGE || Boolean(role && id && isOtpForced(role, id));
  return (
    enforced &&
    mustChangePassword === true &&
    !PASSWORD_CHANGE_PATH.test(req.path) &&
    req.path !== "/api/logout"
  );
}

// Sent with every "this login is no longer valid" response so the frontend
// can tell it apart from an ordinary 401/403 (for example a wrong current
// password) and return the user to the login page.
const SESSION_INVALID = "SESSION_INVALID";

const PASSWORD_CHANGE_REQUIRED_RESPONSE = {
  code: "PASSWORD_CHANGE_REQUIRED",
  message: "Set a new password before using the system.",
};

async function hashPassword(
  plain: string
): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/** True for a bcrypt hash made with fewer rounds than BCRYPT_ROUNDS. */
// Only reached for a value verifyPassword accepted: always a whole bcrypt hash.
function needsRehash(stored: string): boolean {
  return bcrypt.getRounds(stored) < BCRYPT_ROUNDS;
}

/**
 * Verifies the current password, stores the new one, and ends every other
 * session for the account. Returns a fresh token for the device that made
 * the change so it stays signed in.
 */
async function changeOwnPassword(
  role: keyof typeof accountTables,
  accountId: string,
  currentPassword: unknown,
  newPassword: unknown,
  actingAs?: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (
    typeof currentPassword !== "string" ||
    typeof newPassword !== "string" ||
    !currentPassword ||
    !newPassword
  ) {
    return {
      status: 400,
      body: { message: "Current and new password are required." },
    };
  }
  const policyError = passwordPolicyError(newPassword);
  if (policyError) {
    return { status: 400, body: { message: policyError } };
  }
  if (newPassword === currentPassword) {
    return {
      status: 400,
      body: { message: "The new password must differ from the current one." },
    };
  }

  const { table, idColumn } = accountTables[role];
  const result = await pool.query<{ password: string }>(
    `SELECT password FROM ${table} WHERE ${idColumn} = $1`,
    [accountId]
  );
  if (result.rows.length === 0) {
    return { status: 404, body: { message: "Account not found." } };
  }
  if (!(await verifyPassword(currentPassword, result.rows[0].password))) {
    return {
      status: 401,
      body: { message: "Current password is incorrect." },
    };
  }

  const updated = await pool.query<{ auth_version: number }>(
    `UPDATE ${table}
     SET password = $1,
         auth_version = auth_version + 1,
         must_change_password = FALSE
     WHERE ${idColumn} = $2
     RETURNING auth_version`,
    [await hashPassword(newPassword), accountId]
  );
  clearOtpIssued(role, accountId);
  closeNotificationStreams({ role, id: accountId });
  return {
    status: 200,
    body: {
      message: "Password updated. Other devices have been signed out.",
      token: signToken(role, accountId, Number(updated.rows[0].auth_version), actingAs),
    },
  };
}

async function verifyPassword(
  plain: string,
  stored: string
): Promise<boolean> {
  // Only a bcrypt hash can match. A plain-text value left from before
  // passwords were hashed never does (npm run db:hash-legacy-passwords).
  if (typeof stored !== "string" || !BCRYPT_HASH.test(stored)) return false;
  return bcrypt.compare(plain, stored);
}

/**
 * After a successful sign-in, stores the password again with
 * BCRYPT_ROUNDS when its hash was made with fewer (the demo seed uses 10),
 * so weaker hashes disappear over time without a password reset. Plain
 * text never reaches this: it cannot sign in.
 */
async function strengthenPasswordHash(
  role: keyof typeof accountTables,
  accountId: string,
  plain: string,
  stored: string
): Promise<void> {
  if (!needsRehash(stored)) return;
  const { table, idColumn } = accountTables[role];
  try {
    await pool.query(
      `UPDATE ${table} SET password = $1 WHERE ${idColumn} = $2 AND password = $3`,
      [await hashPassword(plain), accountId, stored]
    );
  } catch (error) {
    console.error("PASSWORD HASH UPGRADE ERROR:", error);
  }
}

/*
|--------------------------------------------------------------------------
| LOGIN THROTTLING
|--------------------------------------------------------------------------
|
| After LOGIN_MAX_FAILURES failed attempts for the same role + email within
| LOGIN_WINDOW_MINUTES, that login is locked for LOGIN_LOCK_MINUTES. State
| is stored in PostgreSQL (hashed keys only) so it survives restarts and is
| shared by every API instance.
|
*/

const LOGIN_MAX_FAILURES = Math.max(
  1,
  Number(process.env.LOGIN_MAX_FAILURES) || 5
);
const LOGIN_WINDOW_MINUTES = 15;
const LOGIN_LOCK_MINUTES = 15;

function loginAttemptKey(role: string, identifier: unknown): string {
  return createHash("sha256")
    .update(`${role}:${String(identifier ?? "").trim().toLowerCase()}`)
    .digest("hex");
}

// Failed logins per client address, across all accounts (Plan D Task 3: shared via
// Postgres `rate_counters` so multiple API replicas enforce the same allowance).
const LOGIN_IP_MAX_FAILURES = Math.max(
  1,
  Number(process.env.LOGIN_IP_MAX_FAILURES) || 100
);

function loginGuard(role: keyof typeof accountTables): express.RequestHandler {
  return async (req, res, next) => {
    const ip = req.ip || "unknown";
    const ipBucket = `login:ip:${ip}`;
    const ipWindowSec = LOGIN_WINDOW_MINUTES * 60;
    try {
      const ipState = await readHits(pool, ipBucket, ipWindowSec);
      if (ipState.hits >= LOGIN_IP_MAX_FAILURES) {
        res.setHeader("Retry-After", String(ipState.retryAfter));
        return res.status(429).json({
          message: "Too many failed login attempts from this network. Try again later.",
          code: "TOO_MANY",
          retryAfter: ipState.retryAfter,
        });
      }
    } catch {
      // Fail open if rate_counters is temporarily unavailable during boot/migration.
    }
    res.on("finish", () => {
      if (res.statusCode !== 401) return;
      recordHit(pool, ipBucket, ipWindowSec).catch(() => undefined);
    });

    const identifier = req.body?.email;
    if (!identifier || typeof identifier !== "string") return next();
    const tooMany = (lockedUntil: Date) =>
      res.status(429).json({
        message: `Too many failed login attempts. Try again in ${Math.max(
          1,
          Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 60000)
        )} minute(s) or reset your password.`,
      });

    let key = loginAttemptKey(role, identifier);
    try {
      // Count against the account, not the text typed: a student's email
      // and student ID are the same login and share one allowance.
      const { table, idColumn } = accountTables[role];
      const account = await pool.query<{ id: string }>(
        `SELECT ${idColumn} AS id FROM ${table}
         WHERE LOWER(email) = LOWER(TRIM($1))
            ${role === "student" ? `OR ${idColumn}::text = TRIM($1)` : ""}
         LIMIT 1`,
        [identifier]
      );
      if (account.rows[0]) key = loginAttemptKey(role, account.rows[0].id);

      // The attempt is counted before the password is checked, so a burst
      // of parallel guesses cannot all slip in ahead of the lock.
      const state = await pool.query<{ failures: number; locked_until: Date | null }>(
        `
        INSERT INTO login_attempts (key_hash, window_start, failures)
        VALUES ($1, NOW(), 1)
        ON CONFLICT (key_hash) DO UPDATE SET
          failures = CASE
            WHEN login_attempts.locked_until > NOW() THEN login_attempts.failures
            WHEN login_attempts.window_start < NOW() - make_interval(mins => $2)
            THEN 1 ELSE login_attempts.failures + 1 END,
          window_start = CASE
            WHEN login_attempts.locked_until > NOW() THEN login_attempts.window_start
            WHEN login_attempts.window_start < NOW() - make_interval(mins => $2)
            THEN NOW() ELSE login_attempts.window_start END,
          locked_until = CASE
            WHEN login_attempts.locked_until > NOW() THEN login_attempts.locked_until
            WHEN login_attempts.window_start >= NOW() - make_interval(mins => $2)
             AND login_attempts.failures + 1 > $3
            THEN NOW() + make_interval(mins => $4) ELSE NULL END
        RETURNING failures, locked_until
        `,
        [key, LOGIN_WINDOW_MINUTES, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES]
      );
      const lockedUntil = state.rows[0]?.locked_until;
      if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
        return tooMany(lockedUntil);
      }
    } catch (error) {
      console.error("LOGIN THROTTLE CHECK ERROR:", error);
    }

    res.on("finish", () => {
      const query =
        res.statusCode === 401
          ? // The failure that uses up the allowance starts the lock.
            pool.query(
              `UPDATE login_attempts
               SET locked_until = NOW() + make_interval(mins => $3)
               WHERE key_hash = $1 AND failures >= $2 AND locked_until IS NULL`,
              [key, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES]
            )
          : res.statusCode === 200
            ? pool.query(`DELETE FROM login_attempts WHERE key_hash = $1`, [key])
            : // Not a wrong password (bad request, deactivated, server
              // error): give the counted attempt back.
              pool.query(
                `UPDATE login_attempts SET failures = GREATEST(failures - 1, 0)
                 WHERE key_hash = $1 AND locked_until IS NULL`,
                [key]
              );
      query.catch((error) => {
        console.error("LOGIN THROTTLE RECORD ERROR:", error);
      });
    });

    return next();
  };
}

export type AuthedRequest = express.Request & {
  auth?: {
    // Phase 1.6: the OJT Director's portal (/director).
    // Phase 1.7: the IT administrator's portal (/admin).
    role: "coordinator" | "supervisor" | "student" | "director" | "admin";
    id: string;
    // Plan B Task 2: the role the person acts in (a faculty account may hold
    // several) and the account table they sign in from. A token from before
    // has neither; tokenRoles (auth/scope.ts) gives the role's own.
    activeRole: string;
    accountKind: string;
  };
};

type AuthRole = NonNullable<AuthedRequest["auth"]>["role"];

function isAuthRole(value: unknown): value is AuthRole {
  return (
    value === "coordinator" ||
    value === "student" ||
    value === "supervisor" ||
    value === "director" ||
    value === "admin"
  );
}

function signToken(
  role: AuthRole,
  id: string,
  authVersion = 0,
  chosenRole?: string,
  sid?: string
): string {
  // The role's own active role, unless a faculty account acts as another it holds (Plan B, design §7).
  const { activeRole, accountKind } = tokenRoles(role, chosenRole ? { activeRole: chosenRole } : {})!;
  return jwt.sign(
    { role, id, authVersion, activeRole, accountKind, ...(sid ? { sid } : {}) },
    JWT_SECRET,
    { expiresIn: "12h" }
  );
}

/** Creates a persisted session row and returns a signed JWT bound to its `sid`. */
async function issueSessionToken(
  req: express.Request,
  role: AuthRole,
  id: string,
  authVersion = 0,
  chosenRole?: string
): Promise<string> {
  const sid = await createSession(pool, {
    accountKind: role,
    accountId: id,
    userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
    ip: req.ip || "",
  });
  return signToken(role, id, authVersion, chosenRole, sid);
}

// A token handed back at sign-out is refused from then on, even though its
// signature stays valid until it expires.
const REVOKED_TOKEN_SQL =
  "EXISTS (SELECT 1 FROM revoked_tokens WHERE token_hash = $2)";

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Requires a valid Bearer token belonging to a coordinator.
 * Used to protect the coordinator's user-management, monitoring,
 * complaint-resolution, and analytics endpoints below.
 */
async function requireCoordinator(
  req: AuthedRequest,
  res: express.Response,
  next: express.NextFunction
) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : null;

  if (!token) {
    return res.status(401).json({
      message: "Missing authorization token.", code: SESSION_INVALID,
    });
  }

  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({
      message: "Invalid or expired token.", code: SESSION_INVALID,
    });
  }

  const roles =
    typeof payload === "string" ? null : tokenRoles("coordinator", payload);
  if (
    typeof payload === "string" ||
    payload.purpose === "mfa" ||
    payload.role !== "coordinator" ||
    typeof payload.id !== "string" ||
    roles?.activeRole !== "coordinator"
  ) {
    return res.status(403).json({
      message: "Coordinator access only.",
    });
  }

  let account;
  try {
    account = await pool.query<{
      auth_version: number;
      must_change_password: boolean;
      revoked: boolean;
    }>(
      `SELECT auth_version, must_change_password, ${REVOKED_TOKEN_SQL} AS revoked
       FROM coordinators WHERE coordinator_id = $1 AND is_active = TRUE`,
      [payload.id, tokenHash(token)]
    );
  } catch (error) {
    console.error("COORDINATOR ACCOUNT CHECK ERROR:", error);
    return res.status(500).json({
      message: "Failed to validate coordinator access.",
    });
  }

  if (
    account.rows.length === 0 ||
    account.rows[0].revoked ||
    Number(payload.authVersion ?? 0) !== Number(account.rows[0].auth_version)
  ) {
    return res
      .status(401)
      .json({ message: "Invalid or expired token.", code: SESSION_INVALID });
  }
  const sid = typeof payload.sid === "string" ? payload.sid : undefined;
  if (sid && !(await checkSession(pool, sid))) {
    return res.status(401).json({ message: "This session has been revoked.", code: SESSION_INVALID });
  }
  if (passwordChangeBlocks(req, account.rows[0].must_change_password, "coordinator", payload.id)) {
    return res.status(403).json(PASSWORD_CHANGE_REQUIRED_RESPONSE);
  }

  req.auth = {
    role: "coordinator",
    id: payload.id,
    ...roles,
    ...(sid ? { sid } : {}),
  } as AuthedRequest["auth"];

  return enterScope(req, res, next);
}

/**
 * Plan B Task 2: every signed-in request runs inside its scope (auth/scope.ts),
 * read fresh from role grants, so a revoked grant stops at the next request.
 * For staff, a record of a student, company or supervisor outside the scope
 * is "not found", in the route's own words for a missing one; the shared
 * student filters add the scope to every list.
 */
async function enterScope(req: AuthedRequest, res: express.Response, next: express.NextFunction) {
  try {
    const auth = req.auth!;
    const scope = await resolveScope(pool, auth);
    // A faculty account acts only in a role it holds a live grant for: once the grants of the role it
    // acts in are revoked it is refused at once (not shown an empty portal, nor given the office's powers).
    if (auth.role === "coordinator" && scope.kind === "none") {
      return res.status(403).json({
        code: "ROLE_REVOKED",
        message: `Your access as ${auth.activeRole === "instructor" ? "an instructor" : "a coordinator"} has been withdrawn. Ask the OJT Director.`,
      });
    }
    if (auth.role === "coordinator" || auth.role === "director") {
      const notFound = await outsideScopeAnswer(pool, scope, req, auth.role);
      if (notFound) return res.status(404).json({ message: notFound });
    }
    return withScope(scope, () => next());
  } catch (error) {
    console.error("SCOPE ERROR:", error);
    return res.status(500).json({ message: "Failed to validate access." });
  }
}

/** The roles a route may name: the five accounts, and 'instructor' for a faculty account acting as one (Plan B Task 6). */
type RouteRole = AuthRole | "instructor";

function requireRole(roles: RouteRole | RouteRole[]): express.RequestHandler {
  const allowedRoles: RouteRole[] = Array.isArray(roles) ? roles : [roles];

  return async (request, res, next) => {
    const req = request as AuthedRequest;
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;

    if (!token) {
      return res.status(401).json({
        message: "Missing authorization token.", code: SESSION_INVALID,
      });
    }

    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({
        message: "Invalid or expired token.", code: SESSION_INVALID,
      });
    }

    const tokenRole =
      typeof payload !== "string" && isAuthRole(payload.role)
        ? payload.role
        : null;
    // A faculty account acting as an instructor is an instructor here, not a coordinator.
    const roles =
      tokenRole && typeof payload !== "string" ? tokenRoles(tokenRole, payload) : null;
    const acting: RouteRole | null =
      roles && tokenRole === "coordinator" && roles.activeRole === "instructor"
        ? "instructor"
        : roles && roles.activeRole === tokenRole
          ? tokenRole
          : null;
    if (
      !tokenRole ||
      !roles ||
      !acting ||
      !allowedRoles.includes(acting) ||
      typeof payload === "string" ||
      payload.purpose === "mfa" ||
      typeof payload.id !== "string"
    ) {
      return res.status(403).json({
        message: `${allowedRoles.join(" or ")} access only.`,
      });
    }

    const accountQueries: Record<
      AuthRole,
      string
    > = {
      student: `SELECT is_active, auth_version, must_change_password, ${REVOKED_TOKEN_SQL} AS revoked FROM students WHERE student_id = $1`,
      supervisor: `SELECT is_active, auth_version, must_change_password, verification_status, ${REVOKED_TOKEN_SQL} AS revoked FROM supervisors WHERE supervisor_id = $1`,
      coordinator: `SELECT is_active, auth_version, must_change_password, ${REVOKED_TOKEN_SQL} AS revoked FROM coordinators WHERE coordinator_id = $1`,
      director: `SELECT is_active, auth_version, must_change_password, ${REVOKED_TOKEN_SQL} AS revoked FROM directors WHERE director_id = $1`,
      admin: `SELECT is_active, auth_version, must_change_password, ${REVOKED_TOKEN_SQL} AS revoked FROM system_admins WHERE admin_id = $1`,
    };
    try {
      const account = await pool.query<{
        is_active: boolean;
        auth_version: number;
        must_change_password: boolean;
        revoked: boolean;
        verification_status?: string;
      }>(
        accountQueries[tokenRole],
        [payload.id, tokenHash(token)]
      );
      if (
        account.rows.length === 0 ||
        account.rows[0].is_active === false ||
        account.rows[0].revoked ||
        Number(payload.authVersion ?? 0) !== Number(account.rows[0].auth_version)
      ) {
        return res.status(403).json({
          message: "This account is unavailable or its session has expired.",
          code: SESSION_INVALID,
        });
      }
      const sid = typeof payload.sid === "string" ? payload.sid : undefined;
      if (sid && !(await checkSession(pool, sid))) {
        return res.status(401).json({ message: "This session has been revoked.", code: SESSION_INVALID });
      }
      // Plan D Task 6 (D-21): read-only "view as" token enforcement — active check, write refusal, and request audit.
      const impId = typeof payload.impersonation_id === "string" ? payload.impersonation_id : undefined;
      if (impId) {
        const imp = await activeImpersonation(pool, impId);
        if (!imp) {
          return res.status(401).json({ message: "This view-as session has ended or expired.", code: SESSION_INVALID });
        }
        if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && req.path !== "/api/view-as/end") {
          return res.status(403).json({
            message: `Viewing as ${imp.target_name} is read-only.`,
            code: "VIEW_AS_READ_ONLY",
          });
        }
        await auditImpersonationRequest(pool, imp, req.method, req.path).catch(() => undefined);
      }
      if (passwordChangeBlocks(req, account.rows[0].must_change_password, tokenRole, payload.id)) {
        return res.status(403).json(PASSWORD_CHANGE_REQUIRED_RESPONSE);
      }
      // Plan B Task 9: a suspended supervisor approves nothing. Everything they
      // may still write is their own account (services/profileCompleteness.ts).
      if (
        tokenRole === "supervisor" &&
        account.rows[0].verification_status === "suspended" &&
        !suspendedMayWrite(req.method, req.path)
      ) {
        return res.status(403).json({
          code: "SUPERVISOR_SUSPENDED",
          message: "Your account is suspended, so you cannot approve or change anything. Ask the OJT coordinator.",
        });
      }
    } catch (error) {
      console.error("ROLE ACCOUNT CHECK ERROR:", error);
      return res.status(500).json({
        message: "Failed to validate account access.",
      });
    }

    const sid = typeof payload.sid === "string" ? payload.sid : undefined;
    req.auth = { role: tokenRole, id: payload.id, ...roles, ...(sid ? { sid } : {}) } as AuthedRequest["auth"];
    return enterScope(req, res, next);
  };
}

/*
| Phase 1.6. The coordinators and the OJT Director share some pages' data
| (requireStaff). The office's own decisions (managing coordinators, the
| programs and their hours, the OJT rules) are the Director's once an
| active Director account exists; until then the coordinators keep them,
| as before (requireOffice).
*/
const staffRoles = requireRole(["coordinator", "director"]);

const requireStaff: express.RequestHandler = staffRoles;

// Phase 1.7: the IT administrator (routes/admin.ts, and the system pages in routes/console.ts).
const requireAdmin = requireRole("admin");

const requireOffice: express.RequestHandler = (req, res, next) => {
  staffRoles(req, res, async (error?: unknown) => {
    if (error) return next(error);
    try {
      const auth = (req as AuthedRequest).auth;
      if (auth?.role === "director" || !(await hasActiveDirector())) return next();
      return res.status(403).json({
        code: "DIRECTOR_MANAGES",
        message: "The OJT Director manages this now. Ask them to change it.",
      });
    } catch (checkError) {
      console.error("OFFICE CHECK ERROR:", checkError);
      return res.status(500).json({ message: "Failed to check who may change this." });
    }
  });
};

/**
 * Writes one notification row. Pass exactly one of studentId,
 * supervisorId, coordinatorId as the recipient.
 *
 * `entity` names the record it is about, when there is one. `link` names
 * the page to open; left out, it is worked out from the recipient, type,
 * title and entity (services/notificationLinks.ts), so every notification
 * is stored with somewhere to go.
 */
async function createNotification(options: {
  studentId?: string | null;
  supervisorId?: string | null;
  coordinatorId?: string | null;
  /** Phase 1.6: the OJT Director (migration 080). */
  directorId?: string | null;
  /** Phase 1.7: the IT administrator (migration 080's notifications.admin_id). */
  adminId?: string | null;
  title: string;
  message: string;
  type?: string;
  link?: string;
  entity?: { type: string; id: string | number | null | undefined };
  /** Iteration 21: said by the writer; otherwise worked out (services/notificationKinds.ts). */
  kind?: NotificationKind;
  actionRequired?: boolean;
}) {
  const recipients: {
    role: AccountRole;
    id: string;
  }[] = [];
  if (options.studentId) {
    recipients.push({ role: "student", id: options.studentId });
  }
  if (options.supervisorId) {
    recipients.push({ role: "supervisor", id: options.supervisorId });
  }
  if (options.coordinatorId) {
    recipients.push({ role: "coordinator", id: options.coordinatorId });
  }
  if (options.directorId) {
    recipients.push({ role: "director", id: options.directorId });
  }
  if (options.adminId) {
    recipients.push({ role: "admin", id: options.adminId });
  }

  const recipient = recipients[0];
  if (recipients.length !== 1 || !recipient) {
    throw new Error("A notification must have exactly one recipient.");
  }

  // A record without an id is no record: callers pass what they have.
  const entity =
    options.entity && options.entity.id !== undefined && options.entity.id !== null &&
    String(options.entity.id) !== ""
      ? options.entity
      : undefined;
  const link =
    safeLink(options.link) ??
    notificationLink(recipient.role, options.type, options.title, entity);

  // Whether it asks for something (migration 070).
  const rule = notificationKind(recipient.role, options.type, options.title, link);

  const result = await pool.query<{
    id: number;
    title: string;
    message: string;
    type: string;
    created_at: string;
    link: string | null;
    entity_type: string | null;
    entity_id: string | null;
    kind: string;
    action_required: boolean;
    acted_at: string | null;
  }>(
    `
    INSERT INTO notifications
    (student_id, supervisor_id, coordinator_id, title, message, type, is_read,
     link, entity_type, entity_id, kind, action_required, director_id, admin_id)
    VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8, $9, $10, $11, $12, $13)
    RETURNING id, title, message, type, created_at, link, entity_type, entity_id, kind, action_required, acted_at
    `,
    [
      options.studentId || null,
      options.supervisorId || null,
      options.coordinatorId || null,
      options.title,
      options.message,
      options.type || "info",
      link,
      entity ? String(entity.type).slice(0, 40) : null,
      entity ? String(entity.id).slice(0, 80) : null,
      options.kind ?? rule.kind,
      options.actionRequired ?? rule.actionRequired,
      options.directorId || null,
      options.adminId || null,
    ]
  );
  const payload = result.rows[0];
  try {
    await pool.query(
      "SELECT pg_notify('internet_notifications', $1)",
      [JSON.stringify({ recipient, notification: payload })]
    );
  } catch (error) {
    console.error("PUBLISH POSTGRES NOTIFICATION ERROR:", error);
    publishNotification(recipient, payload);
  }

  // Kept in the app whatever the person chose; pushed only if they want
  // this kind of notification on their devices.
  void pushIfWanted(recipient, payload);
}

/** Sends a stored notification to the person's devices if push is set up and they want this kind. */
async function pushIfWanted(
  recipient: { role: AccountRole; id: string },
  payload: { id: number; title: string; message: string; type: string; link: string | null }
): Promise<void> {
  if (!isWebPushConfigured()) return;
  try {
    const wanted = await allowsChannel(pool, recipient.role, recipient.id, categoryOf(payload.type), "push");
    if (wanted) await sendWebPush(recipient, payload);
  } catch (error) {
    console.error("WEB PUSH DELIVERY ERROR:", error);
  }
}

/**
 * Keeps a student's completion date in step with their verified hours.
 * The first time the hours reach the requirement, the student and the
 * coordinators are told; if a later correction takes the hours back under
 * the requirement, the completion date is cleared.
 */
async function syncCompletion(studentId: string): Promise<void> {
  try {
    const result = await pool.query<{
      name: string;
      required_hours: number;
      completed_at: Date | null;
      hours: string;
    }>(
      `
      SELECT s.name, s.required_hours, s.completed_at,
             (
               SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
               WHERE a.student_id = s.student_id AND a.status = 'Verified'
             ) AS hours
      FROM students s WHERE s.student_id = $1
      `,
      [studentId]
    );
    const student = result.rows[0];
    if (!student || !(Number(student.required_hours) > 0)) return;

    const reached = Number(student.hours) >= Number(student.required_hours);
    if (reached && !student.completed_at) {
      await pool.query(
        `UPDATE students SET completed_at = NOW() WHERE student_id = $1`,
        [studentId]
      );
      await createNotification({
        studentId,
        title: "Required OJT hours completed",
        message: `You have completed your ${student.required_hours} required hours. Make sure your documents and tasks are also complete.`,
        type: "attendance",
      });
      await notifyCoordinators({ studentId }, {
        title: "Student completed required hours",
        message: `${student.name} has completed their ${student.required_hours} required OJT hours.`,
        type: "attendance",
        entity: { type: "student", id: studentId },
      });
    } else if (!reached && student.completed_at) {
      await pool.query(
        `UPDATE students SET completed_at = NULL WHERE student_id = $1`,
        [studentId]
      );
    }
  } catch (error) {
    // Bookkeeping must never undo the attendance decision that triggered it.
    console.error("SYNC COMPLETION ERROR:", error);
  }
  // The verified hours changed, so the expected end date may have (Iteration 11).
  projectionsChanged(pool, [studentId], "log");
}

/**
 * Stops a deactivated account from hearing anything further: its open live
 * streams are closed and its devices no longer receive push notifications.
 */
async function cutOffAccount(
  role: "student" | "supervisor",
  accountId: string
): Promise<void> {
  closeNotificationStreams({ role, id: accountId });
  try {
    await pool.query(
      `DELETE FROM web_push_subscriptions WHERE role = $1 AND account_id = $2`,
      [role, accountId]
    );
  } catch (error) {
    console.error("REMOVE PUSH SUBSCRIPTIONS ERROR:", error);
  }
}

/**
 * Sends one notification to the active coordinators whose grant covers what
 * it is about (a trainee, or a supervisor when it names no trainee): never
 * to every coordinator on every campus (Plan B final review C1).
 */
async function notifyCoordinators(
  about: CoordinatorAudience,
  notification: {
    title: string;
    message: string;
    type?: string;
    link?: string;
    entity?: NotificationEntity;
  }
): Promise<void> {
  try {
    const audience = coordinatorAudienceSql("c.coordinator_id", about);
    const coordinators = await pool.query<{ coordinator_id: string }>(
      `SELECT coordinator_id FROM coordinators c WHERE c.is_active = TRUE AND ${audience.sql}`,
      [audience.value]
    );
    await Promise.all(
      coordinators.rows.map((row) =>
        createNotification({
          coordinatorId: String(row.coordinator_id),
          ...notification,
        })
      )
    );
  } catch (error) {
    // A notification failure must never undo the action that caused it.
    console.error("NOTIFY COORDINATORS ERROR:", error);
  }
}

app.get(
  "/api/events",
  requireRole(["coordinator", "student", "supervisor", "director", "admin"]),
  (request, response) => {
    const auth = (request as AuthedRequest).auth;
    if (!auth) {
      return response.status(401).json({ message: "Login is required." });
    }

    response.status(200);
    response.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    const disconnect = registerNotificationStream(auth, response);
    request.on("close", disconnect);
    // A reconnect after a drop: what arrived meanwhile (Iteration 16).
    const after = readAfter(request.query.after);
    if (after !== null) {
      void missedNotifications(pool, auth, after)
        .then((missed) => sendCatchUp(response, missed))
        .catch((error) => console.error("NOTIFICATION CATCH-UP ERROR:", error));
    }
  }
);

/*
|--------------------------------------------------------------------------
| SIGN OUT
|--------------------------------------------------------------------------
|
| Ends this device's session on the server: the token is refused from now
| on and, when the browser sends its push endpoint, that device stops
| receiving the account's notifications. Other devices stay signed in.
|
*/

app.post(
  "/api/logout",
  requireRole(["coordinator", "student", "supervisor", "director", "admin"]),
  async (request, response) => {
    const auth = (request as AuthedRequest).auth;
    const token = (request.headers.authorization || "").slice(7);
    const endpoint = request.body?.endpoint;
    if (!auth || !token) {
      return response.status(401).json({ message: "Login is required." });
    }

    try {
      const decoded = jwt.decode(token);
      const expiresAt =
        typeof decoded === "object" && decoded?.exp
          ? new Date(decoded.exp * 1000)
          : new Date(Date.now() + 12 * 3_600_000);
      await pool.query(
        `INSERT INTO revoked_tokens(token_hash, expires_at) VALUES ($1, $2)
         ON CONFLICT (token_hash) DO NOTHING`,
        [tokenHash(token), expiresAt]
      );
      // Expired tokens are refused by their signature; their rows can go.
      await pool.query(`DELETE FROM revoked_tokens WHERE expires_at < NOW()`);
      if (typeof endpoint === "string" && endpoint) {
        await pool.query(
          `DELETE FROM web_push_subscriptions
           WHERE role = $1 AND account_id = $2 AND endpoint = $3`,
          [auth.role, auth.id, endpoint]
        );
      }
      return response.json({ message: "Signed out." });
    } catch (error) {
      console.error("LOGOUT ERROR:", error);
      return response.status(500).json({ message: "Could not sign out." });
    }
  }
);

app.get("/api/push/vapid-public-key", (_request, response) => {
  // Push switched off is an answer, not a server fault: a 503 here put an error in every
  // page's console where push is not set up (audit F-35). The app reads a null key as "off".
  if (!vapidPublicKey) {
    return response.json({
      publicKey: null,
      configured: false,
      message: "Browser push notifications are not configured.",
    });
  }
  return response.json({ publicKey: vapidPublicKey, configured: true });
});

app.post(
  "/api/push/subscriptions",
  requireRole(["coordinator", "student", "supervisor", "director", "admin"]),
  async (request, response) => {
    const auth = (request as AuthedRequest).auth;
    const subscription = request.body?.subscription;
    if (!auth) {
      return response.status(401).json({ message: "Login is required." });
    }
    if (!isWebPushConfigured()) {
      return response.status(503).json({
        message: "Browser push notifications are not configured.",
      });
    }
    if (
      typeof subscription?.endpoint !== "string" ||
      !subscription.endpoint.startsWith("https://") ||
      typeof subscription?.keys?.p256dh !== "string" ||
      typeof subscription?.keys?.auth !== "string"
    ) {
      return response.status(400).json({ message: "Invalid browser push subscription." });
    }

    try {
      await pool.query(
        `
        INSERT INTO web_push_subscriptions(role, account_id, endpoint, subscription)
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (endpoint) DO UPDATE
        SET role = EXCLUDED.role,
            account_id = EXCLUDED.account_id,
            subscription = EXCLUDED.subscription,
            updated_at = NOW()
        `,
        [auth.role, auth.id, subscription.endpoint, JSON.stringify(subscription)]
      );
      return response.status(201).json({ message: "Browser notifications enabled." });
    } catch (error) {
      console.error("SAVE WEB PUSH SUBSCRIPTION ERROR:", error);
      return response.status(500).json({ message: "Could not enable browser notifications." });
    }
  }
);

// One notification to the signed-in account's own devices, so a person
// (or whoever set the keys up) can see that push really arrives. Nothing is
// written to the notification list.
const testPushAllowed = createRateLimiter(3, 60_000);
app.post(
  "/api/push/test",
  requireRole(["coordinator", "student", "supervisor", "director", "admin"]),
  async (request, response) => {
    const auth = (request as AuthedRequest).auth!;
    if (!isWebPushConfigured()) {
      return response.status(503).json({
        message: "Browser push notifications are not configured.",
      });
    }
    if (!testPushAllowed(`${auth.role}|${auth.id}`)) {
      return response.status(429).json({ message: "Wait a minute before sending another test." });
    }
    try {
      const { sent, failed } = await sendWebPush(auth, {
        id: 0,
        title: "INTERNet test notification",
        message: "Notifications reach this device.",
        link: pushTargets[auth.role].fallback,
      });
      if (sent + failed === 0) {
        return response.status(409).json({
          message: "No device has notifications turned on for this account. Turn them on here first.",
        });
      }
      if (sent === 0) {
        return response.status(502).json({
          message: "The test could not be delivered. Turn notifications off and on again on this device.",
          sent,
          failed,
        });
      }
      return response.json({
        message:
          sent === 1
            ? "A test notification was sent to 1 device."
            : `A test notification was sent to ${sent} devices.`,
        sent,
        failed,
      });
    } catch (error) {
      console.error("TEST WEB PUSH ERROR:", error);
      return response.status(500).json({ message: "The test notification could not be sent." });
    }
  }
);

app.delete(
  "/api/push/subscriptions",
  requireRole(["coordinator", "student", "supervisor", "director", "admin"]),
  async (request, response) => {
    const auth = (request as AuthedRequest).auth;
    const endpoint = request.body?.endpoint;
    if (!auth || typeof endpoint !== "string") {
      return response.status(400).json({ message: "A browser subscription endpoint is required." });
    }

    try {
      await pool.query(
        `DELETE FROM web_push_subscriptions
         WHERE role = $1 AND account_id = $2 AND endpoint = $3`,
        [auth.role, auth.id, endpoint]
      );
      return response.json({ message: "Browser notifications disabled." });
    } catch (error) {
      console.error("DELETE WEB PUSH SUBSCRIPTION ERROR:", error);
      return response.status(500).json({ message: "Could not disable browser notifications." });
    }
  }
);

/*
|--------------------------------------------------------------------------
| FILE / IMAGE UPLOAD
|--------------------------------------------------------------------------
*/

// A refusal the person can fix (wrong file type, not a real image): the error
// handler shows its message with a 400 instead of the generic server-fault answer.
function uploadRefusal(message: string) {
  return httpError(400, message);
}

const rawUpload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 5 * 1024 * 1024,
  },

  fileFilter: (_req, file, cb) => {
    // The file is stored under its own extension, so the extension must be
    // an allowed one and agree with the declared type.
    const extension = path.extname(file.originalname).toLowerCase();

    if (documentMimeTypes[extension] === file.mimetype) {
      cb(null, true);
    } else {
      cb(
        uploadRefusal(
          "Only JPG, JPEG, PNG, PDF, DOC, and DOCX files are allowed."
        )
      );
    }
  },
});

const documentMimeTypes: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

const rawDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (documentMimeTypes[extension] !== file.mimetype) {
      callback(
        uploadRefusal("Upload a PDF, DOC, DOCX, JPG, JPEG, or PNG file.")
      );
      return;
    }
    callback(null, true);
  },
});

// The filters above only see the file's name and the type the browser
// claims. Before any route handler runs, the first bytes of the file must
// also be what that extension really starts with, so a renamed file of
// another kind is refused. Files are held in memory, so a refused one is
// simply dropped.
const startsWith = (buffer: Buffer, bytes: number[]) =>
  buffer.length >= bytes.length &&
  bytes.every((byte, index) => buffer[index] === byte);

const fileSignatures: Record<string, (buffer: Buffer) => boolean> = {
  ".jpg": (buffer) => startsWith(buffer, [0xff, 0xd8, 0xff]),
  ".jpeg": (buffer) => startsWith(buffer, [0xff, 0xd8, 0xff]),
  ".png": (buffer) =>
    startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  // The PDF header may be preceded by a little leading data.
  ".pdf": (buffer) => buffer.subarray(0, 1024).includes("%PDF-"),
  ".doc": (buffer) =>
    startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  // A .docx file is a zip archive.
  ".docx": (buffer) => startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]),
};

function withSignatureCheck(uploader: multer.Multer) {
  return {
    single(field: string): express.RequestHandler {
      const parse = uploader.single(field);
      return (req, res, next) => {
        parse(req, res, (error?: unknown) => {
          if (error) return next(error);
          if (!req.file) return next();

          const extension = path.extname(req.file.originalname).toLowerCase();
          const matches = fileSignatures[extension];
          if (!matches || !matches(req.file.buffer)) {
            return next(
              uploadRefusal(
                "That file is not a real " +
                  extension.slice(1).toUpperCase() +
                  " file. Choose the original file and try again."
              )
            );
          }
          // The bytes as they arrived, before anything is changed: an
          // attested offline time-in compares them with the hash its phone
          // signed (routes/offlineTimeIn.ts).
          res.locals.uploadSha256 = createHash("sha256").update(req.file.buffer).digest("hex");
          // An image loses its camera details (place, time, device) before it
          // is stored. PDFs and Office files are stored as sent.
          if (extension === ".jpg" || extension === ".jpeg" || extension === ".png") {
            req.file.buffer = stripImageMetadata(req.file.buffer);
            req.file.size = req.file.buffer.length;
          }
          next();
        });
      };
    },
  };
}

const upload = withSignatureCheck(rawUpload);
const documentUpload = withSignatureCheck(rawDocumentUpload);

registerLoginRoutes(app, { ENFORCE_PASSWORD_CHANGE, loginGuard, pool, signToken, strengthenPasswordHash, verifyPassword });

registerStudentBasicsRoutes(app, { pool, requireRole });

export type LivenessReport = {
  /** The check this photo passed; absent on time-ins from before the levels. */
  level: LivenessLevel;
  completed: LivenessPrompt[];
  flash: "passed" | "inconclusive" | "skipped";
  sharpness: number | null;
  duration_ms: number | null;
  attempts: number | null;
};

/**
 * Checks a time-in's ticket and report. Returns the report to store, or the
 * reason the time-in is refused.
 */
function readLivenessReport(
  studentId: string,
  ticket: unknown,
  rawReport: unknown,
  /** "liveness" for a time-in; "break-end-check" for End break on the strict level (Iteration 22). */
  purpose = "liveness"
): { report: LivenessReport; ticketId: string } | { problem: string } {
  const refusal = {
    problem:
      "Finish the camera check to time in. If it will not work on your device, ask your supervisor to record your time-in.",
  };
  if (typeof ticket !== "string" || !ticket) return refusal;

  let claims: jwt.JwtPayload;
  try {
    const payload = jwt.verify(ticket, JWT_SECRET);
    if (typeof payload === "string") return refusal;
    claims = payload;
  } catch {
    return {
      problem: "The camera check expired. Run it again to time in.",
    };
  }
  if (claims.purpose !== purpose || claims.sub !== studentId) return refusal;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(typeof rawReport === "string" ? rawReport : "");
  } catch {
    return refusal;
  }
  if (!parsed || typeof parsed !== "object") return refusal;

  const completed = Array.isArray(parsed.completed)
    ? parsed.completed.filter(isLivenessPrompt)
    : [];
  const flash =
    parsed.flash === "passed" || parsed.flash === "skipped" ? parsed.flash : "inconclusive";

  // Every prompt on the ticket must be done; on the strict level, when the
  // light check did not clearly pass, the spare prompt is required as well.
  const required = requiredPrompts(claims, flash);
  if (required.length < 1 || !required.every((prompt) => completed.includes(prompt as LivenessPrompt))) {
    return refusal;
  }

  const number = (value: unknown, max: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(max, Math.round(value * 100) / 100)
      : null;

  return {
    // A ticket issued before tickets had ids is known by its own fingerprint.
    ticketId:
      typeof claims.jti === "string" && claims.jti
        ? claims.jti
        : createHash("sha256").update(ticket).digest("hex"),
    report: {
      level: claims.level === "standard" ? "standard" : "strict",
      completed: [...new Set(completed)],
      flash,
      sharpness: number(parsed.sharpness, 100_000),
      duration_ms: number(parsed.duration_ms, 600_000),
      attempts: number(parsed.attempts, 20),
    },
  };
}

registerTimeClockRoutes(app, { JWT_SECRET, createNotification, pool, readLivenessReport, requireRole, syncCompletion, upload });

registerAttendanceFixRoutes(app, { createNotification, pool, readLivenessReport, requireRole, upload });

registerSupervisorAttendanceRoutes(app, { createNotification, listQuery, notifyCoordinators, pool, requireRole, syncCompletion, upload });

registerStudentHomeRoutes(app, { notifyCoordinators, pool, requireRole, upload });

registerNotificationInboxRoutes(app, { notificationList, pool, requireRole });

registerScheduleViewRoutes(app, { pool, requireRole, schedulePatternOf });

registerCoordinatorAccountRoutes(app, { ENFORCE_PASSWORD_CHANGE, JWT_SECRET, LOGIN_LOCK_MINUTES, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MINUTES, SESSION_INVALID, accountTables, createNotification, cutOffAccount, hashPassword, issueSessionToken, listQuery, loginAttemptKey, loginGuard, passwordPolicyError, pool, requireCoordinator, requireRole, strengthenPasswordHash, studentScope, syncCompletion, verifyPassword });

const STALE_PENDING_DAYS = 2;

// A rejected log stays flagged until the coordinator settles it.
function openRejectionCondition(alias: string): string {
  return `(${alias}.status = 'Rejected' AND ${alias}.flag_acknowledged_at IS NULL)`;
}

function missingTimeoutCondition(alias: string): string {
  return `(${alias}.time_out IS NULL AND ${alias}.date < CURRENT_DATE)`;
}

function stalePendingCondition(alias: string): string {
  return `(${alias}.status = 'Pending' AND ${alias}.date < CURRENT_DATE - ${STALE_PENDING_DAYS})`;
}

function flaggedLogCondition(alias: string): string {
  return `(${openRejectionCondition(alias)} OR ${missingTimeoutCondition(alias)} OR ${stalePendingCondition(alias)})`;
}

export type StudentScope = {
  filters: StudentFilters;
  /** Conditions on the students table under alias "s", each starting " AND ". */
  sql: string;
  /** The same, for a query on `students` with no alias. */
  plain: string;
  /** For a table with only a student id: "<column> is one of the chosen students". */
  ofStudent: (column: string) => string;
  /** Turns the filter markers in a query into numbered parameters after its own. */
  bind: (sql: string, params?: readonly unknown[]) => { text: string; values: unknown[] };
  /** Runs a query that uses the conditions above. */
  query: (sql: string, params?: readonly unknown[]) => Promise<QueryResult<any>>;
};

/**
 * The coordinator's filters for a request (services/studentScope.ts): term,
 * college, program, block, company and supervisor, all optional. With none
 * of them every fragment is empty and a query is exactly what it was.
 */
function studentScope(query: unknown): StudentScope | { problem: string } {
  const read = readStudentFilters((query ?? {}) as Record<string, unknown>);
  if ("problem" in read) return read;
  const { filters } = read;
  const bind = (sql: string, params: readonly unknown[] = []) => bindFilters(sql, params, filters);
  return {
    filters,
    sql: filterConditions(filters, "s"),
    plain: filterConditions(filters, ""),
    ofStudent: (column) => filterOfStudent(filters, column),
    bind,
    query: (sql, params = []) => {
      const bound = bind(sql, params);
      return pool.query(bound.text, bound.values);
    },
  };
}

registerCoordinatorOversightRoutes(app, { STALE_PENDING_DAYS, createNotification, flaggedLogCondition, listQuery, missingTimeoutCondition, openRejectionCondition, pool, requireCoordinator, stalePendingCondition, studentScope });

registerTaskRoutes(app, { createNotification, pool, requireRole, upload });

registerEvaluationRoutes(app, { accountTables, createNotification, notificationList, notifyCoordinators, pool, requireCoordinator, requireRole, studentScope });

/** True once an active OJT Director account exists. Until then the coordinators keep the office's powers. */
async function hasActiveDirector(): Promise<boolean> {
  const found = await pool.query(`SELECT 1 FROM directors WHERE is_active = TRUE LIMIT 1`);
  return found.rows.length > 0;
}

registerProfileRoutes(app, { changeOwnPassword, hasActiveDirector, notificationList, pool, requireCoordinator, requireRole });

registerSupervisorInternRoutes(app, { notifyCoordinators, pool, requireRole, upload });

/** A student's schedule pattern: one week, or two taking turns from the anchor Monday (migration 061). */
async function schedulePatternOf(studentId: string): Promise<{ weeks: 1 | 2; anchor: string | null }> {
  const found = await pool.query<{ weeks: number; anchor: string | null }>(
    `SELECT COALESCE(schedule_weeks, 1)::int AS weeks, TO_CHAR(schedule_anchor, 'YYYY-MM-DD') AS anchor
     FROM students WHERE student_id = $1`,
    [studentId]
  );
  const row = found.rows[0];
  return row && Number(row.weeks) === 2 && row.anchor ? { weeks: 2, anchor: row.anchor } : { weeks: 1, anchor: null };
}

registerOjtSettingsRoutes(app, { createNotification, documentUpload, listQuery, notifyCoordinators, pool, requireCoordinator, requireRole, schedulePatternOf, studentScope });

/*
|--------------------------------------------------------------------------
| UNKNOWN API ROUTE
|--------------------------------------------------------------------------
|
| IMPORTANT:
| This MUST remain at the bottom of all /api routes.
|
*/

/*
|--------------------------------------------------------------------------
| EXTENSION ROUTES
|--------------------------------------------------------------------------
|
| Absences, task editing, bulk import, announcements, coordinator password
| resets and complaint replies live in routes/extensions.ts.
|
*/

registerAppealRoutes(app, { pool, requireRole, createNotification, notifyCoordinators, syncCompletion });
registerMessageRoutes(app, { pool, requireRole, createNotification, pushNotification: pushIfWanted });
registerFormPrefillRoutes(app, { pool, requireRole });
registerAccountDetailRoutes(app, { pool, requireRole, requireCoordinator });
registerSupervisorProfileRoutes(app, { pool, requireRole, requireCoordinator, savePrivateFile, deletePrivateFile });
registerProjectionRoutes(app, { pool, requireRole });
registerOfflineTimeInRoutes(app, {
  pool,
  requireRole,
  createNotification,
  photoUpload: upload.single("image"),
  savePrivateFile,
  deletePrivateFile,
  jwtSecret: JWT_SECRET,
});
registerAttachmentRoutes(app, { pool, requireRole });
registerConsoleRoutes(app, {
  pool,
  requireCoordinator,
  requireAdmin,
  requireRole,
  flaggedLogCondition,
  pushConfigured: isWebPushConfigured,
  createRateLimiter,
});
registerImportRoutes(app, { pool, requireRole });
registerOpsCenterRoutes(app, { pool, requireAdmin, createRateLimiter });
registerQueryRoutes(app, { pool, requireRole });
registerAnnouncementRoutes(app, { pool, requireStaff, pushNotification: pushIfWanted });
registerOfflineReportRoutes(app, { pool, requireRole });
registerAcademicRoutes(app, { pool, requireCoordinator, requireStaff, requireOffice });
registerInstitutionRoutes(app, { pool, requireCoordinator });
registerPasskeyRoutes(app, { pool, requireRole });
registerSupervisorDeskRoutes(app, { pool, requireRole, requireCoordinator, createNotification, notifyCoordinators });
registerProgrammeRoutes(app, { pool, requireRole, requireCoordinator, createNotification });
registerDeliverableRoutes(app, { pool, requireRole });
// Phase 1.2: the clearance board, the deployment gate's setting, and the student's own readiness.
registerClearanceRoutes(app, { pool, requireRole, requireCoordinator, requireStaff, requireOffice, createNotification });
// Phase 2.1: a company's point for the geofence, and the student's fence.
registerGeofenceRoutes(app, { pool, requireRole, requireCoordinator });
registerDepartmentRoutes(app, { pool, requireCoordinator });
// Phase 2.2: students choose their agency in a window; the coordinator assigns.
registerCompanyChoiceRoutes(app, { pool, requireRole, requireCoordinator, createNotification });
// Phase 2.3: planned visits, calls and message check-ins.
registerMonitoringPlanRoutes(app, { pool, requireCoordinator });
// Phase 2.4: hard copies received, with an optional transmittal scan.
registerHardCopyRoutes(app, { pool, requireCoordinator, upload, savePrivateFile, deletePrivateFile, readPrivateFile });
// Phase 2.5: the coordinator approves or returns a completion request.
registerCompletionDecisionRoutes(app, { pool, requireCoordinator, createNotification });
// Phase 2.6: semesters, programs whose OJT spans two terms, and carrying students over.
registerSemesterRoutes(app, { pool, requireCoordinator });
// Phase 1.4: overtime requests and their approval.
registerOvertimeRoutes(app, { pool, requireRole, upload, savePrivateFile, deletePrivateFile, readPrivateFile, createNotification });
// Phase 1.3: HTE status, screenings, the MOA file and agency requests.
registerHteRoutes(app, { pool, requireRole, requireCoordinator, requireStaff, requireOffice, upload, savePrivateFile, deletePrivateFile, readPrivateFile, createNotification, notifyCoordinators });
// Phase 1.5: the instructor's evaluation, the grade sheet and the final grade's release.
registerFinalGradeRoutes(app, { pool, requireRole, requireCoordinator, requireStaff, requireOffice, createNotification });
// Phase 1.6: the OJT Director's own routes.
registerDirectorRoutes(app, { pool, requireDirector: requireRole("director") });
// Plan B Task 6: who holds which role, switching between them, and the Instructor's portal and accounts.
registerRoleRoutes(app, {
  pool,
  requireAnyone: requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]),
  signFacultyToken: (id, authVersion, activeRole) => signToken("coordinator", id, authVersion, activeRole),
});
registerInstructorRoutes(app, { pool, requireInstructor: requireRole("instructor"), createNotification });
registerInstructorAccountRoutes(app, {
  pool,
  requireCoordinator,
  requireDirector: requireRole("director"),
  hashPassword,
  passwordPolicyError,
});
// Phase 1.7: the IT administrator's own routes. A temporary password goes to its owner by email only.
registerAdminRoutes(app, {
  pool,
  requireAdmin,
  pushConfigured: isWebPushConfigured,
  loginAttemptKey,
  send: (email) => sendEmail(email),
  emailConfigured: () => isEmailConfigured(),
  closeStreams: (account) => closeNotificationStreams(account),
  siteAddress: () => (process.env.FRONTEND_URL || "").trim().replace(/\/+$/, "") || null,
  // A new or reactivated Director or administrator account: the rest of the office is told.
  notify: (recipient, title, message) =>
    createNotification({
      ...(recipient.role === "director" ? { directorId: recipient.id } : { adminId: recipient.id }),
      title,
      message,
      type: "account",
      link: recipient.role === "director" ? "/director/notifications" : "/admin/notifications",
    }),
});
// Revisions, November 2026: the trainee's feedback form, progress reports and narrative drafts.
registerTraineeRecordRoutes(app, { pool, requireRole, notifyCoordinators });
// Plan A Task 4: the form template library, its versions and their approval (routes/templates.ts).
// Plan A Task 6: faculty are told about a new form version straight after a publish.
const startTemplateNotices = () => void tryEnqueue("templates.notify", {}, { singletonKey: "templates.notify" });
registerTemplateRoutes(app, { pool, requireRole, onPublished: startTemplateNotices });
/** Tells one person about a form template, through the app's notifications (push follows their settings). */
const tellAboutTemplate: Tell = (to, note) =>
  createNotification({
    ...(to.role === "coordinator" ? { coordinatorId: to.id } : to.role === "director" ? { directorId: to.id } : { adminId: to.id }),
    title: note.title,
    message: note.message,
    type: note.type,
    link: note.link,
    entity: note.entity,
  });
// Approved template versions whose effective date has come are published, checked every minute.
// One that can no longer go out by itself is given up on, and its approver and the admins told once.
registerWorker(
  "templates.publish_due",
  async () => {
    const { published, skipped, failed } = await publishDue(pool, { tell: tellAboutTemplate });
    if (published.length || skipped.length || failed.length) logger.info({ published, skipped, failed }, "scheduled form template versions");
    if (published.length) startTemplateNotices();
  },
  { policy: "short", cron: "* * * * *", retryLimit: 0 }
);
// Plan A Task 5: the administrators are told when a template file could not be purged
// or backed up safely (the file is kept; templates/retention.ts). Once per version and
// reason (backupAlerts), again only when it changes, and when the problems clear.
async function tellAdminsAboutTemplateBackups(title: string, message: string) {
  const admins = await pool.query<{ admin_id: string }>(`SELECT admin_id FROM system_admins WHERE is_active`);
  for (const admin of admins.rows) {
    await createNotification({ adminId: admin.admin_id, title, message, type: "system", link: "/admin/form-backups" }).catch((err) =>
      logger.warn({ err }, "an administrator could not be told about form template backups")
    );
  }
}
// Archived template versions past their deletion date: 02:30 Manila (18:30 UTC).
registerWorker(
  "templates.purge",
  async () => {
    const { purged, skipped } = await purgeDue(pool, { dryRun: false });
    if (purged.length || skipped.length) logger.info({ purged, skipped }, "form template purge");
    // A legal hold, a version in use or a lock race is expected (never told); the rest once each.
    const { raised } = await backupAlerts(pool, skipped, purged, "purge");
    if (raised.length) {
      await tellAdminsAboutTemplateBackups(
        "Old form template files were kept",
        `${raised.length} archived form template version(s) were due for deletion but kept, because their backup could not be verified (${[...new Set(raised.map((p) => p.reason))].join(", ")}). Check the template backups.`
      );
    }
  },
  { policy: "short", cron: "30 18 * * *", retryLimit: 0 }
);
// Every template file backed up and every copy checked: 03:00 Manila (19:00 UTC).
registerWorker(
  "templates.backup_verify",
  async () => {
    const report = await verifyBackups(pool);
    if (!report.configured) {
      logger.warn("form template backups are not configured (R2_TEMPLATE_BACKUP_BUCKET, TEMPLATE_BACKUP_KEYS): nothing backed up or checked");
      return;
    }
    logger.info(
      { backedUp: report.backedUp, rebackedUp: report.rebackedUp, rekeyed: report.rekeyed.length, verified: report.verified.length, failed: report.failed },
      "form template backup check"
    );
    const healthy = [...report.verified, ...report.backedUp, ...report.rebackedUp, ...report.rekeyed];
    const { raised, cleared } = await backupAlerts(pool, report.failed, healthy, "verify");
    if (raised.length) {
      await tellAdminsAboutTemplateBackups(
        "A form template backup failed its check",
        `${raised.length} form template version(s) have no good backup (${[...new Set(raised.map((f) => f.reason))].join(", ")}). Their files are kept until a backup passes.`
      );
    }
    if (cleared.length) {
      await tellAdminsAboutTemplateBackups(
        "Form template backups are good again",
        `${cleared.length} form template version(s) reported earlier now have a backup that passes its check.`
      );
    }
  },
  { policy: "short", cron: "0 19 * * *", retryLimit: 0 }
);
// Plan A Task 6: faculty told about new form versions (in the app, push, and email when set up),
// and reminded on the 3rd and 7th Manila day until they acknowledge (templates/notify.ts).
const templateNoticeEmail: Emailer = async (to, subject, text) => {
  const person = (await pool.query<{ email: string | null }>(`SELECT email FROM coordinators WHERE coordinator_id = $1`, [to.id])).rows[0];
  if (!person?.email) return false;
  if (!(await allowsChannel(pool, "coordinator", to.id, categoryOf(NOTICE_TYPE), "email"))) return false;
  await sendEmail({ to: person.email, subject, text });
  return true;
};
registerWorker(
  "templates.notify",
  async () => {
    const run = await sendTemplateNotices(pool, { tell: tellAboutTemplate, email: isEmailConfigured() ? templateNoticeEmail : null });
    if (run.planned || run.sent || run.cancelled || run.failed) logger.info(run, "form template notices");
  },
  { policy: "short", cron: "*/5 * * * *", retryLimit: 0 }
);

// Plan A Task 8: a trainee's filled form as an exact PDF (templates/pdf.ts). Gotenberg is
// given 30 s; a failed conversion is tried 3 more times with a growing delay
// (FORMS_PDF_RETRY_DELAY_SECONDS, 10 by default; the tests use 1). One waiting job per render.
registerWorker<{ id: number }>("forms.render_pdf", async ({ id }) => runRender(pool, Number(id)), {
  policy: "short",
  retryLimit: RENDER_ATTEMPTS - 1,
  retryDelay: retryDelaySeconds(),
  retryBackoff: true,
  pollingIntervalSeconds: 1,
});
// Expired form PDFs (done/failed past FORMS_PDF_RETENTION_DAYS, default 7): 02:45 Manila (18:45 UTC).
registerWorker(
  "forms.purge_renders",
  async () => {
    const result = await purgeOldRenders(pool);
    if (result.deleted || result.filesRemoved || result.failed) logger.info(result, "form PDF render purge");
  },
  { policy: "short", cron: "45 18 * * *", retryLimit: 0 }
);
// Plan D Task 5 (F-25): email a system-issued 12-char one-time password (outside EMAIL_DAILY_LIMIT).
registerWorker<{ to: string; name: string; role: string; password: string }>(
  "accounts.send_otp",
  async ({ to, name, role, password }) => {
    if (!isEmailConfigured()) return;
    await sendEmail({
      to,
      subject: "Your INTERNet one-time password",
      text: `Hello ${name},\n\nA one-time password has been issued for your INTERNet ${role} account:\n\n    ${password}\n\nYou will be asked to choose a new password as soon as you sign in.\n`,
    });
  },
  { policy: "short", retryLimit: 3, retryDelay: 30, retryBackoff: true }
);

// Plan D Task 8: commit a validated bulk import batch atomically.
registerWorker<{ batchId: string }>(
  "imports.commit",
  async ({ batchId }) => {
    await commitImportBatch(pool, String(batchId));
  },
  { policy: "short", retryLimit: 1, retryDelay: 10, retryBackoff: false, pollingIntervalSeconds: 1 }
);

// Plan D Task 9: weekly backup restore test (Sunday 03:00 Asia/Manila = Saturday 19:00 UTC).
registerWorker<{ recordedBy?: string }>(
  "backups.restore_test",
  async (data) => {
    await runBackupRestoreTest(pool, { recordedBy: data?.recordedBy ?? "system" });
  },
  { policy: "short", retryLimit: 1, retryDelay: 60, retryBackoff: false, cron: "0 19 * * 6" }
);

// Plan C Task 1: refresh trainee_facts materialized view concurrently every 5 min (or on demand).
registerWorker(
  "facts.refresh",
  async () => {
    await refreshFacts(pool);
  },
  { policy: "short", retryLimit: 2, retryDelay: 15, retryBackoff: true, cron: "*/5 * * * *" }
);

// Plan C Task 7: deliver scheduled / throttled announcements to frozen recipients.
registerWorker(
  "announcement.send",
  async (data: { announcementId?: number }) => {
    if (data?.announcementId) {
      await deliverFrozenAnnouncement(pool, pushIfWanted, Number(data.announcementId));
    }
  },
  { policy: "standard", retryLimit: 3, retryDelay: 30, retryBackoff: true }
);

registerExtensionRoutes(app, {
  pool,
  requireRole,
  requireCoordinator,
  requireStaff,
  requireOffice,
  createNotification,
  notifyCoordinators,
  hashPassword,
  passwordPolicyError,
  loginAttemptKey,
  closeNotificationStreams,
  upload,
  savePrivateFile,
  deletePrivateFile,
});

// Test-only: lets a test prove an unexpected error answers without internals.
if (process.env.ALLOW_TEST_WRITES === "true" && process.env.NODE_ENV !== "production") {
  app.get("/api/__test/throw", () => {
    throw new Error('relation "secret_table" does not exist');
  });
  app.get("/api/__test/not-found", () => {
    throw new NotFound();
  });
  // Job-queue tests: enqueue test.echo and read the queue back (jobs/queue.ts).
  app.post("/api/__test/jobs/echo", async (req, res) => {
    const { payload, fail, singletonKey, queue } = req.body ?? {};
    const id = await enqueue((typeof queue === "string" ? queue : "test.echo") as JobName, { payload: String(payload ?? ""), fail: fail === true }, {
      singletonKey: typeof singletonKey === "string" ? singletonKey : undefined,
    });
    res.json({ id });
  });
  app.get("/api/__test/jobs", async (req, res) => {
    const jobs = await listJobs({
      state: typeof req.query.state === "string" ? req.query.state : undefined,
      name: typeof req.query.name === "string" ? req.query.name : undefined,
    });
    res.json({ jobs });
  });
  const echoWorker = async ({ payload, fail }: { payload: string; fail?: boolean }) => {
    if (fail) throw new Error("test.echo asked to fail");
    await pool.query("INSERT INTO job_probe (payload) VALUES ($1)", [payload]);
  };
  registerWorker("test.echo", echoWorker, { retryLimit: 3, retryDelay: 1, retryBackoff: false, policy: "short", pollingIntervalSeconds: 0.5 });
  registerWorker("test.echo_standard", echoWorker, { retryLimit: 3, retryDelay: 1, retryBackoff: false, pollingIntervalSeconds: 0.5 });
}

app.use(
  "/api",
  (
    req,
    res
  ) => {
    return res.status(404).json({
      message:
        `API route not found: ${req.method} ${req.originalUrl}`,
    });
  }
);

/**
 * G-4: what the route modules cut out of this file are handed (each one
 * takes the few it uses: routes/*.ts, registerXRoutes(app, deps)).
 */
export type ServerDeps = {
  ENFORCE_PASSWORD_CHANGE: typeof ENFORCE_PASSWORD_CHANGE;
  JWT_SECRET: typeof JWT_SECRET;
  LOGIN_LOCK_MINUTES: typeof LOGIN_LOCK_MINUTES;
  LOGIN_MAX_FAILURES: typeof LOGIN_MAX_FAILURES;
  LOGIN_WINDOW_MINUTES: typeof LOGIN_WINDOW_MINUTES;
  SESSION_INVALID: typeof SESSION_INVALID;
  STALE_PENDING_DAYS: typeof STALE_PENDING_DAYS;
  accountTables: typeof accountTables;
  changeOwnPassword: typeof changeOwnPassword;
  createNotification: typeof createNotification;
  cutOffAccount: typeof cutOffAccount;
  documentUpload: typeof documentUpload;
  flaggedLogCondition: typeof flaggedLogCondition;
  hasActiveDirector: typeof hasActiveDirector;
  hashPassword: typeof hashPassword;
  issueSessionToken: typeof issueSessionToken;
  listQuery: typeof listQuery;
  loginAttemptKey: typeof loginAttemptKey;
  loginGuard: typeof loginGuard;
  missingTimeoutCondition: typeof missingTimeoutCondition;
  notificationList: typeof notificationList;
  notifyCoordinators: typeof notifyCoordinators;
  openRejectionCondition: typeof openRejectionCondition;
  passwordPolicyError: typeof passwordPolicyError;
  pool: typeof pool;
  readLivenessReport: typeof readLivenessReport;
  requireCoordinator: typeof requireCoordinator;
  requireRole: typeof requireRole;
  schedulePatternOf: typeof schedulePatternOf;
  signToken: typeof signToken;
  stalePendingCondition: typeof stalePendingCondition;
  strengthenPasswordHash: typeof strengthenPasswordHash;
  studentScope: typeof studentScope;
  syncCompletion: typeof syncCompletion;
  upload: typeof upload;
  verifyPassword: typeof verifyPassword;
};

/*
|--------------------------------------------------------------------------
| GLOBAL ERROR HANDLER
|--------------------------------------------------------------------------
*/

app.use(
  (
    error: any,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (res.headersSent) {
      logger.error({ err: error, reqId: req.id }, "error after the response had started");
      return next(error);
    }

    if (
      error instanceof multer.MulterError
    ) {
      return res.status(400).json({
        message:
          error.code === "LIMIT_FILE_SIZE"
            ? "That file is too large. Choose a smaller file and try again."
            : "The file could not be uploaded. Please try again.",
        error:
          error.message,
      });
    }

    // A refusal the person can act on (bad JSON, a rejected upload) says so
    // with its own 4xx. Anything else is a fault on our side: the details go
    // to the log, and the browser gets only a code to quote.
    const status = error?.status;
    if (
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 499 &&
      error.expose === true
    ) {
      return res.status(status).json({ message: error.message });
    }

    logger.error({ err: error, reqId: req.id }, "unhandled request error");
    const auth = (req as express.Request & { auth?: { role?: string; id?: string | number } }).auth;
    const routePattern = req.route?.path ? `${req.method} ${req.baseUrl}${req.route.path}` : `${req.method} ${req.path}`;
    void recordServerError(pool, {
      route: routePattern,
      error,
      reqId: req.id,
      account: auth?.role && auth?.id !== undefined ? { role: auth.role, id: String(auth.id) } : null,
    }).catch(() => undefined);

    return res.status(500).json({
      message: `Something went wrong on our side. Try again; if it keeps happening, report it with code ${req.id}.`,
      code: req.id,
    });
  }
);

/*
|--------------------------------------------------------------------------
| SERVER
|--------------------------------------------------------------------------
*/

const PORT =
  process.env.PORT || 5000;

if (!isAzureBlobStorageConfigured()) {
  console.warn(
    "Durable file storage is not configured; uploaded files currently use local disk."
  );
}

// Same as app.listen, but with timeouts that Node validates at startup.
const server = http.createServer({ ...serverTimeouts }, app);
// Also called when the server could not start, with the error (as app.listen did).
let startupReported = false;
const onStartup = (error?: Error) => {
  if (startupReported) return;
  startupReported = true;
  {
    if (error) {
      const inUse = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      console.error(
        inUse
          ? `Port ${PORT} is already in use, so this server did not start. Another copy of the backend is probably still running; stop it (or end its "node" process) and start again.`
          : `The backend could not start: ${error.message}`
      );
      process.exit(1);
    }

    console.log(
      `Backend running on port ${PORT}`
    );

    console.log(
      `Server timezone: ${PH_TIME_ZONE}`
    );
    startPostgresNotificationListener(pool);
    // The official form templates' files (templates/seed.ts): stored, or put back
    // under their key when missing, here where the file store is mounted (not in
    // db:migrate, which on Railway runs without the volume). Never blocks serving.
    void seedTemplateFiles(pool)
      .then((report) => {
        for (const line of describeSeedReport(report)) (report.problems.length ? console.error : console.log)(line);
      })
      .catch((err) => logger.error({ err }, "form template seeding did not run"));
    // The job queue starts after the migrations (npm start runs them first). If it is slow or fails,
    // the API still serves; jobs just do not run until the next start.
    void Promise.race([
      startQueue(databaseUrl),
      new Promise((_, reject) => setTimeout(() => reject(new Error("job queue start timed out")), 10000).unref()),
    ]).catch((err) => logger.error({ err }, "job queue did not start"));
    startDeadlineReminderScheduler(pool, createNotification);
    startTimeOutReminderScheduler(pool, createNotification);
    // The supervisor's evening summary of daily reports (services/supervisorDigest.ts).
    startSupervisorDigestScheduler(pool, createNotification);
    // Clean days count on their own two working days after the day (services/autoCount.ts).
    startAutoCountScheduler(
      pool,
      {
        createNotification,
        afterCounted: async (studentId) => {
          await syncCompletion(studentId);
          await syncLivenessStrict(pool, studentId);
        },
      },
      MAX_SHIFT_HOURS
    );
    // The nightly photo clean-up rides on the same check (services/photoPurge.ts).
    // The weekly pack of uploaded files to the backup bucket, while they are on this server's disk (Iteration 15).
    startDigestScheduler(pool, [sendCoordinatorDigests, runPhotoPurgeIfDue, runUploadsPackIfDue]);
  }
};
server.once("error", onStartup);
server.listen(PORT, () => onStartup());

/*
| Stopping cleanly (audit, November 2026). The host stops the server with
| SIGTERM on every deploy and restart. Before, that cut off whatever was in
| flight (a time-in being saved, an upload). Now the server stops taking new
| requests, lets the ones it has finish for up to 8 seconds (the live
| notification streams never finish on their own, so they are closed at the
| end), then closes the database pool and exits.
*/
let stopping = false;
function stopCleanly(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received: finishing the requests in progress, then stopping.`);
  const finish = () => {
    void stopQueue()
      .catch((err) => logger.error({ err }, "job queue did not stop cleanly"))
      .then(() => pool.end())
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  const deadline = setTimeout(() => {
    server.closeAllConnections?.();
    finish();
  }, 8000);
  deadline.unref();
  server.close(() => {
    clearTimeout(deadline);
    finish();
  });
  server.closeIdleConnections?.();
}
process.once("SIGTERM", () => stopCleanly("SIGTERM"));
process.once("SIGINT", () => stopCleanly("SIGINT"));
