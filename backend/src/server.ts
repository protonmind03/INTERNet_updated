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
import type { JobName } from "./jobs/registry";
import { httpError, NotFound } from "./services/httpError";
import { startQueue, stopQueue, registerWorker, enqueue, listJobs, tryEnqueue } from "./jobs/queue";
import { serverTimeouts } from "./services/httpTimeouts";
import multer from "multer";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import { NOTIFICATION_COLUMN, type AccountRole } from "./services/accountRoles";
import {
  concernScopeCondition,
  currentScope,
  outsideScopeAnswer,
  placementInScope,
  resolveScope,
  scopeCondition,
  supervisorInScope,
  supervisorScopeSql,
  tokenRoles,
  traineeInScope,
  traineeScopeSql,
  withScope,
} from "./auth/scope";
import { registerClearanceRoutes } from "./routes/clearance";
import { profileView, readOwnProfile, registerSupervisorProfileRoutes, saveOwnProfile } from "./routes/supervisorProfile";
import { suspendedMayWrite } from "./services/profileCompleteness";
import { registerRoleRoutes, signInRole } from "./routes/roles";
import { coordinatorAudienceSql, coordinatorCoversStudentSql, coordinatorCoversSupervisorSql, type CoordinatorAudience } from "./auth/grants";
import { registerInstructorRoutes } from "./routes/instructor";
import { registerInstructorAccountRoutes } from "./routes/instructorAccounts";
import { registerDirectorRoutes } from "./routes/director";
import { readOnlyMiddleware } from "./middleware/readOnly";
import { initFlagsPool } from "./ops/flags";
import { concurrency, limit, readHits, recordHit } from "./ops/limits";
import { confirmMfa, enrolMfa, hasMfaEnabled, isAdminIpAllowed, mfaStatus, verifyMfaChallenge, type MfaRole } from "./ops/mfa";
import { activeImpersonation, auditImpersonationRequest, endImpersonation, startImpersonation, type ViewAsTargetKind } from "./ops/impersonation";
import { clearOtpIssued, isOtpForced } from "./ops/otp";
import { commitImportBatch } from "./ops/imports";
import { runBackupRestoreTest } from "./ops/restoreTest";
import { refreshFacts } from "./filters/facts";
import { recordRestrictedDocumentAccess } from "./ops/privacy";
import { installQueryCounter, queryCounterMiddleware } from "./ops/queryCounter";
import { checkReadiness, recordServerError } from "./ops/problems";
import { registerImportRoutes } from "./routes/imports";
import { registerOpsCenterRoutes } from "./routes/opsCenter";
import { registerQueryRoutes } from "./routes/query";
import { deliverFrozenAnnouncement, registerAnnouncementRoutes } from "./routes/announcements";
import { registerOfflineReportRoutes } from "./routes/offlineReports";
import { checkSession, createSession, listSessions, revokeOwnSession } from "./ops/sessions";
import { registerAdminRoutes } from "./routes/admin";
import { registerFinalGradeRoutes } from "./routes/finalGrades";
import { applyPlacement, inTransaction, PlacementError, typedCompanyProblem } from "./services/placementService";
import { registerHteRoutes } from "./routes/htes";
import { hoursSql } from "./services/creditedHours";
import { registerOvertimeRoutes } from "./routes/overtime";
import { registerGeofenceRoutes } from "./routes/geofence";
import { registerDepartmentRoutes } from "./routes/departments";
import { DepartmentError, companyIdByName, holdingText, placeSupervisor } from "./services/departments";
import { registerCompanyChoiceRoutes } from "./routes/companyChoices";
import { registerMonitoringPlanRoutes } from "./routes/monitoringPlan";
import { registerHardCopyRoutes } from "./routes/hardCopies";
import { registerCompletionDecisionRoutes } from "./routes/completionDecision";
import { registerSemesterRoutes } from "./routes/semesters";
import { judgeGeo } from "./services/geofence";
import { deploymentBlock } from "./services/deploymentClearance";
import { BCRYPT_HASH, BCRYPT_ROUNDS } from "./services/passwordHash";
import { recordUpload, uploadQuota } from "./services/uploadQuota";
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
import { autoCountOnSql, cleanLogSql, startAutoCountScheduler } from "./services/autoCount";
import { consentRequired, hasCurrentConsent } from "./services/privacy";
import { allowsChannel, categoryOf } from "./services/notificationPreferences";
import { startDigestScheduler } from "./services/digests";
import { sendCoordinatorDigests } from "./services/insights";
import { auditMiddleware } from "./services/audit";
import { registerAcademicRoutes } from "./routes/academics";
import { registerSupervisorDeskRoutes } from "./routes/supervisorDesk";
import { registerProgrammeRoutes } from "./routes/programme";
import { readPattern } from "./services/schedules";
import { projectionsChanged } from "./services/projection";
import { staleDecision } from "./services/versions";
import { readRange } from "./services/analyticsRange";
import { registerDeliverableRoutes } from "./routes/deliverables";
import { registerRequirementRoutes } from "./routes/requirements";
import { registerTraineeRecordRoutes } from "./routes/traineeRecord";
import {
  appliesTo,
  attachItem,
  coordinatorReviews,
  oneOff,
  restrictedDocument,
  syncItemWithDocument,
} from "./services/deliverables";
import { readReleaseDay, released, scheduledLater } from "./services/taskRelease";
import { registerConsoleRoutes } from "./routes/console";
import { registerOfflineTimeInRoutes } from "./routes/offlineTimeIn";
import { registerAppealRoutes } from "./routes/appeals";
import { registerMessageRoutes } from "./routes/messages";
import { composeFullName, composePhilippineAddress, computeAgeFromDateOfBirth, registerFormPrefillRoutes } from "./routes/formPrefill";
import { registerAccountDetailRoutes } from "./routes/accountDetails";
import { registerProjectionRoutes } from "./routes/projections";
import { registerAttachmentRoutes } from "./routes/attachments";
import { registerInstitutionRoutes } from "./routes/institution";
import { registerTimeRecordRoutes } from "./routes/timeRecord";
import { markActed, notificationKind, type NotificationKind } from "./services/notificationKinds";
import { registerPasskeyRoutes } from "./routes/passkeys";
import { recordStepVerification, verifyStep, type PasskeyStep } from "./services/passkeys";
import { campusForCreate } from "./services/campuses";
import { loadCatalogue, requiredHoursFor, requiredHoursProblem, resolvePlacement, wholeHours } from "./services/academics";
import {
  bindFilters,
  concernInScope,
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
import {
  readClockSkew,
  readOfflineStamp,
  type LogTimes,
  type OfflineAction,
} from "./services/offlineActions";
import { registerExtensionRoutes } from "./routes/extensions";
import { PH_TIME_ZONE, phMoment, phToday, usePhilippineProcessTime } from "./services/phTime";
import { cleanId, sameId, sqlSameId } from "./services/ids";
import { isLivenessPrompt, pickLivenessPrompts, requiredPrompts, syncLivenessStrict, type LivenessLevel, type LivenessPrompt } from "./services/liveness";
import { REDO_UNDO_MINUTES, redoWindow, removeMissedRedoAbsence } from "./services/photoRedo";
import { describeSeedReport, seedTemplateFiles } from "./templates/seed";
import { publishDue, type Tell } from "./templates/lifecycle";
import { backupAlerts, purgeDue, verifyBackups } from "./templates/retention";
import { NOTICE_TYPE, sendTemplateNotices, type Emailer } from "./templates/notify";
import { registerTemplateRoutes } from "./routes/templates";
import { purgeOldRenders, RENDER_ATTEMPTS, retryDelaySeconds, runRender } from "./templates/pdf";
import {
  correctedTime,
  judgeLunch,
  judgeTimeIn,
  loadDayPlan,
  loadDayRuleSettings,
  lunchLateMinutes,
  planForApp,
} from "./services/dayRules";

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

type AuthedRequest = express.Request & {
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

/*
|--------------------------------------------------------------------------
| DATABASE TEST
|--------------------------------------------------------------------------
*/

app.get("/api/test-db", async (_req, res) => {
  // Diagnostic endpoint: unavailable in production so it cannot be used to
  // probe the database from the public internet.
  if (process.env.NODE_ENV === "production") {
    return res.status(404).json({ message: "Not found." });
  }
  try {
    const result = await pool.query(
      "SELECT NOW() AS now"
    );

    return res.json({
      message: "Database connected!",
      timezone: PH_TIME_ZONE,
      time: result.rows[0].now,
    });
  } catch (error) {
    console.error(
      "DATABASE ERROR:",
      error
    );

    return res.status(500).json({
      message:
        "Database connection failed.",
      error:
        error instanceof Error
          ? error.message
          : String(error),
    });
  }
});

/*
|--------------------------------------------------------------------------
| STUDENT LOGIN
|--------------------------------------------------------------------------
*/

// scope: pre-auth sign-in; reads the one student the login id names, and returns only that account (checked Plan B Task 10).
app.post(
  "/api/login/student",
  loginGuard("student"),
  async (req, res) => {
    try {
      const {
        email,
        password,
      } = req.body;

      if (!email || !password) {
        return res.status(400).json({
          message:
            "Email and password are required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            email,
            password,
            name,
            program,
            company,
            supervisor_id,
            required_hours,
            is_active,
            auth_version,
            must_change_password
          FROM students
          WHERE LOWER(email) = LOWER(TRIM($1))
          OR student_id::text = TRIM($1)
          `,
          [
            email,
          ]
        );

      if (result.rows.length === 0) {
        return res.status(401).json({
          message:
            "Invalid student email or password.",
        });
      }

      const student =
        result.rows[0];

      const passwordOk = await verifyPassword(
        password,
        student.password
      );

      if (!passwordOk) {
        return res.status(401).json({
          message:
            "Invalid student email or password.",
        });
      }

      if (student.is_active === false) {
        return res.status(403).json({
          message:
            "This account has been deactivated. Please contact your OJT coordinator.",
        });
      }

      await strengthenPasswordHash(
        "student",
        String(student.student_id),
        password,
        student.password
      );
      delete student.password;
      student.must_change_password =
        (ENFORCE_PASSWORD_CHANGE || isOtpForced("student", String(student.student_id))) &&
        student.must_change_password === true;

      return res.json({
        message:
          "Login successful!",
        student,
        must_change_password: student.must_change_password,
        token: signToken(
          "student",
          String(student.student_id),
          Number(student.auth_version)
        ),
      });
    } catch (error) {
      console.error(
        "STUDENT LOGIN ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Login failed.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| SUPERVISOR LOGIN
|--------------------------------------------------------------------------
*/

app.post(
  "/api/login/supervisor",
  loginGuard("supervisor"),
  async (req, res) => {
    try {
      const {
        email,
        password,
      } = req.body;

      if (!email || !password) {
        return res.status(400).json({
          message:
            "Email and password are required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            supervisor_id,
            email,
            password,
            name,
            company,
            supervisor_department_name(supervisors) AS department,
            is_active,
            auth_version,
            must_change_password
          FROM supervisors
          WHERE LOWER(email) = LOWER(TRIM($1))
          `,
          [
            email,
          ]
        );

      if (result.rows.length === 0) {
        return res.status(401).json({
          message:
            "Invalid supervisor email or password.",
        });
      }

      const supervisor =
        result.rows[0];

      const passwordOk = await verifyPassword(
        password,
        supervisor.password
      );

      if (!passwordOk) {
        return res.status(401).json({
          message:
            "Invalid supervisor email or password.",
        });
      }

      if (supervisor.is_active === false) {
        return res.status(403).json({
          message:
            "This account has been deactivated. Please contact your OJT coordinator.",
        });
      }

      await strengthenPasswordHash(
        "supervisor",
        String(supervisor.supervisor_id),
        password,
        supervisor.password
      );
      delete supervisor.password;
      supervisor.must_change_password =
        (ENFORCE_PASSWORD_CHANGE || isOtpForced("supervisor", String(supervisor.supervisor_id))) &&
        supervisor.must_change_password === true;

      return res.json({
        message:
          "Login successful!",
        supervisor,
        must_change_password: supervisor.must_change_password,
        token: signToken(
          "supervisor",
          String(supervisor.supervisor_id),
          Number(supervisor.auth_version)
        ),
      });
    } catch (error) {
      console.error(
        "SUPERVISOR LOGIN ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Supervisor login failed.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET STUDENT INFORMATION
|--------------------------------------------------------------------------
*/

// Iteration 20. Registered here, before GET /api/student/:studentId, which
// would otherwise take /api/student/signature for a student id.
registerTimeRecordRoutes(app, { pool, requireRole, savePrivateFile, deletePrivateFile, readPrivateFile });

app.get(
  "/api/student/:studentId",
  requireRole(["student", "supervisor", "coordinator"]),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }
      if (auth?.role === "student" && !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own student information.",
        });
      }
      if (auth?.role === "supervisor") {
        const assignment = await pool.query(
          `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
          [studentId, auth.id]
        );
        if (assignment.rows.length === 0) {
          return res.status(403).json({
            message: "You can only view your assigned interns.",
          });
        }
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            email,
            name,
            program,
            company
          FROM students
          WHERE student_id = $1
          `,
          [studentId]
        );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message:
            "Student not found.",
        });
      }

      return res.json({
        student:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "GET STUDENT ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get student information.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET TASKS FOR STUDENT
|--------------------------------------------------------------------------
*/

app.get(
  "/api/tasks/student/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only view your own tasks." });
      }
      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            title,
            status,
            description,
            assigned_by,
            assigned_by_id,
            priority,
            due_date,
            submission_notes,
            submission_file,
            submitted_at,
            review_notes,
            review_rating,
            reviewed_at,
            created_at,
            attachment_file,
            attachment_name,
            group_task_id,
            (SELECT g.name FROM task_groups g WHERE g.id = tasks.task_group_id) AS team_name
          FROM tasks
          WHERE student_id = $1
            AND ${released()}
          ORDER BY due_date ASC
          `,
          [studentId]
        );

      return res.json(result.rows);
    } catch (error) {
      console.error(
        "GET TASKS ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get tasks.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET STUDENT ATTENDANCE
|--------------------------------------------------------------------------
*/

app.get(
  "/api/attendance/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own attendance.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            review_notes,
            verified_by,
            verified_at,
            correction_note,
            corrected_at,
            capture_method,
            recorded_offline,
            (offline_time_in_request IS NOT NULL) AS offline_time_in,
            (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'attendance' AND px.owner_id = attendance.id AND px.removed_at IS NULL) AS pictures,
            accomplishments,
            time_corrected_at,
            time_correction_reason,
            rejection_scope,
            photo_rejection_reason,
            photo_rejected_at,
            photo_redo_status,
            photo_redo_due_at,
            ${DAY_RULE_COLUMNS},
            -- The latest appeal on this log, if any.
            -- 2026-10-27: a clean pending day counts on its own after this day (services/autoCount.ts).
            ${autoCountOnSql("attendance", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = attendance.student_id)", MAX_SHIFT_HOURS)} AS auto_count_on,
            auto_counted,
            (SELECT JSON_BUILD_OBJECT('id', p.id, 'kind', p.kind, 'status', p.status, 'decision_note', p.decision_note)
               FROM attendance_appeals p WHERE p.attendance_id = attendance.id
              ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS appeal,
            -- The tasks the student said they worked on that day.
            (SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', wt.id, 'title', wt.title) ORDER BY wt.id), '[]'::json)
               FROM attendance_tasks wx JOIN tasks wt ON wt.id = wx.task_id
              WHERE wx.attendance_id = attendance.id) AS tasks
          FROM attendance
          WHERE student_id = $1
          ORDER BY
            date DESC,
            id DESC
          `,
          [studentId]
        );

      // Today's rules, so the app shows when the time-in opens and when the
      // day becomes afternoon-only without working either out itself.
      const today = planForApp(await loadDayPlan(pool, String(studentId), phToday()));

      return res.json({
        attendance:
          result.rows,
        today,
      });
    } catch (error) {
      console.error(
        "GET ATTENDANCE ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get attendance records.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| CAMERA CHECK (LIVENESS)
|--------------------------------------------------------------------------
|
| A time-in photo used to be any file the student chose. Now the app's
| camera has to see a live face follow a few prompts before the student
| takes the photo. The prompts are picked here, at random, and handed out
| in a short-lived signed ticket, so a recording made earlier will not
| match them. The time-in below is refused without a ticket and a report
| saying every prompt in it was completed. The rules and the two levels
| (standard, strict) are in services/liveness.ts.
|
| The check itself runs on the student's device, so this is a strong
| deterrent rather than proof: the supervisor still sees the photo and
| verifies the day.
|
*/

const LIVENESS_TICKET_MINUTES = 10;

type LivenessReport = {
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

app.post(
  "/api/attendance/liveness-challenge",
  requireRole("student"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth) return res.status(401).json({ message: "Sign in again." });

    try {
      // Phase 1.2: not cleared, with the gate on: no camera check for a time-in,
      // so the student is told why before taking a photo that would be refused.
      if (req.body?.purpose !== "break-end") {
        const notCleared = await deploymentBlock(pool, auth.id);
        if (notCleared) return res.status(403).json(notCleared);
      }
      const student = await pool.query<{ liveness_strict: boolean }>(
        `SELECT liveness_strict FROM students WHERE student_id = $1`,
        [auth.id]
      );
      // Iteration 22: on the strict level, End break also runs the camera check, with the
      // standard prompts. A ticket for it cannot be used for a time-in (its purpose differs).
      if (req.body?.purpose === "break-end") {
        if (!student.rows[0]?.liveness_strict) return res.json({ needed: false });
        const picked = pickLivenessPrompts("standard");
        const ticket = jwt.sign({ purpose: "break-end-check", level: "standard", ...picked }, JWT_SECRET, {
          subject: auth.id,
          expiresIn: `${LIVENESS_TICKET_MINUTES}m`,
          jwtid: randomUUID(),
        });
        return res.json({ needed: true, ticket, level: "standard", ...picked, expires_in: LIVENESS_TICKET_MINUTES * 60 });
      }
      const level: LivenessLevel = student.rows[0]?.liveness_strict ? "strict" : "standard";
      const { prompts, spare } = pickLivenessPrompts(level);
      const ticket = jwt.sign({ purpose: "liveness", level, prompts, spare }, JWT_SECRET, {
        subject: auth.id,
        expiresIn: `${LIVENESS_TICKET_MINUTES}m`,
        // What marks this ticket as spent once a time-in has used it.
        jwtid: randomUUID(),
      });
      // The app counts down the last minute from its own clock, so it is
      // told how long the ticket lasts rather than when it ends.
      return res.json({ ticket, level, prompts, spare, expires_in: LIVENESS_TICKET_MINUTES * 60 });
    } catch (error) {
      console.error("LIVENESS CHALLENGE ERROR:", error);
      return res.status(500).json({ message: "Could not start the camera check." });
    }
  }
);

/** What the day's rules wrote on a log (migration 065), for every answer the app reads. */
const DAY_RULE_COLUMNS = `
  session,
  credited_from,
  late_minutes,
  geo_status,
  geo_distance_m,
  geo_source,
  geo_needs_review,
  -- Phase 2.7: why a time-in came without a photo.
  no_photo_reason,
  TO_CHAR(scheduled_start, 'HH24:MI') AS scheduled_start,
  lunch_late_minutes
`;

/*
|--------------------------------------------------------------------------
| RECORD TIME IN
|--------------------------------------------------------------------------
*/

app.post(
  "/api/attendance",
  requireRole("student"),
  upload.single("image"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    // Set once this request has spent its camera-check ticket.
    let spentTicket: string | undefined;
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        student_id,
        note,
        notes,
      } = req.body;

      if (!student_id) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }
      if (!auth || !sameId(auth.id, String(student_id))) {
        return res.status(403).json({
          message: "You can only record your own attendance.",
        });
      }
      if (!req.file) {
        return res.status(400).json({
          message: "An attendance photo is required to record time-in.",
        });
      }
      // The app asks for agreement to the privacy notice before the first
      // photo. The server insists on it too only when told to (see
      // services/privacy.ts), so an older copy of the app keeps working.
      if (consentRequired()) {
        const consent = await pool.query<{ privacy_consent_version: string | null }>(
          `SELECT privacy_consent_version FROM students WHERE student_id = $1`,
          [auth.id]
        );
        if (!hasCurrentConsent(consent.rows[0]?.privacy_consent_version)) {
          return res.status(403).json({
            code: "CONSENT_REQUIRED",
            message:
              "Read and agree to the privacy notice before timing in. Reload the app if you are not shown it.",
          });
        }
      }
      // Phase 1.2: with the deployment gate on, only a student cleared for deployment times in.
      const notCleared = await deploymentBlock(pool, auth.id);
      if (notCleared) return res.status(403).json(notCleared);
      // Phase 2.1: where the time-in was made, when the location check is on. Only the distance is kept.
      const geo = await judgeGeo(pool, auth.id, req.body, "online");
      if (!["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
        return res.status(400).json({
          message: "Attendance photo must be a JPG or PNG image.",
        });
      }

      // The photo must come from the in-app camera check, not a chosen file.
      const liveness = readLivenessReport(
        String(student_id),
        req.body.liveness_ticket,
        req.body.liveness_report
      );
      if ("problem" in liveness) {
        return res.status(400).json({ message: liveness.problem });
      }

      // The day's rules (services/dayRules.ts), after the photo and the camera
      // check are read and before the check is spent: a time-in before the window opens is refused with when it opens.
      const timedInAt = new Date();
      const dayRules = await loadDayRuleSettings(pool);
      const dayPlan = await loadDayPlan(pool, String(student_id), phToday(timedInAt), dayRules);
      const verdict = judgeTimeIn(dayPlan, timedInAt, dayRules);
      if (!verdict.ok) {
        return res.status(409).json({
          code: verdict.code,
          opensAt: verdict.opensAt,
          message: verdict.message,
          day: planForApp(dayPlan),
        });
      }

      // One camera check, one time-in: the ticket is spent here, and a
      // second request carrying it is refused whatever else it holds.
      const spent = await pool.query(
        `INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
        [liveness.ticketId]
      );
      if (spent.rows.length === 0) {
        return res.status(409).json({
          code: "LIVENESS_TICKET_USED",
          message: "This camera check was already used for a time-in. Run it again to time in.",
        });
      }
      spentTicket = liveness.ticketId;

      /*
      |--------------------------------------------------------------------------
      | VERIFY STUDENT
      |--------------------------------------------------------------------------
      */

      const studentResult =
        await pool.query(
          `
          SELECT
            student_id,
            name,
            company
          FROM students
          WHERE student_id = $1
          `,
          [student_id]
        );

      if (
        studentResult.rows.length === 0
      ) {
        return res.status(404).json({
          message:
            "Student does not exist.",
        });
      }

      /*
      |--------------------------------------------------------------------------
      | CHECK TODAY'S ATTENDANCE
      |--------------------------------------------------------------------------
      */

      const existing =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url
          FROM attendance
          WHERE student_id = $1
          AND date = CURRENT_DATE
          LIMIT 1
          `,
          [student_id]
        );

      if (
        existing.rows.length > 0
      ) {
        return res.status(409).json({
          message:
            "You already logged attendance today.",
          attendance:
            existing.rows[0],
        });
      }

      /*
      |--------------------------------------------------------------------------
      | IMAGE
      |--------------------------------------------------------------------------
      */

      uploadedFileName = await savePrivateFile(req.file);
      const imageUrl = `/uploads/${uploadedFileName}`;

      /*
      |--------------------------------------------------------------------------
      | NOTE
      |--------------------------------------------------------------------------
      */

      const submittedNote =
        typeof note === "string"
          ? note
          : typeof notes === "string"
            ? notes
            : null;

      const cleanNote =
        submittedNote &&
        submittedNote.trim() !== ""
          ? submittedNote.trim()
          : null;

      /*
      |--------------------------------------------------------------------------
      | INSERT ATTENDANCE
      |--------------------------------------------------------------------------
      |
      | NOW() is Philippine time because the PostgreSQL
      | connection is opened with PH_PG_OPTIONS (services/phTime.ts).
      |
      */

      const result =
        await pool.query(
          `
          INSERT INTO attendance
          (
            student_id,
            date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            capture_method,
            liveness_checks,
            session,
            credited_from,
            late_minutes,
            scheduled_start,
            credited_until,
            geo_status,
            geo_distance_m,
            geo_source,
            geo_needs_review
          )
          VALUES
          (
            $1,
            $5::date,
            $6::timestamptz,
            NULL,
            NULL,
            NULL,
            NULL,
            $2,
            'Pending',
            $3,
            'liveness',
            $4::jsonb,
            $7,
            $8::timestamptz,
            $9,
            $10::time,
            $11::timestamptz,
            $12,
            $13,
            $14,
            COALESCE($15::boolean, FALSE)
          )
          RETURNING
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            capture_method,
            ${DAY_RULE_COLUMNS}
          `,
          [
            student_id,
            cleanNote,
            imageUrl,
            JSON.stringify(liveness.report),
            dayPlan.date,
            timedInAt,
            verdict.session,
            verdict.creditedFrom,
            verdict.lateMinutes,
            verdict.scheduledStart,
            verdict.creditedUntil,
            geo?.status ?? null,
            geo?.distance_m ?? null,
            geo?.source ?? null,
            geo?.needs_review ?? false,
          ]
        );
        result.rows[0].day = planForApp(dayPlan);

      // Feature 7: alert the assigned supervisor that a new log is waiting
      // for verification. A notification failure must not undo the log.
      try {
        const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
          `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
          [student_id]
        );
        const supervisorId = owner.rows[0]?.supervisor_id;
        if (supervisorId) {
          await createNotification({
            supervisorId,
            title: "Attendance log awaiting verification",
            message: `${owner.rows[0].name} timed in on ${result.rows[0].date}. Review the attendance photo and confirm the log.`,
            type: "attendance",
            entity: { type: "attendance", id: result.rows[0].id },
          });
        }
      } catch (notifyError) {
        console.error("TIME-IN SUPERVISOR NOTIFICATION ERROR:", notifyError);
      }

      return res.status(201).json({
        message:
          "Attendance recorded successfully.",
        attendance:
          result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNRECORDED ATTENDANCE PHOTO:", cleanupError);
        });
      }
      // Two time-in requests raced past the "already logged" check; the
      // unique index on (student_id, date) let only the first one through.
      if ((error as { code?: string })?.code === "23505") {
        return res.status(409).json({
          message: "You already logged attendance today.",
        });
      }
      // The time-in failed on the server's side, not the student's: give
      // the ticket back so the same camera check can be sent again.
      if (spentTicket) {
        await pool
          .query(`DELETE FROM liveness_ticket_uses WHERE jti = $1`, [spentTicket])
          .catch(() => undefined);
      }
      console.error(
        "TIME-IN ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to record attendance.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| STEPS RECORDED OFFLINE
|--------------------------------------------------------------------------
|
| Break, back-to-work and time-out may carry `occurred_at` (when the button
| was pressed) and `client_request_id` (the app's own id for the action),
| sent together by a phone that had no connection at the time. The rules are
| in services/offlineActions.ts. A request with neither field is a live one
| and takes this server's clock, exactly as before.
|
*/

type AttendanceStep = {
  at: Date | null;
  requestId: string | null;
  /** How far the phone's clock was from the server's, for a step sent from offline; null when not measured. */
  skewSeconds?: number | null;
};

/**
 * Works out the time to record for a break, back-to-work or time-out.
 * Returns null when it has already answered the request itself: with the
 * first answer again when the same action is sent twice, or with the reason
 * the offline time cannot be used.
 */
async function attendanceStepFor(
  req: express.Request,
  res: express.Response,
  action: OfflineAction
): Promise<AttendanceStep | null> {
  const auth = (req as AuthedRequest).auth;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.occurred_at === undefined && body.client_request_id === undefined) {
    return { at: null, requestId: null };
  }

  const logId = Number(req.params.id);
  if (typeof body.client_request_id === "string" && Number.isInteger(logId)) {
    const seen = await pool.query<{
      student_id: string;
      attendance_id: number;
      action: string;
      response: unknown;
    }>(
      `SELECT student_id, attendance_id, action, response
       FROM offline_action_ledger WHERE client_request_id = $1`,
      [body.client_request_id]
    );
    if (seen.rows.length > 0) {
      const first = seen.rows[0];
      if (
        sameId(first.student_id, auth?.id) &&
        first.attendance_id === logId &&
        first.action === action
      ) {
        res.json({
          message: "Already recorded.",
          attendance: first.response,
          replayed: true,
        });
      } else {
        res.status(409).json({ message: "That request id was used for something else." });
      }
      return null;
    }
  }

  const log = Number.isInteger(logId)
    ? await pool.query<LogTimes>(
        `SELECT time_in, break_time, break_end_time
         FROM attendance WHERE id = $1 AND student_id = $2`,
        [logId, auth?.id]
      )
    : { rows: [] as LogTimes[] };

  const stamp = readOfflineStamp(body, action, log.rows[0] ?? null);
  if (stamp.kind === "invalid") {
    res.status(stamp.status).json({ message: stamp.message });
    return null;
  }
  return stamp.kind === "offline"
    ? { at: stamp.occurredAt, requestId: stamp.requestId, skewSeconds: readClockSkew(body) }
    : { at: null, requestId: null };
}

/**
 * The day's rules for a lunch step (services/dayRules.ts): refused on an
 * afternoon-only or a morning-only day, answered here. Otherwise the day's
 * plan, for marking a late return. A log from before the rules (no session)
 * has no plan and is never refused.
 */
async function lunchRulesFor(
  res: express.Response,
  logId: string,
  studentId: string
): Promise<{ plan: Awaited<ReturnType<typeof loadDayPlan>> | null } | null> {
  const log = await pool.query<{ session: string | null; date: string }>(
    `SELECT session, TO_CHAR(date, 'YYYY-MM-DD') AS date FROM attendance WHERE id = $1 AND student_id = $2`,
    [logId, studentId]
  );
  const row = log.rows[0];
  if (!row || !row.session) return { plan: null };
  const plan = await loadDayPlan(pool, studentId, row.date);
  const lunch = judgeLunch(row.session, plan);
  if (!lunch.ok) {
    res.status(409).json({ code: lunch.code, message: lunch.message });
    return null;
  }
  return { plan };
}

/**
 * Iteration 22: how a step was confirmed (services/passkeys.ts), written on
 * its log and, for a step sent later, on its ledger row. Never refuses the
 * step and never fails it: a passkey is asked for, not required (D7).
 */
async function confirmStepMade(
  req: express.Request,
  step: PasskeyStep,
  log: { id: number; student_id: string; date: string },
  sent: AttendanceStep
): Promise<void> {
  try {
    const verification = await verifyStep(pool, String(log.student_id), step, String(log.date).slice(0, 10), (req.body ?? {}) as Record<string, unknown>);
    await recordStepVerification(pool, Number(log.id), step, verification);
    if (sent.requestId) {
      await pool.query(`UPDATE offline_action_ledger SET verification = $2::jsonb WHERE client_request_id = $1`, [sent.requestId, JSON.stringify(verification)]);
    }
  } catch (error) {
    console.error("STEP VERIFICATION ERROR:", error);
  }
}

/**
 * Iteration 22: on the strict level, End break also runs the camera check
 * (standard prompts). Recorded beside the step, never refused for: 'passed'
 * with a used ticket, 'missing' online without one, 'offline' for a step
 * sent later (the check is not run with no connection).
 */
async function recordEndBreakCamera(req: express.Request, log: { id: number; student_id: string }, sent: AttendanceStep): Promise<void> {
  try {
    const strict = await pool.query<{ liveness_strict: boolean }>(`SELECT liveness_strict FROM students WHERE student_id = $1`, [log.student_id]);
    if (!strict.rows[0]?.liveness_strict) return;
    let camera = sent.at ? "offline" : "missing";
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.liveness_ticket) {
      const read = readLivenessReport(String(log.student_id), body.liveness_ticket, body.liveness_report, "break-end-check");
      if ("problem" in read) camera = "failed";
      else {
        const spent = await pool.query(`INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`, [read.ticketId]);
        camera = spent.rows.length > 0 ? "passed" : "failed";
      }
    }
    await pool.query(
      `UPDATE attendance SET step_verifications = jsonb_set(COALESCE(step_verifications, '{}'::jsonb), '{break-end,camera}', to_jsonb($2::text), true)
       WHERE id = $1 AND step_verifications ? 'break-end'`,
      [log.id, camera]
    );
  } catch (error) {
    console.error("END BREAK CAMERA ERROR:", error);
  }
}

/** Remembers an offline action by its id, so sending it again changes nothing. */
/** The most tasks one day's log can be linked to. */
const MAX_WORKED_TASKS = 20;

/**
 * Reads the tasks a student says they worked on, or says what is wrong
 * with the list. Every id must be a task assigned to that student; a list
 * naming someone else's task is refused whole, not quietly trimmed.
 */
async function workedTaskIds(
  value: unknown,
  studentId: string
): Promise<{ ids: number[] } | { problem: string }> {
  if (value === undefined || value === null) return { ids: [] };
  if (!Array.isArray(value)) return { problem: "Send the tasks you worked on as a list." };
  if (value.length > MAX_WORKED_TASKS) {
    return { problem: `Choose at most ${MAX_WORKED_TASKS} tasks.` };
  }
  const ids = [...new Set(value.map((item) => Number(item)))];
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    return { problem: "That is not a task." };
  }
  if (ids.length === 0) return { ids: [] };
  const mine = await pool.query<{ id: number }>(
    `SELECT id FROM tasks WHERE id = ANY($1::int[]) AND student_id = $2 AND ${released()}`,
    [ids, studentId]
  );
  if (mine.rows.length !== ids.length) {
    return { problem: "You can only choose tasks that are assigned to you." };
  }
  return { ids };
}

async function rememberOfflineStep(
  step: AttendanceStep,
  action: OfflineAction,
  attendance: { id: number; student_id: string }
): Promise<void> {
  if (!step.at || !step.requestId) return;
  try {
    await pool.query(
      `INSERT INTO offline_action_ledger
         (client_request_id, student_id, attendance_id, action, occurred_at, response, clock_skew_seconds)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (client_request_id) DO NOTHING`,
      [step.requestId, attendance.student_id, attendance.id, action, step.at, JSON.stringify(attendance), step.skewSeconds ?? null]
    );
    // The log keeps the largest gap seen on any of its steps.
    if (step.skewSeconds !== undefined && step.skewSeconds !== null) {
      await pool.query(
        `UPDATE attendance SET clock_skew_seconds = $2
         WHERE id = $1 AND (clock_skew_seconds IS NULL OR ABS($2::int) > ABS(clock_skew_seconds))`,
        [attendance.id, step.skewSeconds]
      );
    }
  } catch (error) {
    // The step itself is saved; only the note for a repeat is missing. A
    // repeat then gets "already recorded", which the app treats as done.
    console.error("OFFLINE LEDGER ERROR:", error);
  }
}

/*
|--------------------------------------------------------------------------
| RECORD BREAK START
|--------------------------------------------------------------------------
*/

// scope: a student's own log only (the UPDATE below binds student_id to the signed-in id)
app.put(
  "/api/attendance/:id/break",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        id,
      } = req.params;
      const step = await attendanceStepFor(req, res, "break");
      if (!step) return;
      if (!(await lunchRulesFor(res, String(id), String(auth?.id)))) return;

      const result =
        await pool.query(
          `
          UPDATE attendance
          SET
            break_time = COALESCE($3::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $3::timestamptz IS NOT NULL
          WHERE id = $1
          AND student_id = $2
          AND break_time IS NULL
          AND time_out IS NULL
          RETURNING
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            recorded_offline,
            ${DAY_RULE_COLUMNS}
          `,
          [id, auth?.id, step.at]
        );

      if (
        result.rows.length === 0
      ) {
        return res.status(404).json({
          message:
            "Attendance record not found, or your lunch break is already recorded.",
        });
      }

      await rememberOfflineStep(step, "break", result.rows[0]);
      await confirmStepMade(req, "break", result.rows[0], step);

      return res.json({
        message:
          "Lunch break recorded.",
        attendance:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "BREAK ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to record your lunch break.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| RECORD BREAK END / RETURN FROM BREAK
|--------------------------------------------------------------------------
*/

// scope: own log only: the UPDATE is WHERE id = $1 AND student_id = $2 (the signed-in student's id); another's is 404 (homes.test.cjs).
app.put(
  "/api/attendance/:id/break-end",
  requireRole("student"),
  async (req, res) => {
    const {
      id,
    } = req.params;

    try {
      const auth = (req as AuthedRequest).auth;
      const step = await attendanceStepFor(req, res, "break-end");
      if (!step) return;
      const rules = await lunchRulesFor(res, String(id), String(auth?.id));
      if (!rules) return;
      // Back after the lunch end is marked, judged at the real time of a step sent later.
      const backAt = step.at ? correctedTime(step.at, step.skewSeconds) : new Date();
      const lunchLate = lunchLateMinutes(rules.plan, backAt, await loadDayRuleSettings(pool));

      const result =
        await pool.query(
          `
          UPDATE attendance
          SET
            break_end_time = COALESCE($3::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $3::timestamptz IS NOT NULL,
            lunch_late_minutes = CASE WHEN session IS NULL THEN lunch_late_minutes ELSE $4::int END
          WHERE id = $1
          AND student_id = $2
          AND break_time IS NOT NULL
          AND break_end_time IS NULL
          AND time_out IS NULL
          RETURNING
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            recorded_offline,
            ${DAY_RULE_COLUMNS}
          `,
          [id, auth?.id, step.at, lunchLate]
        );

      if (
        result.rows.length === 0
      ) {
        return res.status(404).json({
          message:
            "Attendance record not found, or your end of break is already recorded.",
        });
      }

      await rememberOfflineStep(step, "break-end", result.rows[0]);
      await confirmStepMade(req, "break-end", result.rows[0], step);
      await recordEndBreakCamera(req, result.rows[0], step);

      // A rejected photo not yet retaken: the window closes at "Back from
      // lunch" (services/photoRedo.ts); the minute job then closes the day.
      await pool.query(
        `UPDATE attendance SET photo_redo_due_at = break_end_time
         WHERE id = $1 AND photo_redo_status = 'required' AND photo_redo_due_at IS NULL`,
        [result.rows[0].id]
      ).catch((error) => console.error("PHOTO REDO WINDOW ERROR:", error));

      return res.status(200).json({
        message:
          "End break recorded.",
        attendance:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "BREAK-END ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to record the end of your break.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| RECORD TIME OUT
|--------------------------------------------------------------------------
*/

app.put(
  "/api/attendance/:id/time-out",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        id,
      } = req.params;

      /*
      |--------------------------------------------------------------------------
      | TIME OUT
      |--------------------------------------------------------------------------
      |
      | NOW() = Philippine Time because the database
      | connection is opened with PH_PG_OPTIONS.
      |
      | $4 is the time the button was pressed, for a time-out recorded while
      | the phone was offline; it is NULL for a live request.
      |
      */
      const step = await attendanceStepFor(req, res, "time-out");
      if (!step) return;

      // What the student did today. Optional here, so an older copy of the
      // app that does not send it still works; when it is sent it has to say
      // something. The app itself asks for it at every time-out.
      let accomplishments: string | null = null;
      if (req.body?.accomplishments !== undefined && req.body.accomplishments !== null) {
        const written =
          typeof req.body.accomplishments === "string" ? req.body.accomplishments.trim() : "";
        if (written.length < ACCOMPLISHMENT_MIN || written.length > ACCOMPLISHMENT_MAX) {
          return res.status(400).json({
            message: `Say what you accomplished today in ${ACCOMPLISHMENT_MIN} to ${ACCOMPLISHMENT_MAX} characters.`,
          });
        }
        accomplishments = written;
      }

      // Which of their tasks they worked on today. Optional: a time-out
      // that names none, or an older copy of the app, links nothing.
      const worked = await workedTaskIds(req.body?.task_ids, String(auth?.id));
      if ("problem" in worked) {
        return res.status(400).json({ message: worked.problem });
      }

      const result =
        await pool.query(
          `
          UPDATE attendance
          SET
            time_out = COALESCE($4::timestamptz, NOW()),
            recorded_offline = recorded_offline OR $4::timestamptz IS NOT NULL,
            accomplishments = COALESCE($5::text, accomplishments),

            -- A break still open at time-out ends now.
            break_end_time = CASE
              WHEN break_time IS NOT NULL
              THEN COALESCE(break_end_time, COALESCE($4::timestamptz, NOW()))
              ELSE break_end_time
            END,

            -- Rendered hours exclude the recorded break, and stop at the
            -- scheduled end unless overtime was approved (services/creditedHours.ts).
            hours = ${hoursSql({
              alias: "attendance",
              start: "COALESCE(attendance.credited_from, attendance.time_in)",
              end: "COALESCE($4::timestamptz, NOW())",
              breakStart: "attendance.break_time",
              breakEnd: "CASE WHEN attendance.break_time IS NOT NULL THEN COALESCE(attendance.break_end_time, COALESCE($4::timestamptz, NOW())) END",
            })},

            -- A time-in the supervisor recorded in person was approved by them
            -- on the spot, so the finished day needs no second review.
            status = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN 'Verified' ELSE status
            END,
            verified_by = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN recorded_by ELSE verified_by
            END,
            verifier_role = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN 'supervisor' ELSE verifier_role
            END,
            verified_at = CASE
              WHEN capture_method = 'supervisor' AND status = 'Pending'
              THEN NOW() ELSE verified_at
            END

          WHERE id = $1
          AND student_id = $2
          AND time_out IS NULL
          AND time_in IS NOT NULL
          -- A log left open from an earlier day is closed through the
          -- missed time-out route, which asks for the real time and a reason.
          AND time_in > COALESCE($4::timestamptz, NOW()) - make_interval(hours => $3)

          RETURNING
            id,
            student_id,
            TO_CHAR(
              date,
              'YYYY-MM-DD'
            ) AS date,
            time_in,
            break_time,
            break_end_time,
            time_out,
            hours,
            note,
            status,
            image_url,
            capture_method,
            recorded_offline,
            accomplishments
          `,
          [id, auth?.id, MAX_SHIFT_HOURS, step.at, accomplishments]
        );

      if (
        result.rows.length === 0
      ) {
        const stale = await pool.query(
          `SELECT 1 FROM attendance
           WHERE id = $1 AND student_id = $2 AND time_out IS NULL`,
          [id, auth?.id]
        );
        if (stale.rows.length > 0) {
          return res.status(409).json({
            message: `This log was left open for more than ${MAX_SHIFT_HOURS} hours. Enter the time you actually left as a missed time-out instead.`,
          });
        }
        return res.status(404).json({
          message:
            "Attendance record not found or time-out was already recorded.",
        });
      }

      // A time-in the supervisor recorded in person is verified here, which
      // ends a strict camera check (services/liveness.ts).
      if (result.rows[0].status === "Verified") {
        await syncLivenessStrict(pool, String(result.rows[0].student_id)).catch((error) =>
          console.error("LIVENESS LEVEL ERROR:", error)
        );
      }

      // The links are extra to the time-out: if they cannot be saved the
      // time-out still stands, with its note.
      result.rows[0].tasks = [];
      if (worked.ids.length > 0) {
        try {
          const linked = await pool.query(
            `WITH added AS (
               INSERT INTO attendance_tasks (attendance_id, task_id)
               SELECT $1, UNNEST($2::int[])
               ON CONFLICT DO NOTHING
               RETURNING task_id
             )
             SELECT t.id, t.title FROM tasks t WHERE t.id IN (SELECT task_id FROM added) ORDER BY t.id`,
            [result.rows[0].id, worked.ids]
          );
          result.rows[0].tasks = linked.rows;
        } catch (linkError) {
          console.error("TIME-OUT TASK LINK ERROR:", linkError);
        }
      }

      await rememberOfflineStep(step, "time-out", result.rows[0]);
      await confirmStepMade(req, "time-out", result.rows[0], step);
      await markActed(pool, String(result.rows[0].student_id), { titles: ["Did you forget to time out?"] });

      // A day the supervisor recorded in person is already verified: count its
      // hours and tell the student, instead of asking the supervisor again.
      if (
        result.rows[0].capture_method === "supervisor" &&
        result.rows[0].status === "Verified"
      ) {
        try {
          await syncCompletion(String(result.rows[0].student_id));
          await createNotification({
            studentId: result.rows[0].student_id,
            title: "Attendance verified",
            message: `Your attendance for ${result.rows[0].date} was verified. Your supervisor recorded your time-in in person.`,
            type: "attendance",
            entity: { type: "attendance", id: result.rows[0].id },
          });
        } catch (notifyError) {
          console.error("TIME-OUT AUTO-VERIFY FOLLOW-UP ERROR:", notifyError);
        }
        return res.json({
          message: "Time-out recorded successfully.",
          attendance: result.rows[0],
        });
      }

      // The supervisor was told at time-in; the log only becomes verifiable
      // now, so tell them again. A failure here must not undo the time-out.
      try {
        const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
          `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
          [result.rows[0].student_id]
        );
        if (owner.rows[0]?.supervisor_id) {
          await createNotification({
            supervisorId: owner.rows[0].supervisor_id,
            entity: { type: "attendance", id: result.rows[0]?.id },
            title: "Attendance log ready to verify",
            message: `${owner.rows[0].name} timed out on ${result.rows[0].date} with ${result.rows[0].hours} hours.`,
            type: "attendance",
          });
        }
      } catch (notifyError) {
        console.error("TIME-OUT SUPERVISOR NOTIFICATION ERROR:", notifyError);
      }

      return res.json({
        message:
          "Time-out recorded successfully.",
        attendance:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "TIME-OUT ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to record time-out.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| ATTENDANCE CORRECTIONS (student)
|--------------------------------------------------------------------------
|
| Two situations used to be dead ends for a student:
|
|  - They forgot to time out. The log stays open, can never be verified,
|    and the ordinary time-out would record "now", days later.
|  - Their log was rejected. One log is allowed per day, so they could not
|    submit it again.
|
| Both routes put the log back in front of the supervisor as Pending, with
| the student's explanation attached. The supervisor still decides.
|
*/

async function notifyLogOwnerSupervisor(
  studentId: string,
  title: string,
  buildMessage: (studentName: string) => string
): Promise<void> {
  try {
    const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
      `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
      [studentId]
    );
    if (owner.rows[0]?.supervisor_id) {
      await createNotification({
        supervisorId: owner.rows[0].supervisor_id,
        title,
        message: buildMessage(owner.rows[0].name),
        type: "attendance",
      });
    }
  } catch (error) {
    console.error("ATTENDANCE CORRECTION NOTIFICATION ERROR:", error);
  }
}

const ATTENDANCE_COLUMNS = `
  id,
  student_id,
  TO_CHAR(date, 'YYYY-MM-DD') AS date,
  time_in,
  break_time,
  break_end_time,
  time_out,
  hours,
  note,
  status,
  image_url,
  review_notes,
  correction_note,
  corrected_at,
  capture_method
`;

// A shift is never longer than this, so a typo cannot record a multi-day log.
const MAX_SHIFT_HOURS = 16;

// The note a student writes at time-out about what they did that day.
const ACCOMPLISHMENT_MIN = 15;
const ACCOMPLISHMENT_MAX = 1000;

app.put(
  "/api/attendance/:id/late-time-out",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      const timeOut = new Date(String(req.body?.time_out || ""));

      if (Number.isNaN(timeOut.getTime())) {
        return res.status(400).json({
          message: "Enter the time you actually left.",
        });
      }
      if (reason.length < 5) {
        return res.status(400).json({
          message: "Explain briefly why the time-out was not recorded on the day.",
        });
      }

      const current = await pool.query<{
        time_in: Date;
        break_time: Date | null;
        break_end_time: Date | null;
        time_out: Date | null;
        is_past: boolean;
      }>(
        `SELECT time_in, break_time, break_end_time, time_out,
                (date < CURRENT_DATE) AS is_past
         FROM attendance WHERE id = $1 AND student_id = $2`,
        [req.params.id, auth?.id]
      );
      const log = current.rows[0];
      if (!log) {
        return res.status(404).json({ message: "Attendance record not found." });
      }
      if (log.time_out) {
        return res.status(409).json({
          message: "This log already has a time-out.",
        });
      }
      if (!log.is_past) {
        return res.status(409).json({
          message: "Today's log is still open. Use Time out instead.",
        });
      }

      const lastRecorded = log.break_end_time || log.break_time || log.time_in;
      if (timeOut.getTime() <= new Date(lastRecorded).getTime()) {
        return res.status(400).json({
          message: log.break_time
            ? "The time-out must be after your lunch."
            : "The time-out must be after your time-in.",
        });
      }
      if (timeOut.getTime() > Date.now()) {
        return res.status(400).json({
          message: "The time-out cannot be in the future.",
        });
      }
      if (
        timeOut.getTime() - new Date(log.time_in).getTime() >
        MAX_SHIFT_HOURS * 3_600_000
      ) {
        return res.status(400).json({
          message: `The time-out must be within ${MAX_SHIFT_HOURS} hours of your time-in.`,
        });
      }

      const result = await pool.query(
        `
        UPDATE attendance
        SET
          time_out = $3::timestamp,
          -- A break still open at time-out ends then.
          break_end_time = CASE
            WHEN break_time IS NOT NULL THEN COALESCE(break_end_time, $3::timestamp)
            ELSE break_end_time
          END,
          -- Rendered hours exclude the recorded break, and stop at the
          -- scheduled end unless overtime was approved (services/creditedHours.ts).
          hours = ${hoursSql({
            alias: "attendance",
            start: "COALESCE(attendance.credited_from, attendance.time_in)",
            end: "$3::timestamp",
            breakStart: "attendance.break_time",
            breakEnd: "CASE WHEN attendance.break_time IS NOT NULL THEN COALESCE(attendance.break_end_time, $3::timestamp) END",
          })},
          status = 'Pending',
          correction_note = $4,
          corrected_at = NOW()
        WHERE id = $1
        AND student_id = $2
        AND time_out IS NULL
        RETURNING ${ATTENDANCE_COLUMNS}
        `,
        [req.params.id, auth?.id, timeOut, `Time-out entered late. ${reason}`]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({
          message: "This log already has a time-out.",
        });
      }

      await markActed(pool, String(auth?.id), { titles: ["Did you forget to time out?"] });
      await notifyLogOwnerSupervisor(
        String(auth?.id),
        "Late time-out to review",
        (name) =>
          `${name} entered a missed time-out for ${result.rows[0].date}. Check the time and their reason before verifying.`
      );

      return res.json({
        message: "Time-out saved. Your supervisor will review it.",
        attendance: result.rows[0],
      });
    } catch (error) {
      console.error("LATE TIME-OUT ERROR:", error);
      return res.status(500).json({
        message: "Failed to save the time-out.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.post(
  "/api/attendance/:id/resubmit",
  requireRole("student"),
  upload.single("image"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    let saved = false;
    try {
      const auth = (req as AuthedRequest).auth;
      const explanation =
        typeof req.body?.explanation === "string"
          ? req.body.explanation.trim()
          : "";
      if (explanation.length < 5) {
        return res.status(400).json({
          message: "Explain what you corrected or why the log is accurate.",
        });
      }
      if (
        req.file &&
        !["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)
      ) {
        return res.status(400).json({
          message: "The replacement photo must be a JPG or PNG image.",
        });
      }

      const current = await pool.query<{ status: string; image_url: string | null }>(
        `SELECT status, image_url FROM attendance WHERE id = $1 AND student_id = $2`,
        [req.params.id, auth?.id]
      );
      if (current.rows.length === 0) {
        return res.status(404).json({ message: "Attendance record not found." });
      }
      if (current.rows[0].status !== "Rejected") {
        return res.status(409).json({
          message: "Only a rejected log can be sent for another review.",
        });
      }

      let newImageUrl: string | null = null;
      if (req.file) {
        uploadedFileName = await savePrivateFile(req.file);
        newImageUrl = `/uploads/${uploadedFileName}`;
      }

      const result = await pool.query(
        `
        UPDATE attendance
        SET
          status = 'Pending',
          correction_note = $3,
          corrected_at = NOW(),
          image_url = COALESCE($4, image_url),
          -- A replacement photo is one the student chose, so the log no longer
          -- counts as camera-checked and the reviewer is told so.
          capture_method = CASE WHEN $4::text IS NULL THEN capture_method ELSE NULL END,
          liveness_checks = CASE WHEN $4::text IS NULL THEN liveness_checks ELSE NULL END
        WHERE id = $1
        AND student_id = $2
        AND status = 'Rejected'
        RETURNING ${ATTENDANCE_COLUMNS}
        `,
        [req.params.id, auth?.id, explanation, newImageUrl]
      );
      if (result.rows.length === 0) {
        throw new Error("The log changed while it was being resubmitted.");
      }
      saved = true;

      // The replaced photo is no longer referenced by anything.
      const oldFile = current.rows[0].image_url?.split("/").pop();
      if (newImageUrl && oldFile) {
        await deletePrivateFile(oldFile).catch((cleanupError) => {
          console.error("FAILED TO REMOVE REPLACED ATTENDANCE PHOTO:", cleanupError);
        });
      }

      await notifyLogOwnerSupervisor(
        String(auth?.id),
        "Attendance log awaiting verification",
        (name) =>
          `${name} asked for another review of their rejected log for ${result.rows[0].date}.`
      );

      return res.json({
        message: "Sent back to your supervisor for another review.",
        attendance: result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName && !saved) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNUSED ATTENDANCE PHOTO:", cleanupError);
        });
      }
      console.error("RESUBMIT ATTENDANCE ERROR:", error);
      return res.status(500).json({
        message: "Failed to resubmit the log.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| REJECT THE TIME-IN PHOTO, AND RETAKE IT
|--------------------------------------------------------------------------
|
| "Reject time-in" is for a photo that is unusable while the student is
| plausibly at work: only today's open log, with a reason. The log stays
| open and Pending, its hours keep counting, the student's time-ins move to
| the strict camera check, and a window opens to take a new photo
| (services/photoRedo.ts). The whole day is rejected through the decision
| route instead ("Reject attendance").
|
*/

app.post(
  "/api/attendance/:id/reject-time-in",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const id = String(req.params.id);
      if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
      // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
      const stale = await staleDecision(pool, "attendance", id, req.body, auth);
      if (stale) return res.status(409).json(stale);
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      if (reason.length < 5) {
        return res.status(400).json({ message: "Say what is wrong with the photo. The intern will see it." });
      }
      const current = await pool.query<{
        student_id: string;
        name: string;
        date: string;
        is_today: boolean;
        status: string;
        time_out: Date | null;
        image_url: string | null;
        photo_redo_status: string | null;
        break_time: Date | null;
        break_end_time: Date | null;
      }>(
        `SELECT a.student_id, s.name, TO_CHAR(a.date, 'YYYY-MM-DD') AS date, (a.date = CURRENT_DATE) AS is_today,
                a.status, a.time_out, a.image_url, a.photo_redo_status, a.break_time, a.break_end_time
         FROM attendance a JOIN students s ON s.student_id = a.student_id
         WHERE a.id = $1 AND s.supervisor_id = $2`,
        [id, auth.id]
      );
      const log = current.rows[0];
      if (!log) return res.status(404).json({ message: "Attendance record not found." });
      if (!log.is_today || log.time_out || log.status !== "Pending") {
        return res.status(409).json({
          code: "NOT_OPEN_TODAY",
          message: "Only the photo of today's open log can be rejected. Reject the attendance instead.",
        });
      }
      if (!log.image_url) {
        return res.status(409).json({ code: "NO_PHOTO", message: "This log has no photo to reject. Reject the attendance instead." });
      }
      if (log.photo_redo_status === "required") {
        return res.status(409).json({ code: "REDO_ALREADY_REQUIRED", message: "A new photo is already being waited for on this log." });
      }

      const window = redoWindow(log);
      const updated = await pool.query<{ photo_redo_due_at: string | null; due_clock: string | null }>(
        `UPDATE attendance
         SET rejection_scope = 'time_in',
             photo_rejection_reason = $2,
             photo_rejected_at = NOW(),
             photo_rejected_by = $3,
             photo_redo_status = 'required',
             photo_redo_due_at = CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() + make_interval(mins => $4::int) END
         WHERE id = $1 AND time_out IS NULL AND status = 'Pending'
         RETURNING photo_redo_due_at, TO_CHAR(photo_redo_due_at, 'FMHH12:MI AM') AS due_clock`,
        [id, reason, auth.id, window.closes === "minutes" ? window.minutes : null]
      );
      if (updated.rows.length === 0) {
        return res.status(409).json({ code: "NOT_OPEN_TODAY", message: "This log changed while you had it open. Check it again." });
      }
      await syncLivenessStrict(pool, log.student_id).catch((error) => console.error("LIVENESS LEVEL ERROR:", error));

      const deadline =
        window.closes === "minutes"
          ? `by ${updated.rows[0].due_clock}`
          : "before you tap End break (or before you time out, if you take no lunch)";
      await createNotification({
        studentId: log.student_id,
        entity: { type: "attendance", id: Number(id) },
        title: "Time-in photo rejected",
        message: `Your time-in photo for today was rejected. Reason: ${reason} Keep working: your hours still count. Retake your photo ${deadline} from the Today page, or the day is marked absent. You can also appeal to the OJT coordinator within 7 days.`,
        type: "attendance",
      });
      return res.json({
        message: "Time-in photo rejected. The intern has been asked to retake it.",
        attendance: { id: Number(id), photo_redo_status: "required", photo_redo_due_at: updated.rows[0].photo_redo_due_at },
        closes: window.closes,
      });
    } catch (error) {
      console.error("REJECT TIME-IN ERROR:", error);
      return res.status(500).json({ message: "Failed to reject the time-in photo." });
    }
  }
);

/*
| A photo rejection made by mistake can be taken back by the supervisor who
| made it, for REDO_UNDO_MINUTES, while no new photo has been taken: the
| log is as it was, and the student is told. After that, an appeal remains.
*/
app.post(
  "/api/attendance/:id/reject-time-in/undo",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth!;
      const id = String(req.params.id);
      if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
      const result = await pool.query<{ student_id: string; date: string }>(
        `UPDATE attendance a
         SET rejection_scope = NULL,
             photo_rejection_reason = NULL,
             photo_rejected_at = NULL,
             photo_rejected_by = NULL,
             photo_redo_status = NULL,
             photo_redo_due_at = NULL,
             photo_redo_reminded_at = NULL
         FROM students s
         WHERE a.id = $1 AND s.student_id = a.student_id AND s.supervisor_id = $2
           AND a.photo_redo_status = 'required'
           AND a.photo_rejected_by = $2
           AND a.photo_rejected_at > NOW() - make_interval(mins => $3)
         RETURNING a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date`,
        [id, auth.id, REDO_UNDO_MINUTES]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({ message: "This rejection can no longer be taken back. The intern can appeal it." });
      }
      const log = result.rows[0];
      await syncLivenessStrict(pool, log.student_id).catch((error) => console.error("LIVENESS LEVEL ERROR:", error));
      await createNotification({
        studentId: log.student_id,
        entity: { type: "attendance", id: Number(id) },
        title: "Time-in photo accepted after all",
        message: `Your supervisor took back the rejection of your time-in photo for ${log.date}. No new photo is needed.`,
        type: "attendance",
      }).catch((error) => console.error("UNDO PHOTO REJECTION NOTIFICATION ERROR:", error));
      return res.json({ message: "Rejection taken back. The intern has been told." });
    } catch (error) {
      console.error("UNDO PHOTO REJECTION ERROR:", error);
      return res.status(500).json({ message: "Failed to take the rejection back." });
    }
  }
);

app.post(
  "/api/attendance/:id/photo-redo",
  requireRole("student"),
  upload.single("image"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    try {
      const auth = (req as AuthedRequest).auth!;
      const id = String(req.params.id);
      if (!/^\d{1,15}$/.test(id)) return res.status(404).json({ message: "Attendance record not found." });
      const current = await pool.query<{ photo_redo_status: string | null; open: boolean; window_open: boolean }>(
        `SELECT photo_redo_status, (time_out IS NULL) AS open,
                (photo_redo_due_at IS NULL OR photo_redo_due_at > NOW()) AS window_open
         FROM attendance WHERE id = $1 AND student_id = $2`,
        [id, auth.id]
      );
      const log = current.rows[0];
      if (!log) return res.status(404).json({ message: "Attendance record not found." });
      if (log.photo_redo_status !== "required") {
        return res.status(409).json({ code: "REDO_NOT_REQUIRED", message: "A new photo is not needed for this log." });
      }
      if (!log.open || !log.window_open) {
        return res.status(409).json({ code: "REDO_CLOSED", message: "The time to retake the photo has passed. Talk to your supervisor, or appeal." });
      }
      if (!req.file || !["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
        return res.status(400).json({ message: "Take the new photo with the camera check." });
      }
      // The stricter check, with a ticket of its own, spent once.
      const liveness = readLivenessReport(auth.id, req.body?.liveness_ticket, req.body?.liveness_report);
      if ("problem" in liveness) return res.status(400).json({ message: liveness.problem });
      if (liveness.report.level !== "strict") {
        return res.status(400).json({ code: "STRICT_CHECK_REQUIRED", message: "A retaken photo needs the stricter camera check. Start it again." });
      }
      const spent = await pool.query(
        `INSERT INTO liveness_ticket_uses (jti) VALUES ($1) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
        [liveness.ticketId]
      );
      if (spent.rows.length === 0) {
        return res.status(409).json({ code: "LIVENESS_TICKET_USED", message: "This camera check was already used. Run it again." });
      }

      uploadedFileName = await savePrivateFile(req.file);
      const saved = await pool.query<{ student_name: string; supervisor_id: string | null; date: string }>(
        `UPDATE attendance a
         SET rejected_photo_path = COALESCE(a.rejected_photo_path, a.image_url),
             image_url = $3,
             capture_method = 'liveness',
             liveness_checks = $4::jsonb,
             photo_redo_status = 'submitted'
         FROM students s
         WHERE a.id = $1 AND a.student_id = $2 AND s.student_id = a.student_id
           AND a.photo_redo_status = 'required' AND a.time_out IS NULL
         RETURNING s.name AS student_name, s.supervisor_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date`,
        [id, auth.id, `/uploads/${uploadedFileName}`, JSON.stringify(liveness.report)]
      );
      if (saved.rows.length === 0) {
        await deletePrivateFile(uploadedFileName).catch(() => undefined);
        uploadedFileName = undefined;
        return res.status(409).json({ code: "REDO_CLOSED", message: "The time to retake the photo has passed. Talk to your supervisor, or appeal." });
      }
      uploadedFileName = undefined;
      if (saved.rows[0].supervisor_id) {
        await createNotification({
          supervisorId: saved.rows[0].supervisor_id,
          entity: { type: "attendance", id: Number(id) },
          title: "Time-in photo retaken",
          message: `${saved.rows[0].student_name} took a new time-in photo for ${saved.rows[0].date} with the stricter camera check. The log is back in your queue.`,
          type: "attendance",
        }).catch((error) => console.error("PHOTO REDO NOTIFICATION ERROR:", error));
      }
      // The act the notification asked for is done (Iteration 21).
      await markActed(pool, String(auth?.id), { entity: { type: "attendance", id: Number(id) }, titles: ["Retake your time-in photo soon"] });
      return res.json({ message: "New photo saved. Your supervisor will review it.", attendance: { id: Number(id), photo_redo_status: "submitted" } });
    } catch (error) {
      if (uploadedFileName) await deletePrivateFile(uploadedFileName).catch(() => undefined);
      console.error("PHOTO REDO ERROR:", error);
      return res.status(500).json({ message: "Failed to save the new photo." });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET SUPERVISOR'S INTERNS' ATTENDANCE
|--------------------------------------------------------------------------
*/

app.get(
  "/api/supervisor/attendance/:supervisorId",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        supervisorId,
      } = req.params;

      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({
          message: "You can only view attendance for your own interns.",
        });
      }

      if (!supervisorId) {
        return res.status(400).json({
          message:
            "Supervisor ID is required.",
        });
      }

      /*
      |--------------------------------------------------------------------------
      | GET SUPERVISOR
      |--------------------------------------------------------------------------
      */

      const supervisorResult =
        await pool.query(
          `
          SELECT
            supervisor_id,
            name,
            company,
            supervisor_department_name(supervisors) AS department
          FROM supervisors
          WHERE supervisor_id = $1
          LIMIT 1
          `,
          [supervisorId]
        );

      if (
        supervisorResult.rows.length === 0
      ) {
        return res.status(404).json({
          message:
            "Supervisor not found.",
        });
      }

      const supervisor =
        supervisorResult.rows[0];

      /*
      |--------------------------------------------------------------------------
      | GET ATTENDANCE
      |--------------------------------------------------------------------------
      */

      const result =
        await listQuery(req, { order: "date DESC, id DESC", search: ["student_name", "student_id"], status: "status", date: "date" },
          `
          SELECT
            a.id,
            a.student_id,

            s.name AS student_name,
            s.email AS student_email,
            s.program,
            s.company,

            TO_CHAR(
              a.date,
              'YYYY-MM-DD'
            ) AS date,

            a.time_in,
            a.break_time,
            a.break_end_time,
            a.time_out,
            a.hours,
            a.note,
            a.status,
            a.image_url,
            a.review_notes,
            a.verified_by,
            a.verified_at,
            a.correction_note,
            a.corrected_at,
            a.capture_method,
            a.recorded_offline,
            -- PSU redesign: "12 min late" on the Review cards (Iteration 18's day rules).
            a.late_minutes,
            a.geo_status,
            a.geo_distance_m,
            a.geo_source,
            a.geo_needs_review,
            -- Phase 2.7: why a time-in came without a photo.
            a.no_photo_reason,
            -- Iteration 22: how each later step was made (passkey, not confirmed).
            a.step_verifications,
            (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
            a.clock_skew_seconds,
            a.offline_attestation,
            a.rejection_scope,
            a.photo_rejection_reason,
            a.version,
            a.photo_redo_status,
            a.photo_redo_due_at,
            a.rejected_photo_path,
            (SELECT COUNT(*)::int FROM attachments px WHERE px.owner_type = 'attendance' AND px.owner_id = a.id AND px.removed_at IS NULL) AS pictures,
            a.accomplishments,
            a.time_corrected_at,
            a.time_correction_reason,
            a.liveness_checks,
            a.capture_reason,
            -- 2026-10-27: a clean pending day counts on its own after this day; one counted so is marked.
            ${autoCountOnSql("a", "s.liveness_strict", MAX_SHIFT_HOURS)} AS auto_count_on,
            a.auto_counted,
            a.verifier_role,
            (SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('id', wt.id, 'title', wt.title) ORDER BY wt.id), '[]'::json)
               FROM attendance_tasks wx JOIN tasks wt ON wt.id = wx.task_id
              WHERE wx.attendance_id = a.id) AS tasks

          FROM attendance a

          INNER JOIN students s
            ON TRIM(
              s.student_id::text
            ) =
            TRIM(
              a.student_id::text
            )

          WHERE
            TRIM(
              s.supervisor_id::text
            ) =
            TRIM(
              $1::text
            )
            AND s.is_active = TRUE

          ORDER BY
            a.date DESC,
            a.id DESC
          `,
          [supervisor.supervisor_id]
        );

      return res.json({
        attendance:
          result.rows,
        ...result.page,
      });
    } catch (error) {
      console.error(
        "GET SUPERVISOR ATTENDANCE ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get intern attendance.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| SUPERVISOR RECORDS A TIME-IN IN PERSON
|--------------------------------------------------------------------------
|
| The way through when the camera check cannot run on an intern's device
| (no camera, a fault, a check that keeps failing). The supervisor takes
| the photo themselves, so no camera check is asked of them, and the log
| is theirs to vouch for: it is verified automatically once the intern
| times out.
|
*/

app.post(
  "/api/supervisor/attendance/record",
  requireRole("supervisor"),
  upload.single("image"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    try {
      const auth = (req as AuthedRequest).auth;
      const studentId =
        typeof req.body?.student_id === "string" ? req.body.student_id.trim() : "";
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) : "";
      const note =
        typeof req.body?.note === "string" && req.body.note.trim() !== ""
          ? req.body.note.trim().slice(0, 500)
          : null;

      if (!studentId) {
        return res.status(400).json({ message: "Choose the intern to record." });
      }
      if (reason.length < 3) {
        return res.status(400).json({
          message: "Say why the intern could not use the camera check.",
        });
      }
      if (!req.file) {
        return res.status(400).json({
          message: "A photo of the intern is required to record their time-in.",
        });
      }
      if (!["image/jpeg", "image/jpg", "image/png"].includes(req.file.mimetype)) {
        return res.status(400).json({
          message: "The photo must be a JPG or PNG image.",
        });
      }

      const intern = await pool.query<{ name: string }>(
        `
        SELECT name FROM students
        WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE
        `,
        [studentId, auth?.id]
      );
      if (intern.rows.length === 0) {
        return res.status(403).json({
          message: "You can only record attendance for interns assigned to you.",
        });
      }
      // Phase 1.2: an intern not cleared for deployment is not recorded either.
      // The supervisor is not told what is missing: most of it is restricted
      // health and clearance items (migration 078), which they never see.
      if (await deploymentBlock(pool, studentId)) {
        return res.status(403).json({
          code: "NOT_CLEARED",
          message: `${intern.rows[0].name} is not cleared for deployment yet. The OJT coordinator clears them.`,
        });
      }

      const existing = await pool.query(
        `SELECT 1 FROM attendance WHERE student_id = $1 AND date = CURRENT_DATE`,
        [studentId]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({
          message: `${intern.rows[0].name} already has an attendance log for today.`,
        });
      }

      // The day's rules apply (services/dayRules.ts): hours count from the
      // start, and late is marked. The supervisor is there in person, so a
      // time-in before the window opens is not refused; it counts from the start.
      const recordedAt = new Date();
      const recordRules = await loadDayRuleSettings(pool);
      const recordPlan = await loadDayPlan(pool, studentId, phToday(recordedAt), recordRules);
      const recordVerdict = judgeTimeIn(recordPlan, recordedAt, recordRules);
      const credited = recordVerdict.ok
        ? recordVerdict
        : judgeTimeIn(recordPlan, new Date(Date.parse(recordVerdict.opensAt)), recordRules, recordedAt);
      if (!credited.ok) throw new Error("The day's rules refused the window's own opening.");

      uploadedFileName = await savePrivateFile(req.file);

      const result = await pool.query(
        `
        INSERT INTO attendance
          (student_id, date, time_in, note, status, image_url,
           capture_method, recorded_by, capture_reason,
           session, credited_from, late_minutes, scheduled_start, credited_until)
        VALUES
          ($1, $6::date, $7::timestamptz, $2, 'Pending', $3, 'supervisor', $4, $5,
           $8, $9::timestamptz, $10, $11::time, $12::timestamptz)
        RETURNING ${ATTENDANCE_COLUMNS}, ${DAY_RULE_COLUMNS}
        `,
        [
          studentId, note, `/uploads/${uploadedFileName}`, auth?.id, reason,
          recordPlan.date, recordedAt, credited.session, credited.creditedFrom, credited.lateMinutes, credited.scheduledStart,
          credited.creditedUntil,
        ]
      );

      try {
        await createNotification({
          studentId,
          entity: { type: "attendance", id: result.rows[0]?.id },
          title: "Time-in recorded by your supervisor",
          message: `Your supervisor recorded your time-in for ${result.rows[0].date}. Remember to time out when you finish; the day is verified automatically.`,
          type: "attendance",
        });
      } catch (notifyError) {
        console.error("SUPERVISOR TIME-IN NOTIFICATION ERROR:", notifyError);
      }

      return res.status(201).json({
        message: `Time-in recorded for ${intern.rows[0].name}.`,
        attendance: result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNRECORDED ATTENDANCE PHOTO:", cleanupError);
        });
      }
      if ((error as { code?: string })?.code === "23505") {
        return res.status(409).json({
          message: "This intern already has an attendance log for today.",
        });
      }
      console.error("SUPERVISOR RECORD TIME-IN ERROR:", error);
      return res.status(500).json({
        message: "Failed to record the time-in.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| HOW MUCH IS WAITING ON A SUPERVISOR
|--------------------------------------------------------------------------
|
| One number for the badge beside "Review", counted the same way the queue
| is built, so every page does not have to download five lists to show it.
|
*/

// scope: own interns only: the mine CTE is sqlSameId(supervisor_id, $1), bound to the signed-in supervisor's id (homes.test.cjs).
app.get(
  "/api/supervisor/review-count",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      // Each kind separately too, for the side menu's Review entries.
      const result = await pool.query<{ time_ins: string; counting: string; tasks: string; documents: string; absences: string; reports: string }>(
        `
        WITH mine AS (
          SELECT TRIM(student_id::text) AS student_id FROM students
          WHERE ${sqlSameId("supervisor_id", "$1")} AND is_active = TRUE
        )
        SELECT
          (SELECT COUNT(*) FROM attendance a
            WHERE TRIM(a.student_id::text) IN (SELECT student_id FROM mine)
              AND a.status = 'Pending'
              -- A time-in the supervisor recorded in person needs no review.
              AND NOT (a.capture_method IS NOT DISTINCT FROM 'supervisor' AND a.time_out IS NULL)
              -- Nor a clean day, which counts on its own (services/autoCount.ts).
              AND NOT ${cleanLogSql("a", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = a.student_id)", MAX_SHIFT_HOURS)}) AS time_ins,
          (SELECT COUNT(*) FROM attendance a
            WHERE TRIM(a.student_id::text) IN (SELECT student_id FROM mine)
              AND ${cleanLogSql("a", "(SELECT st.liveness_strict FROM students st WHERE st.student_id = a.student_id)", MAX_SHIFT_HOURS)}) AS counting,
          (SELECT COUNT(*) FROM tasks t
              WHERE TRIM(t.student_id::text) IN (SELECT student_id FROM mine) AND t.status = 'Submitted') AS tasks,
          (SELECT COUNT(*) FROM documents d
              WHERE TRIM(d.student_id::text) IN (SELECT student_id FROM mine) AND d.status = 'Pending'
                -- Only what the supervisor can review: not the coordinator's, never a restricted one.
                AND NOT ${coordinatorReviews("d")}) AS documents,
          (SELECT COUNT(*) FROM absences b
              WHERE TRIM(b.student_id::text) IN (SELECT student_id FROM mine) AND b.status = 'Pending') AS absences,
          (SELECT COUNT(*) FROM journals j
              WHERE TRIM(j.student_id::text) IN (SELECT student_id FROM mine) AND j.status = 'Submitted') AS reports
        `,
        [auth?.id]
      );
      const row = result.rows[0];
      const byKind = {
        time_ins: Number(row?.time_ins) || 0,
        tasks: Number(row?.tasks) || 0,
        documents: Number(row?.documents) || 0,
        absences: Number(row?.absences) || 0,
        reports: Number(row?.reports) || 0,
      };
      const waiting = Object.values(byKind).reduce((sum, count) => sum + count, 0);
      // Clean days that will count on their own: not waiting, said for information.
      return res.json({ waiting, by_kind: byKind, counting_on_their_own: Number(row?.counting) || 0 });
    } catch (error) {
      console.error("SUPERVISOR REVIEW COUNT ERROR:", error);
      return res.status(500).json({ message: "Failed to count what is waiting." });
    }
  }
);

app.get(
  "/api/supervisor/dashboard/:supervisorId",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({
          message: "You can only view your own dashboard.",
        });
      }
      const supervisorResult = await pool.query(
        `SELECT supervisor_id FROM supervisors WHERE supervisor_id = $1`,
        [supervisorId]
      );

      if (supervisorResult.rows.length === 0) {
        return res.status(404).json({ message: "Supervisor not found." });
      }

      const [
        internsResult,
        pendingAttendanceCountResult,
        pendingLogsResult,
        activeTasksResult,
        deadlinesResult,
        evaluationsResult,
      ] =
        await Promise.all([
          pool.query(
            `
            SELECT
              s.student_id,
              s.name,
              s.program,
              s.required_hours AS "hoursRequired",
              COALESCE((
                SELECT SUM(a.hours)
                FROM attendance a
                WHERE a.student_id::text = s.student_id::text
                  AND a.status = 'Verified'
              ), 0) AS "hoursLogged",
              (
                SELECT COUNT(*)
                FROM tasks t
                WHERE t.student_id::text = s.student_id::text
                  AND t.status IN ('Pending', 'In Progress', 'Submitted')
                  AND ${released("t.")}
              ) AS "activeTasks"
            FROM students s
            WHERE s.supervisor_id::text = $1::text
            ORDER BY s.name
            `,
            [supervisorId]
          ),
          pool.query(
            `
            SELECT COUNT(*) AS count
            FROM attendance a
            INNER JOIN students s ON s.student_id::text = a.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND a.status = 'Pending'
            `,
            [supervisorId]
          ),
          pool.query(
            `
            SELECT
              a.id,
              a.student_id,
              s.name AS student_name,
              TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
              a.time_in,
              a.time_out,
              a.hours
            FROM attendance a
            INNER JOIN students s ON s.student_id::text = a.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND a.status = 'Pending'
            ORDER BY a.date ASC, a.id ASC
            LIMIT 20
            `,
            [supervisorId]
          ),
          pool.query(
            `
            SELECT COUNT(*) AS count
            FROM tasks t
            INNER JOIN students s ON s.student_id::text = t.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND t.status IN ('Pending', 'In Progress', 'Submitted')
              AND ${released("t.")}
            `,
            [supervisorId]
          ),
          pool.query(
            `
            SELECT t.id, t.title, t.description, t.due_date
            FROM tasks t
            INNER JOIN students s ON s.student_id::text = t.student_id::text
            WHERE s.supervisor_id::text = $1::text
              AND t.status IN ('Pending', 'In Progress', 'Submitted')
              AND ${released("t.")}
              AND t.due_date >= CURRENT_DATE
            ORDER BY t.due_date ASC
            LIMIT 10
            `,
            [supervisorId]
          ),
          pool.query(
            `
            SELECT COUNT(*) AS count
            FROM students s
            WHERE s.supervisor_id::text = $1::text
              AND NOT EXISTS (
                SELECT 1
                FROM evaluations e
                WHERE e.student_id::text = s.student_id::text
                  AND e.evaluator_type = 'supervisor'
                  AND e.evaluator_id::text = $1::text
              )
            `,
            [supervisorId]
          ),
        ]);

      const interns = internsResult.rows.map((intern) => ({
        ...intern,
        hoursLogged: Number(intern.hoursLogged),
        hoursRequired: Number(intern.hoursRequired),
        activeTasks: Number(intern.activeTasks),
      }));

      return res.json({
        totalInterns: interns.length,
        pendingAttendance: Number(
          pendingAttendanceCountResult.rows[0].count
        ),
        activeTasks: Number(activeTasksResult.rows[0].count),
        pendingEvaluations: Number(evaluationsResult.rows[0].count),
        interns,
        pendingLogs: pendingLogsResult.rows,
        deadlines: deadlinesResult.rows,
      });
    } catch (error) {
      console.error("GET SUPERVISOR DASHBOARD ERROR:", error);
      return res.status(500).json({
        message: "Failed to load supervisor dashboard.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| TIME CORRECTION (supervisor)
|--------------------------------------------------------------------------
|
| A supervisor who knows a recorded time is wrong (the intern timed in
| late on the phone, forgot a break, left earlier than logged) can set the
| times on one of their own interns' logs, with a reason. The hours are
| worked out again, the intern is told, and the times before and after go
| into the audit log. The log's status does not change.
|
| A rejected log the coordinator has already acknowledged is closed to
| this: it has been dealt with at the university's end.
|
*/

const CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "8:00 AM" from "08:00"; "none" when there is no time. */
function clock12(value: string | null | undefined): string {
  if (!value) return "none";
  const [hours, minutes] = value.split(":").map(Number);
  return `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

/** "time in 8:00 AM → 8:15 AM; time out 5:00 PM → 4:45 PM": only what changed. */
function correctionText(
  before: Record<"time_in" | "break_time" | "break_end_time" | "time_out", string | null | undefined>,
  after: Record<"time_in" | "break_time" | "break_end_time" | "time_out", string | null | undefined>
): string {
  const names = { time_in: "time in", break_time: "lunch break", break_end_time: "end break", time_out: "time out" } as const;
  return (Object.keys(names) as Array<keyof typeof names>)
    .filter((key) => before[key] !== after[key])
    .map((key) => `${names[key]} ${clock12(before[key])} → ${clock12(after[key])}`)
    .join("; ");
}

app.patch(
  "/api/attendance/:id/times",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { id } = req.params;
      if (!/^\d{1,15}$/.test(String(id))) {
        return res.status(404).json({ message: "Attendance record not found." });
      }
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";

      // Each time is "HH:MM" on the log's own date. A break is optional.
      const clock = (key: string): string | null | undefined => {
        const value = body[key];
        if (value === null || value === undefined || value === "") return null;
        return typeof value === "string" && CLOCK_PATTERN.test(value) ? value : undefined;
      };
      const timeIn = clock("time_in");
      const breakStart = clock("break_time");
      const breakEnd = clock("break_end_time");
      const timeOut = clock("time_out");
      if ([timeIn, breakStart, breakEnd, timeOut].includes(undefined)) {
        return res.status(400).json({ message: "Write each time as HH:MM, for example 08:30." });
      }
      if (!timeIn) {
        return res.status(400).json({ message: "A log needs a time-in." });
      }
      if ((breakStart === null) !== (breakEnd === null) && timeOut !== null) {
        return res.status(400).json({
          message: "Give both \"Lunch break\" and \"End break\", or leave both empty.",
        });
      }
      if (breakEnd !== null && breakStart === null) {
        return res.status(400).json({ message: "\"End break\" needs a \"Lunch break\" before it." });
      }
      const order = [timeIn, breakStart, breakEnd, timeOut].filter((value): value is string => Boolean(value));
      for (let index = 1; index < order.length; index += 1) {
        if (order[index] <= order[index - 1]) {
          return res.status(400).json({
            message: "The times must be in order: time in, lunch break, end break, time out.",
          });
        }
      }
      if (reason.length < 5 || reason.length > 500) {
        return res.status(400).json({
          message: "Say why the times are being corrected (5 to 500 characters). The intern will see it.",
        });
      }

      const current = await pool.query<{
        student_id: string;
        date: string;
        status: string;
        flag_acknowledged_at: string | null;
        is_today: boolean;
        now_clock: string;
        time_in: string | null;
        break_time: string | null;
        break_end_time: string | null;
        time_out: string | null;
        hours: string | null;
      }>(
        `
        SELECT a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date, a.status,
               a.flag_acknowledged_at, (a.date = CURRENT_DATE) AS is_today,
               TO_CHAR(NOW(), 'HH24:MI') AS now_clock,
               TO_CHAR(a.time_in, 'HH24:MI') AS time_in,
               TO_CHAR(a.break_time, 'HH24:MI') AS break_time,
               TO_CHAR(a.break_end_time, 'HH24:MI') AS break_end_time,
               TO_CHAR(a.time_out, 'HH24:MI') AS time_out,
               a.hours
        FROM attendance a
        JOIN students s ON s.student_id = a.student_id
        WHERE a.id = $1 AND s.supervisor_id = $2
        `,
        [id, auth?.id]
      );
      const log = current.rows[0];
      if (!log) {
        return res.status(404).json({ message: "Attendance record not found." });
      }
      if (log.flag_acknowledged_at) {
        return res.status(409).json({
          message: "The OJT coordinator has already acknowledged this rejected log, so its times can no longer be changed.",
        });
      }
      // On today's log, nothing may be later than now.
      if (log.is_today && order[order.length - 1] > log.now_clock) {
        return res.status(400).json({ message: "A time cannot be in the future." });
      }
      const before = {
        time_in: log.time_in,
        break_time: log.break_time,
        break_end_time: log.break_end_time,
        time_out: log.time_out,
        hours: log.hours === null ? null : Number(log.hours),
      };
      if (
        before.time_in === timeIn &&
        before.break_time === breakStart &&
        before.break_end_time === breakEnd &&
        before.time_out === timeOut
      ) {
        return res.status(400).json({ message: "Those are the times already on the log." });
      }

      // The day's rules follow the corrected times (services/dayRules.ts): on a
      // log they applied to, hours count from the later of the time-in and the
      // start it was measured against, and late is measured again.
      const correctionRules = await loadDayRuleSettings(pool);
      const correctionPlan = await loadDayPlan(pool, log.student_id, log.date, correctionRules);
      const correctedLunchLate = breakEnd ? lunchLateMinutes(correctionPlan, phMoment(log.date, breakEnd), correctionRules) : null;

      const result = await pool.query(
        `
        UPDATE attendance a
        SET time_in = a.date + $2::time,
            break_time = a.date + $3::time,
            break_end_time = a.date + $4::time,
            time_out = a.date + $5::time,
            credited_from = CASE
              WHEN a.session IS NULL THEN NULL
              ELSE a.date + GREATEST($2::time, COALESCE(a.scheduled_start, $2::time))
            END,
            late_minutes = CASE
              WHEN a.session IS NULL OR a.scheduled_start IS NULL THEN a.late_minutes
              WHEN $2::time > a.scheduled_start + make_interval(mins => $9::int)
                THEN FLOOR(EXTRACT(EPOCH FROM ($2::time - a.scheduled_start)) / 60)::int
              ELSE 0
            END,
            lunch_late_minutes = CASE WHEN a.session IS NULL THEN a.lunch_late_minutes ELSE $10::int END,
            -- Rendered hours exclude the break; an open log has none yet.
            hours = CASE WHEN $5::time IS NULL THEN NULL ELSE ${hoursSql({
              alias: "a",
              start: "(a.date + CASE WHEN a.session IS NULL THEN $2::time ELSE GREATEST($2::time, COALESCE(a.scheduled_start, $2::time)) END)",
              end: "(a.date + $5::time)",
              breakStart: "(a.date + $3::time)",
              breakEnd: "(a.date + $4::time)",
            })} END,
            time_corrected_at = NOW(),
            time_corrected_by = $6,
            time_correction_reason = $7,
            -- What it was, so an appeal can put it back.
            times_before_correction = $8::jsonb
        WHERE a.id = $1 AND a.flag_acknowledged_at IS NULL
        RETURNING a.id, a.student_id, TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
                  a.time_in, a.break_time, a.break_end_time, a.time_out, a.hours, a.status,
                  a.time_corrected_at, a.time_correction_reason
        `,
        [id, timeIn, breakStart, breakEnd, timeOut, auth?.id, reason, JSON.stringify(before), correctionRules.lateGraceMin, correctedLunchLate]
      );
      if (result.rows.length === 0) {
        return res.status(409).json({
          message: "The OJT coordinator has already acknowledged this rejected log, so its times can no longer be changed.",
        });
      }
      const attendance = result.rows[0];
      const after = {
        time_in: timeIn,
        break_time: breakStart,
        break_end_time: breakEnd,
        time_out: timeOut,
        hours: attendance.hours === null ? null : Number(attendance.hours),
      };

      // A verified log's hours count toward the requirement.
      await syncCompletion(String(attendance.student_id));
      try {
        await createNotification({
          studentId: String(attendance.student_id),
          entity: { type: "attendance", id: attendance.id },
          title: "Attendance times corrected",
          message: `Your supervisor corrected the times on your log for ${attendance.date}: ${correctionText(before, after)}. Reason: ${reason} If you disagree, you can appeal to the OJT coordinator within 7 days.`,
          type: "attendance",
        });
      } catch (error) {
        console.error("TIME CORRECTION NOTIFICATION ERROR:", error);
      }

      return res.json({
        message: "Times corrected. The intern has been told.",
        attendance,
        before,
        after,
      });
    } catch (error) {
      console.error("TIME CORRECTION ERROR:", error);
      return res.status(500).json({ message: "Failed to correct the times." });
    }
  }
);

/*
|--------------------------------------------------------------------------
| APPROVE / REJECT ATTENDANCE
|--------------------------------------------------------------------------
*/

app.patch(
  "/api/attendance/:id/status",
  requireRole(["supervisor", "coordinator"]),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        id,
      } = req.params;

      const {
        status,
        reason,
      } = req.body;

      if (!/^\d{1,15}$/.test(String(id))) {
        return res.status(404).json({ message: "Attendance record not found." });
      }
      // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
      const stale = await staleDecision(pool, "attendance", String(id), req.body, auth!);
      if (stale) return res.status(409).json(stale);

      // The status the reviewer was looking at. When it is sent, the decision
      // is saved only if the log is still in that state, so two reviewers
      // cannot silently overwrite each other.
      const expectedStatus =
        typeof req.body?.expected_status === "string" && req.body.expected_status.trim() !== ""
          ? req.body.expected_status.trim()
          : null;

      // "Pending" reopens a log: it undoes a decision made by mistake and
      // puts the log back in the review queue.
      if (
        status !== "Verified" &&
        status !== "Rejected" &&
        status !== "Pending"
      ) {
        return res.status(400).json({
          message:
            "Status must be Verified, Rejected, or Pending.",
        });
      }

      const cleanReason =
        typeof reason === "string" &&
        reason.trim() !== ""
          ? reason.trim()
          : null;

      if (status === "Rejected" && !cleanReason) {
        return res.status(400).json({
          message: "A reason is required when rejecting an attendance log.",
        });
      }

      // A log with no time-out has no rendered hours yet, so it cannot be
      // confirmed. Rejecting an unfinished log is still allowed.
      if (status === "Verified") {
        const log = await pool.query<{ time_out: Date | null; hours: string | null; offline_time_in: boolean; attested: boolean }>(
          `
          SELECT a.time_out, a.hours, (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
                 (a.offline_attestation IS NOT NULL) AS attested
          FROM attendance a
          JOIN students s ON s.student_id = a.student_id
          WHERE a.id = $1
          AND ($2 = 'coordinator' OR s.supervisor_id = $3)
          `,
          [id, auth?.role, auth?.id]
        );
        if (log.rows.length > 0 && !log.rows[0].time_out) {
          return res.status(409).json({
            message:
              "This log has no time-out yet. It can be verified after the student times out.",
          });
        }
        // A time-in recorded with no connection has its time from the phone,
        // and has no photo or camera check unless it was attested. Whoever
        // verifies it says they know that, one log at a time, so it cannot be
        // swept through with a batch.
        if (log.rows.length > 0 && log.rows[0].offline_time_in && req.body?.confirm_offline_time_in !== true) {
          return res.status(409).json({
            code: "CONFIRM_OFFLINE_TIME_IN",
            message: log.rows[0].attested
              ? "This time-in was recorded with no connection, so its time comes from the phone. Open the log and confirm it by itself."
              : "This time-in was recorded with no connection, so it has no photo or camera check. Open the log and confirm it by itself.",
          });
        }
        // No single day can add more than one shift to a student's total.
        if (log.rows.length > 0 && Number(log.rows[0].hours) > MAX_SHIFT_HOURS) {
          return res.status(409).json({
            message: `This log records ${log.rows[0].hours} hours, more than the ${MAX_SHIFT_HOURS}-hour limit for one day. Reject it so the student can correct the time-out.`,
          });
        }
      }

      const result =
        await pool.query(
          `
          UPDATE attendance a

          SET
            status = $1::text,
            review_notes = $2::text,
            verified_by = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $5::text END,
            verifier_role = CASE WHEN $1::text = 'Pending' THEN NULL ELSE $4::text END,
            verified_at = CASE WHEN $1::text = 'Pending' THEN NULL ELSE NOW() END,
            flag_acknowledged_at = NULL,
            -- A rejection here is of the whole day; withdrawing it clears that.
            rejection_scope = CASE
              WHEN $1::text = 'Rejected' THEN 'attendance'
              WHEN $1::text = 'Pending' AND a.rejection_scope = 'attendance' THEN NULL
              ELSE a.rejection_scope
            END,
            -- A decision on the day ends a photo redo still waiting.
            photo_redo_status = CASE
              WHEN $1::text <> 'Pending' AND a.photo_redo_status = 'required' THEN NULL
              ELSE a.photo_redo_status
            END

          FROM students s
          WHERE a.id = $3
          AND s.student_id = a.student_id
          AND ($4::text = 'coordinator' OR s.supervisor_id = $5::text)
          AND ($6::text IS NULL OR a.status = $6::text)

          RETURNING
            a.id,
            a.student_id,
            s.name AS student_name,
            s.supervisor_id,
            TO_CHAR(
              a.date,
              'YYYY-MM-DD'
            ) AS date,
            a.time_in,
            a.break_time,
            a.break_end_time,
            a.time_out,
            a.hours,
            a.note,
            a.status,
            a.image_url,
            a.review_notes,
            a.rejection_scope,
            a.photo_redo_status,
            a.verified_by,
            a.verifier_role,
            a.verified_at
          `,
          [
            status,
            cleanReason,
            id,
            auth?.role,
            auth?.id,
            expectedStatus,
          ]
        );

      if (
        result.rows.length === 0
      ) {
        const current = await pool.query<{ status: string }>(
          `
          SELECT a.status FROM attendance a
          JOIN students s ON s.student_id = a.student_id
          WHERE a.id = $1 AND ($2::text = 'coordinator' OR s.supervisor_id = $3::text)
          `,
          [id, auth?.role, auth?.id]
        );
        if (current.rows.length > 0) {
          return res.status(409).json({
            message: `This log changed while you had it open: it is now ${current.rows[0].status.toLowerCase()}. Check it again before deciding.`,
            currentStatus: current.rows[0].status,
          });
        }
        return res.status(404).json({
          message:
            "Attendance record not found.",
        });
      }

      // The supervisor is the usual reviewer, so a decision the coordinator
      // makes on one of their interns' logs should not come as a surprise.
      if (auth?.role === "coordinator" && result.rows[0].supervisor_id) {
        const outcome =
          status === "Pending" ? "returned to pending" : status.toLowerCase();
        await createNotification({
          supervisorId: String(result.rows[0].supervisor_id),
          entity: { type: "attendance", id: result.rows[0]?.id },
          title: "Coordinator decided an attendance log",
          message: `${result.rows[0].student_name}'s attendance for ${result.rows[0].date} was ${outcome} by the OJT coordinator.${
            cleanReason ? ` Reason: ${cleanReason}` : ""
          }`,
          type: "attendance",
        });
      }

      // A day closed as absent for a photo not retaken, verified after all
      // (the student's phone failed, say): the absence the system added goes.
      if (status === "Verified" && result.rows[0].photo_redo_status === "missed") {
        await removeMissedRedoAbsence(pool, String(result.rows[0].student_id), String(result.rows[0].date)).catch((error) =>
          console.error("MISSED REDO ABSENCE ERROR:", error)
        );
      }

      // Verified hours changed, so the student may have just completed (or
      // dropped back under) their requirement.
      await syncCompletion(String(result.rows[0].student_id));
      // A rejected photo puts the student's next time-ins on the strict camera
      // check; a verification, or a decision withdrawn, can take it off.
      await syncLivenessStrict(pool, String(result.rows[0].student_id)).catch((error) =>
        console.error("LIVENESS LEVEL ERROR:", error)
      );

      if (status === "Pending") {
        await createNotification({
          studentId: result.rows[0].student_id,
          entity: { type: "attendance", id: result.rows[0]?.id },
          title: "Attendance back under review",
          message: `The decision on your attendance for ${result.rows[0].date} was withdrawn. It is waiting to be reviewed again.`,
          type: "attendance",
        });
        return res.json({
          message: "Attendance returned to pending.",
          attendance: result.rows[0],
        });
      }

      await createNotification({
        studentId: result.rows[0].student_id,
        entity: { type: "attendance", id: result.rows[0].id },
        title:
          status === "Verified"
            ? "Attendance verified"
            : "Attendance rejected",
        message:
          status === "Verified"
            ? `Your attendance for ${result.rows[0].date} was verified by your ${
                auth?.role === "coordinator" ? "OJT coordinator" : "supervisor"
              }.`
            : `Your attendance for ${result.rows[0].date} was rejected.${
                cleanReason ? ` Reason: ${cleanReason}` : ""
              } You can ask for it to be reviewed again from your Attendance page, or appeal to the OJT coordinator within 7 days.`,
        type: "attendance",
      });

      // A rejected log is a discrepancy the coordinator is expected to follow.
      if (status === "Rejected" && auth?.role === "supervisor") {
        await notifyCoordinators({ studentId: String(result.rows[0].student_id) }, {
          entity: { type: "attendance", id: result.rows[0]?.id },
          title: "Attendance log rejected",
          message: `A supervisor rejected a student's attendance for ${result.rows[0].date}.${
            cleanReason ? ` Reason: ${cleanReason}` : ""
          }`,
          type: "attendance",
        });
      }

      return res.json({
        message:
          `Attendance ${status.toLowerCase()} successfully.`,

        attendance:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "UPDATE ATTENDANCE STATUS ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to update attendance status.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| STUDENT DASHBOARD
|--------------------------------------------------------------------------
*/

app.get(
  "/api/dashboard/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own dashboard.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      /*
      |--------------------------------------------------------------------------
      | ATTENDANCE TOTALS
      |--------------------------------------------------------------------------
      */

      const attendanceResult =
        await pool.query(
          `
          SELECT
            COALESCE(
              SUM(hours),
              0
            ) AS hours_rendered,

            COUNT(*) AS days_logged

          FROM attendance

          WHERE student_id = $1
          AND status = 'Verified'
          `,
          [studentId]
        );

      /*
      |--------------------------------------------------------------------------
      | TASK TOTALS
      |--------------------------------------------------------------------------
      */

      const taskResult =
        await pool.query(
          `
          SELECT
            COUNT(*) FILTER (
              WHERE status IN (
                'Pending',
                'In Progress'
              )
            ) AS active_tasks,

            COUNT(*) AS total_tasks,

            COUNT(*) FILTER (
              WHERE status = 'Reviewed'
            ) AS completed_tasks

          FROM tasks

          WHERE student_id = $1
            AND ${released()}
          `,
          [studentId]
        );

      /*
      |--------------------------------------------------------------------------
      | WEEKLY HOURS
      |--------------------------------------------------------------------------
      */

      const weeklyResult =
        await pool.query(
          `
          SELECT
            TO_CHAR(
              date,
              'Dy'
            ) AS day,

            COALESCE(
              SUM(hours),
              0
            ) AS hours

          FROM attendance

          WHERE student_id = $1

          AND status = 'Verified'

          AND date >= CURRENT_DATE
            - INTERVAL '6 days'

          GROUP BY date

          ORDER BY date ASC
          `,
          [studentId]
        );

      /*
      |--------------------------------------------------------------------------
      | CONVERT VALUES
      |--------------------------------------------------------------------------
      */

      const hoursRendered =
        Number(
          attendanceResult
            .rows[0]
            .hours_rendered
        );

      const daysLogged =
        Number(
          attendanceResult
            .rows[0]
            .days_logged
        );

      const activeTasks =
        Number(
          taskResult
            .rows[0]
            .active_tasks
        );

      const totalTasks =
        Number(
          taskResult
            .rows[0]
            .total_tasks
        );

      const completedTasks =
        Number(
          taskResult
            .rows[0]
            .completed_tasks
        );

      /*
      |--------------------------------------------------------------------------
      | REQUIRED HOURS
      |--------------------------------------------------------------------------
      */

      const requiredHoursResult =
        await pool.query(
          `
          SELECT required_hours, completed_at
          FROM students
          WHERE student_id = $1
          `,
          [studentId]
        );

      const requiredHours =
        requiredHoursResult.rows.length > 0 &&
        requiredHoursResult.rows[0].required_hours
          ? Number(requiredHoursResult.rows[0].required_hours)
          : 180;

      const completion =
        requiredHours > 0
          ? Math.min(
              Math.round(
                (
                  hoursRendered /
                  requiredHours
                ) * 100
              ),
              100
            )
          : 0;

      return res.json({
        hoursRendered,
        requiredHours,
        daysLogged,
        activeTasks,
        completion,

        weeklyHours:
          weeklyResult.rows.map(
            (item) => ({
              day:
                item.day,

              hours:
                Number(
                  item.hours
                ),
            })
          ),

        totalTasks,
        completedTasks,
        completedAt: requiredHoursResult.rows[0]?.completed_at ?? null,
      });
    } catch (error) {
      console.error(
        "DASHBOARD ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get dashboard data.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| SUBMIT COMPLAINT
|--------------------------------------------------------------------------
*/

// scope: a student files their own (student_id = their id); only coordinators whose grant covers them are told (coordinatorCoversStudentSql, homes.test.cjs).
app.post(
  "/api/complaints",
  requireRole("student"),
  upload.single("evidence"),
  uploadQuota(pool, "evidence"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    let complaintSaved = false;
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        report_type,
        reported_student_name,
        reported_program_section,
        supervisor_name,
        company_name,
        category,
        description,
      } = req.body;

      if (!report_type) {
        return res.status(400).json({
          message:
            "Report type is required.",
        });
      }

      if (
        report_type !== "student" &&
        report_type !== "supervisor"
      ) {
        return res.status(400).json({
          message:
            "Invalid report type.",
        });
      }

      if (!category) {
        return res.status(400).json({
          message:
            "A category is required for the concern.",
        });
      }

      if (
        !description ||
        description.trim() === ""
      ) {
        return res.status(400).json({
          message:
            "A description is required for the concern.",
        });
      }
      if (!auth || auth.role !== "student") {
        return res.status(401).json({ message: "Student login is required." });
      }

      let evidenceUrl:
        | string
        | null = null;

      if (req.file) {
        uploadedFileName = await savePrivateFile(req.file);
        evidenceUrl = `/uploads/${uploadedFileName}`;
      }

      const cleanStudentName =
        typeof reported_student_name ===
          "string" &&
        reported_student_name.trim() !== ""
          ? reported_student_name.trim()
          : null;

      const cleanProgramSection =
        typeof reported_program_section ===
          "string" &&
        reported_program_section.trim() !== ""
          ? reported_program_section.trim()
          : null;

      const cleanSupervisorName =
        typeof supervisor_name ===
          "string" &&
        supervisor_name.trim() !== ""
          ? supervisor_name.trim()
          : null;

      const cleanCompanyName =
        typeof company_name ===
          "string" &&
        company_name.trim() !== ""
          ? company_name.trim()
          : null;

      const result =
        await pool.query(
          `
          INSERT INTO complaints
          (
            student_id,
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status
          )

          VALUES
          (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            $9,
            'Pending'
          )

          RETURNING
            id,
            student_id,
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status,
            resolved_by,
            resolution_notes,
            resolved_at,
            created_at,
            updated_at
          `,
          [
            auth.id,
            report_type,
            cleanStudentName,
            cleanProgramSection,
            cleanSupervisorName,
            cleanCompanyName,
            category.trim(),
            description.trim(),
            evidenceUrl,
          ]
        );
      complaintSaved = true;

      // Plan B Task 10: only the coordinators whose grant covers this trainee (not every campus's).
      await notifyCoordinators({ studentId: String(auth.id) }, {
        title: "New concern filed",
        message: `A student reported a ${category.trim()} concern for coordinator review.`,
        type: "warning",
      });

      return res.status(201).json({
        message:
          "Concern sent.",

        complaint:
          result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName && !complaintSaved) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNRECORDED COMPLAINT EVIDENCE:", cleanupError);
        });
      }
      console.error(
        "SUBMIT COMPLAINT ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to send the concern.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET COMPLAINTS FOR STUDENT
|--------------------------------------------------------------------------
*/

app.get(
  "/api/complaints/student/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own concerns.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            report_type,
            reported_student_name,
            reported_program_section,
            supervisor_name,
            company_name,
            category,
            description,
            evidence_url,
            status,
            resolved_by,
            resolution_notes,
            resolved_at,
            created_at,
            updated_at,
            -- Coordinator replies since the student last opened the
            -- conversation: the count on the Resolution Center icon.
            (
              SELECT COUNT(*)::int FROM complaint_messages m
              WHERE m.complaint_id = complaints.id
                AND m.author_role = 'coordinator'
                AND m.created_at > COALESCE(complaints.filer_seen_at, '-infinity'::timestamp)
            ) AS new_replies
          FROM complaints
          WHERE student_id = $1
          ORDER BY created_at DESC
          `,
          [studentId]
        );

      return res.json({
        complaints:
          result.rows,
      });
    } catch (error) {
      console.error(
        "GET COMPLAINTS ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to load concerns.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET NOTIFICATIONS
|--------------------------------------------------------------------------
*/

app.get(
  "/api/notifications/student/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own notifications.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      return res.json(await notificationList(req, "student_id", auth.id, ""));
    } catch (error) {
      console.error(
        "GET NOTIFICATIONS ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get notifications.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| COMPATIBILITY ROUTE FOR OLD NOTIFICATION FRONTEND
|--------------------------------------------------------------------------
*/

app.get(
  "/api/notifications/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own notifications.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            title,
            message,
            type,
            is_read,
            created_at,
            link,
            entity_type,
            entity_id
          FROM notifications
          WHERE student_id = $1
          ORDER BY created_at DESC
          `,
          [studentId]
        );

      return res.json({
        notifications:
          result.rows,
      });
    } catch (error) {
      console.error(
        "GET NOTIFICATIONS COMPATIBILITY ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get notifications.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| UNREAD NOTIFICATION COUNT
|--------------------------------------------------------------------------
*/

app.get(
  "/api/notifications/student/:studentId/unread-count",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own notification count.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            COUNT(*) AS count
          FROM notifications
          WHERE student_id = $1
          AND is_read = FALSE
          `,
          [studentId]
        );

      return res.json({
        count:
          Number(
            result.rows[0].count
          ),
      });
    } catch (error) {
      console.error(
        "GET UNREAD NOTIFICATION COUNT ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get unread notification count.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| MARK NOTIFICATION AS READ
|--------------------------------------------------------------------------
*/

app.put(
  "/api/notifications/:id/read",
  requireRole(["student", "supervisor", "coordinator", "director", "admin"]),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        id,
      } = req.params;
      if (!auth) {
        return res.status(401).json({ message: "Authentication is required." });
      }
      const recipientColumn = NOTIFICATION_COLUMN[auth.role];

      const result =
        await pool.query(
          `
          UPDATE notifications
          SET is_read = TRUE
          WHERE id = $1
          AND ${recipientColumn} = $2

          RETURNING
            id,
            student_id,
            supervisor_id,
            coordinator_id,
            title,
            message,
            type,
            is_read,
            created_at
          `,
          [id, auth.id]
        );

      if (
        result.rows.length === 0
      ) {
        return res.status(404).json({
          message:
            "Notification not found.",
        });
      }

      return res.json({
        message:
          "Notification marked as read.",

        notification:
          result.rows[0],
      });
    } catch (error) {
      console.error(
        "MARK NOTIFICATION READ ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to mark notification as read.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| MARK ALL NOTIFICATIONS AS READ
|--------------------------------------------------------------------------
*/

app.put(
  "/api/notifications/student/:studentId/read-all",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only mark your own notifications as read.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      await pool.query(
        `
        UPDATE notifications
        SET is_read = TRUE
        WHERE student_id = $1
        AND is_read = FALSE
        `,
        [studentId]
      );

      return res.json({
        message:
          "All notifications marked as read.",
      });
    } catch (error) {
      console.error(
        "MARK ALL NOTIFICATIONS READ ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to mark notifications as read.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

// Marks every notification of the signed-in account as read, for any role.
app.put(
  "/api/notifications/read-all",
  requireRole(["student", "supervisor", "coordinator", "director", "admin"]),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth) {
      return res.status(401).json({ message: "Authentication is required." });
    }
    const recipientColumn = NOTIFICATION_COLUMN[auth.role];

    try {
      const result = await pool.query(
        `UPDATE notifications SET is_read = TRUE
         WHERE ${recipientColumn} = $1 AND is_read = FALSE`,
        [auth.id]
      );
      return res.json({
        message: "All notifications marked as read.",
        updated: result.rowCount ?? 0,
      });
    } catch (error) {
      console.error("MARK ALL NOTIFICATIONS READ ERROR:", error);
      return res.status(500).json({
        message: "Failed to mark notifications as read.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| OJT SCHEDULE
|--------------------------------------------------------------------------
*/

app.get(
  "/api/ojt-schedule/:studentId",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const {
        studentId,
      } = req.params;

      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({
          message: "You can only view your own OJT schedule.",
        });
      }

      if (!studentId) {
        return res.status(400).json({
          message:
            "Student ID is required.",
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            student_id,
            COALESCE(week, 1)::int AS week,
            day,
            start_time,
            end_time,
            TO_CHAR(lunch_start, 'HH24:MI') AS lunch_start,
            TO_CHAR(lunch_end, 'HH24:MI') AS lunch_end,
            focus,
            hours,
            is_active

          FROM ojt_schedule

          WHERE student_id = $1
          AND is_active = TRUE

          ORDER BY
            COALESCE(week, 1),
            CASE day
              WHEN 'Monday' THEN 1
              WHEN 'Tuesday' THEN 2
              WHEN 'Wednesday' THEN 3
              WHEN 'Thursday' THEN 4
              WHEN 'Friday' THEN 5
              WHEN 'Saturday' THEN 6
              WHEN 'Sunday' THEN 7
              ELSE 8
            END
          `,
          [studentId]
        );

      return res.json({
        schedule:
          result.rows,
        // One week, or two taking turns from the anchor Monday (Iteration 11).
        pattern: await schedulePatternOf(String(studentId)),
      });
    } catch (error) {
      console.error(
        "GET OJT SCHEDULE ERROR:",
        error
      );

      return res.status(500).json({
        message:
          "Failed to get OJT schedule.",
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
);

app.get(
  "/api/company/:studentId",
  requireRole("student"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { studentId } = req.params;
    if (!auth || !sameId(auth.id, studentId)) {
      return res.status(403).json({
        message: "You can only view your own company information.",
      });
    }
    const result = await pool.query(
      `
      SELECT
        COALESCE(c.name, s.company, '') AS name,
        COALESCE(sup.name, '') AS supervisor,
        COALESCE(
          CASE WHEN dep.is_unassigned THEN NULL ELSE dep.name END,
          supervisor_department_name(sup),
          ''
        ) AS department,
        COALESCE(
          NULLIF(TRIM(br.address), ''),
          NULLIF(TRIM(c.address), ''),
          NULLIF(TRIM(CONCAT_WS(', ', NULLIF(TRIM(br.municipality), ''), NULLIF(TRIM(br.province), ''))), ''),
          NULLIF(TRIM(CONCAT_WS(', ', NULLIF(TRIM(c.municipality), ''), NULLIF(TRIM(c.province), ''))), ''),
          ''
        ) AS address,
        COALESCE(c.contact_person, '') AS contact_person,
        COALESCE(c.contact_phone, '') AS contact_phone,
        COALESCE(c.contact_email, '') AS contact_email,
        TO_CHAR(d.start_date, 'YYYY-MM-DD') AS start_date,
        TO_CHAR(d.end_date, 'YYYY-MM-DD') AS end_date,
        COALESCE(d.role_task, '') AS role_task
      FROM students s
      LEFT JOIN deployments d
        ON d.student_id::text = s.student_id::text AND d.end_date IS NULL
      LEFT JOIN companies c
        ON c.id = COALESCE(d.company_id, s.company_id)
      LEFT JOIN branches br
        ON br.id = d.branch_id
      LEFT JOIN departments dep
        ON dep.id = d.department_id
      LEFT JOIN supervisors sup
        ON sup.supervisor_id::text = COALESCE(d.supervisor_id, s.supervisor_id)::text
      WHERE s.student_id::text = $1::text
      LIMIT 1
      `,
      [studentId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Student not found." });
    }

    return res.json({ company: result.rows[0] });
  } catch (error) {
    console.error("GET STUDENT COMPANY ERROR:", error);
    return res.status(500).json({
      message: "Failed to load company information.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

/*
|--------------------------------------------------------------------------
| COORDINATOR LOGIN
|--------------------------------------------------------------------------
*/

/**
 * The staff sign-in (coordinator, and since Phase 1.6 the OJT Director): one
 * code path for each, with the same throttling and lockout (loginGuard),
 * the bcrypt check, the deactivated-account refusal, the hash upgrade and
 * the first-login password change. The answer names the account by role,
 * as the coordinator's always has ({ coordinator } / { director }).
 */
function staffLogin(role: "coordinator" | "director" | "admin", words: string): express.RequestHandler {
  const { table, idColumn } = accountTables[role];
  return async (req, res) => {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return res.status(400).json({
          message: "Email and password are required.",
        });
      }

      const result = await pool.query(
        `
        SELECT id, ${idColumn}, email, password, name, department, is_active,
               auth_version, must_change_password
        FROM ${table}
        WHERE LOWER(email) = LOWER(TRIM($1))
        `,
        [email]
      );

      const account = result.rows[0];
      if (!account || !(await verifyPassword(password, account.password))) {
        return res.status(401).json({
          message: `Invalid ${words} email or password.`,
        });
      }

      if (account.is_active === false) {
        return res.status(403).json({
          message: `This ${words} account has been deactivated.`,
        });
      }

      // Plan D Task 4: optional admin IP allow-list (empty = off).
      if (role === "admin" && !(await isAdminIpAllowed(pool, req.ip || ""))) {
        return res.status(403).json({
          message: "Administrator sign-in from this network is not allowed.",
          code: "IP_NOT_ALLOWED",
        });
      }

      await strengthenPasswordHash(role, String(account[idColumn]), password, account.password);
      delete account.password;
      account.must_change_password =
        (ENFORCE_PASSWORD_CHANGE || isOtpForced(role, String(account[idColumn]))) &&
        account.must_change_password === true;

      // Plan D Task 4 (F-15): admin and Director with MFA enabled must complete the TOTP/recovery step.
      if ((role === "admin" || role === "director") && (await hasMfaEnabled(pool, role, String(account[idColumn])))) {
        const mfaToken = jwt.sign(
          { purpose: "mfa", role, id: String(account[idColumn]), authVersion: Number(account.auth_version) },
          JWT_SECRET,
          { expiresIn: "5m" }
        );
        return res.json({ mfaRequired: true, mfaToken });
      }

      // A faculty account signs in as the role it holds (an instructor lands on the Instructor home).
      const startsAs = role === "coordinator" ? await signInRole(pool, String(account[idColumn])) : undefined;
      if (role === "coordinator" && startsAs === null) {
        return res.status(403).json({ message: "This account has no role. Ask the OJT office." });
      }
      return res.json({
        message: "Login successful!",
        [role]: account,
        must_change_password: account.must_change_password,
        token: await issueSessionToken(req, role, String(account[idColumn]), Number(account.auth_version), startsAs),
        ...(role === "coordinator" ? { active_role: startsAs } : {}),
      });
    } catch (error) {
      console.error(`${role.toUpperCase()} LOGIN ERROR:`, error);

      return res.status(500).json({
        message: `${words[0].toUpperCase()}${words.slice(1)} login failed.`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

app.post("/api/login/coordinator", loginGuard("coordinator"), staffLogin("coordinator", "coordinator"));
// Phase 1.6: the OJT Director's portal.
app.post("/api/login/director", loginGuard("director"), staffLogin("director", "director"));
// Phase 1.7: the IT administrator's portal.
app.post("/api/login/admin", loginGuard("admin"), staffLogin("admin", "administrator"));

// Plan D Task 4 (F-15): complete admin/Director MFA sign-in (TOTP code or one-time recovery code).
app.post("/api/auth/mfa", async (req, res) => {
  try {
    const { mfaToken, code, recoveryCode } = req.body ?? {};
    if (typeof mfaToken !== "string" || !mfaToken) {
      return res.status(400).json({ message: "MFA token is required." });
    }
    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(mfaToken, JWT_SECRET);
    } catch {
      return res.status(401).json({ message: "Your verification step expired. Please sign in again.", code: SESSION_INVALID });
    }
    if (
      typeof payload === "string" ||
      payload.purpose !== "mfa" ||
      (payload.role !== "admin" && payload.role !== "director") ||
      typeof payload.id !== "string"
    ) {
      return res.status(401).json({ message: "Invalid MFA token.", code: SESSION_INVALID });
    }
    const role: MfaRole = payload.role;
    const id = payload.id;
    const key = loginAttemptKey(role, id);

    // Check existing lockout before accepting another MFA guess.
    const locked = await pool.query<{ locked_until: Date | null }>(
      `SELECT locked_until FROM login_attempts WHERE key_hash = $1 AND locked_until > NOW()`,
      [key]
    );
    if (locked.rows[0]?.locked_until) {
      const mins = Math.max(1, Math.ceil((new Date(locked.rows[0].locked_until).getTime() - Date.now()) / 60000));
      return res.status(429).json({ message: `Too many failed verification attempts. Try again in ${mins} minute(s).` });
    }

    const check = await verifyMfaChallenge(pool, role, id, {
      code: typeof code === "string" ? code : undefined,
      recoveryCode: typeof recoveryCode === "string" ? recoveryCode : undefined,
    });
    if (!check.ok) {
      // Count wrong MFA code toward the account's login_attempts lockout.
      const state = await pool.query<{ failures: number; locked_until: Date | null }>(
        `INSERT INTO login_attempts (key_hash, window_start, failures)
         VALUES ($1, NOW(), 1)
         ON CONFLICT (key_hash) DO UPDATE SET
           failures = CASE
             WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN 1
             ELSE login_attempts.failures + 1 END,
           window_start = CASE
             WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN NOW()
             ELSE login_attempts.window_start END,
           locked_until = CASE
             WHEN (CASE WHEN login_attempts.window_start < NOW() - make_interval(mins => $2) THEN 1 ELSE login_attempts.failures + 1 END) >= $3
             THEN NOW() + make_interval(mins => $4)
             ELSE login_attempts.locked_until END
         RETURNING failures, locked_until`,
        [key, LOGIN_WINDOW_MINUTES, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES]
      );
      if (state.rows[0]?.locked_until && new Date(state.rows[0].locked_until).getTime() > Date.now()) {
        return res.status(429).json({ message: `Too many failed verification attempts. Try again in ${LOGIN_LOCK_MINUTES} minute(s).` });
      }
      return res.status(401).json({ message: "Invalid verification code." });
    }

    await pool.query(`DELETE FROM login_attempts WHERE key_hash = $1`, [key]);
    const { table, idColumn } = accountTables[role];
    const row = (
      await pool.query(
        `SELECT id, ${idColumn}, email, name, department, is_active, auth_version, must_change_password
         FROM ${table} WHERE ${idColumn} = $1`,
        [id]
      )
    ).rows[0];
    if (!row || row.is_active === false || Number(row.auth_version) !== Number(payload.authVersion ?? 0)) {
      return res.status(403).json({ message: "This account is unavailable or its session has expired.", code: SESSION_INVALID });
    }
    row.must_change_password = (ENFORCE_PASSWORD_CHANGE || isOtpForced(role, id)) && row.must_change_password === true;
    return res.json({
      message: "Login successful!",
      [role]: row,
      must_change_password: row.must_change_password,
      token: await issueSessionToken(req, role, id, Number(row.auth_version)),
    });
  } catch (error) {
    console.error("MFA VERIFY ERROR:", error);
    return res.status(500).json({ message: "Verification failed." });
  }
});

// Plan D Task 4: MFA enrolment & status for admin and Director.
app.get("/api/me/mfa", requireRole(["admin", "director"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth!;
    return res.json(await mfaStatus(pool, auth.role as MfaRole, auth.id));
  } catch (error) {
    console.error("MFA STATUS ERROR:", error);
    return res.status(500).json({ message: "Failed to load MFA status." });
  }
});

app.post("/api/me/mfa/enrol", requireRole(["admin", "director"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth!;
    const role = auth.role as MfaRole;
    const { table, idColumn } = accountTables[role];
    const row = (await pool.query<{ email: string }>(`SELECT email FROM ${table} WHERE ${idColumn} = $1`, [auth.id])).rows[0];
    return res.json(await enrolMfa(pool, role, auth.id, row?.email || auth.id));
  } catch (error) {
    console.error("MFA ENROL ERROR:", error);
    return res.status(500).json({ message: "Failed to start MFA setup." });
  }
});

app.post("/api/me/mfa/confirm", requireRole(["admin", "director"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth!;
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    return res.json(await confirmMfa(pool, auth.role as MfaRole, auth.id, code));
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 400) return res.status(400).json({ message: (error as Error).message });
    console.error("MFA CONFIRM ERROR:", error);
    return res.status(500).json({ message: "Failed to confirm MFA." });
  }
});

// Plan D Task 4: active session list and self-revocation.
app.get("/api/me/sessions", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth as AuthedRequest["auth"] & { sid?: string };
    return res.json({ sessions: await listSessions(pool, auth.role, auth.id, auth.sid) });
  } catch (error) {
    console.error("LIST SESSIONS ERROR:", error);
    return res.status(500).json({ message: "Failed to load sessions." });
  }
});

app.delete("/api/me/sessions/:id", requireRole(["student", "supervisor", "coordinator", "instructor", "director", "admin"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth!;
    const revoked = await revokeOwnSession(pool, auth.role, auth.id, String(req.params.id || ""));
    if (!revoked) return res.status(404).json({ message: "Session not found." });
    return res.json({ message: "Session signed out." });
  } catch (error) {
    console.error("REVOKE SESSION ERROR:", error);
    return res.status(500).json({ message: "Failed to sign out session." });
  }
});

// Plan D Task 6 (D-21): read-only "view as" for coordinators and the Director (in scope only; admin -> 403).
app.post("/api/view-as", requireRole(["coordinator", "director"]), async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth!;
    const { targetKind, targetId, reason } = req.body ?? {};
    if (targetKind !== "student" && targetKind !== "supervisor") {
      return res.status(400).json({ message: "targetKind must be 'student' or 'supervisor'." });
    }
    const imp = await startImpersonation(pool, {
      actorRole: auth.role as "coordinator" | "director",
      actorId: auth.id,
      targetKind: targetKind as ViewAsTargetKind,
      targetId: typeof targetId === "string" ? targetId : "",
      reason: typeof reason === "string" ? reason : "",
      scope: currentScope(),
    });
    const token = jwt.sign(
      {
        role: imp.targetKind,
        id: imp.targetId,
        authVersion: imp.authVersion,
        activeRole: imp.targetKind,
        accountKind: imp.targetKind,
        impersonation_id: imp.id,
        readOnly: true,
        targetName: imp.targetName,
      },
      JWT_SECRET,
      { expiresIn: "15m" }
    );
    return res.json({
      token,
      impersonation: {
        id: imp.id,
        targetKind: imp.targetKind,
        targetId: imp.targetId,
        targetName: imp.targetName,
        expiresAt: imp.expiresAt,
      },
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 400 || status === 404) return res.status(status).json({ message: (error as Error).message });
    console.error("VIEW-AS START ERROR:", error);
    return res.status(500).json({ message: "Failed to start view-as session." });
  }
});

app.post("/api/view-as/end", async (req, res) => {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ message: "Missing authorization token.", code: SESSION_INVALID });
    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ message: "Invalid or expired token.", code: SESSION_INVALID });
    }
    if (typeof payload === "string") return res.status(401).json({ message: "Invalid token.", code: SESSION_INVALID });
    const impId = typeof payload.impersonation_id === "string" ? payload.impersonation_id : typeof req.body?.id === "string" ? req.body.id : "";
    if (!impId) return res.status(400).json({ message: "impersonation id is required." });
    const active = await activeImpersonation(pool, impId);
    if (!active) return res.status(404).json({ message: "View-as session not found or already ended." });
    await endImpersonation(pool, impId, active.actor_role, active.actor_id);
    return res.json({ message: "View-as session ended." });
  } catch (error) {
    console.error("VIEW-AS END ERROR:", error);
    return res.status(500).json({ message: "Failed to end view-as session." });
  }
});

/*
|--------------------------------------------------------------------------
| USER MANAGEMENT — STUDENTS (Coordinator only)
|--------------------------------------------------------------------------
*/

/*
| How many students each status chip of the Students page would show
| (system pass): the same search and filters as the list, one count each,
| in one query, so the chips can say "Active 21" before they are chosen.
*/
// scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.sql counts their own trainees only (homes.test.cjs).
app.get(
  "/api/coordinator/students/counts",
  requireCoordinator,
  async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });
      const bound = scope.bind(
        `
        SELECT
          COUNT(*)::int AS all_students,
          COUNT(*) FILTER (WHERE s.is_active = TRUE)::int AS active,
          COUNT(*) FILTER (WHERE s.is_active = FALSE)::int AS inactive,
          COUNT(*) FILTER (WHERE s.is_active = TRUE AND sup.supervisor_id IS NULL)::int AS unassigned,
          COUNT(*) FILTER (WHERE s.is_active = TRUE AND s.program_id IS NULL)::int AS no_program
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        WHERE (s.name ILIKE $1 OR s.email ILIKE $1 OR s.student_id::text ILIKE $1 OR s.company ILIKE $1 OR s.program ILIKE $1)${scope.sql}
        `,
        [q]
      );
      const row = (await pool.query(bound.text, bound.values)).rows[0] ?? {};
      return res.json({
        counts: {
          all: Number(row.all_students) || 0,
          active: Number(row.active) || 0,
          inactive: Number(row.inactive) || 0,
          unassigned: Number(row.unassigned) || 0,
          "no-program": Number(row.no_program) || 0,
        },
      });
    } catch (error) {
      console.error("STUDENT COUNTS ERROR:", error);
      return res.status(500).json({ message: "Failed to count students." });
    }
  }
);

// scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.sql keeps their own trainees (homes.test.cjs).
app.get(
  "/api/coordinator/students",
  requireCoordinator,
  async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
      const status = req.query.status as string | undefined;
      // Optional: one term's students (its id), or "none" for those with no term.
      // Also optional: college, program, block, company, supervisor.
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });

      // How a paged list is ordered. Without paging the order is by name, as before.
      const order =
        req.query.sort === "progress"
          ? "progress ASC, name ASC, student_id ASC"
          : req.query.sort === "supervisor"
            ? "supervisor_name ASC, name ASC, student_id ASC"
            : "name ASC, student_id ASC";

      const bound = scope.bind(
        `
        SELECT
          s.id, s.student_id, s.email, s.name, s.program, s.company, s.company_id,
          (SELECT d.department_id FROM deployments d WHERE d.student_id = s.student_id AND d.end_date IS NULL) AS department_id,
          (SELECT d.status FROM deployments d WHERE d.student_id = s.student_id AND d.end_date IS NULL) AS deployment_status,
          s.supervisor_id, sup.name AS supervisor_name,
          s.required_hours, s.is_active, s.coordinator_id,
          s.term_id, term.name AS term_name,
          s.program_id, s.major_id, s.block_id,
          prog.short_code AS program_code, prog.college_id,
          major.name AS major_name,
          CASE WHEN blk.id IS NULL THEN NULL
               ELSE blkprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END AS block_name,
          COALESCE((
            SELECT SUM(a.hours) FROM attendance a
            WHERE a.student_id::text = s.student_id::text AND a.status = 'Verified'
          ), 0) AS hours_rendered,
          -- Share of the required hours verified so far, for ordering.
          CASE WHEN COALESCE(s.required_hours, 0) > 0 THEN COALESCE((
            SELECT SUM(a.hours) FROM attendance a
            WHERE a.student_id::text = s.student_id::text AND a.status = 'Verified'
          ), 0) / s.required_hours ELSE 0 END AS progress
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        LEFT JOIN terms term ON term.id = s.term_id
        LEFT JOIN programs prog ON prog.id = s.program_id
        LEFT JOIN majors major ON major.id = s.major_id
        LEFT JOIN blocks blk ON blk.id = s.block_id
        LEFT JOIN programs blkprog ON blkprog.id = blk.program_id
        WHERE (s.name ILIKE $1 OR s.email ILIKE $1 OR s.student_id::text ILIKE $1 OR s.company ILIKE $1 OR s.program ILIKE $1)
        AND ($2::text IS NULL
          OR ($2 = 'active' AND s.is_active = TRUE)
          OR ($2 = 'inactive' AND s.is_active = FALSE)
          -- Active students nobody is supervising.
          OR ($2 = 'unassigned' AND s.is_active = TRUE AND sup.supervisor_id IS NULL)
          -- Iteration 20: whose Time Record header lacks its college and formal program name.
          OR ($2 = 'no-program' AND s.is_active = TRUE AND s.program_id IS NULL))${scope.sql}
        -- By name; the student ID settles two of the same name, so the order is the same every time.
        ORDER BY s.name ASC, s.student_id ASC
        `,
        [q, status || null]
      );
      const result = await listQuery(req, { order }, bound.text, bound.values);

      return res.json({ students: result.rows, ...result.page });
    } catch (error) {
      console.error("LIST STUDENTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to list students.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/**
 * Tells everyone affected when a student is given, moved to, or taken from
 * a supervisor: the student, the new supervisor, and the previous one.
 */
async function notifySupervisorAssignment(
  studentId: string,
  studentName: string,
  previousSupervisorId: string | null,
  currentSupervisorId: string | null
): Promise<void> {
  try {
    if (currentSupervisorId) {
      const supervisor = await pool.query<{ name: string; company: string | null }>(
        `SELECT name, company FROM supervisors WHERE supervisor_id = $1`,
        [currentSupervisorId]
      );
      await createNotification({
        supervisorId: currentSupervisorId,
        title: "New intern assigned",
        message: `${studentName} has been assigned to you by the OJT coordinator.`,
        type: "info",
        entity: { type: "student", id: studentId },
      });
      await createNotification({
        studentId,
        title: "Supervisor assigned",
        message: `${supervisor.rows[0]?.name || "A supervisor"}${
          supervisor.rows[0]?.company ? ` of ${supervisor.rows[0].company}` : ""
        } is now your OJT supervisor.`,
        type: "info",
      });
    }
    if (previousSupervisorId && !sameId(previousSupervisorId, currentSupervisorId)) {
      await createNotification({
        supervisorId: previousSupervisorId,
        title: "Intern reassigned",
        message: `${studentName} is no longer assigned to you.`,
        type: "info",
      });
    }
  } catch (error) {
    // A notification failure must never undo the assignment itself.
    console.error("SUPERVISOR ASSIGNMENT NOTIFICATION ERROR:", error);
  }
}

/**
 * Why a student cannot be given this supervisor, or null when they can.
 * A supervisor outside the acting coordinator's scope is refused as one
 * that does not exist (Plan B final review I4). A deactivated supervisor is
 * refused. Either is allowed when they are already the student's supervisor
 * (so an unrelated edit does not fail).
 */
async function supervisorProblem(
  supervisorId: unknown,
  currentStudentId?: string
): Promise<string | null> {
  const id = cleanId(supervisorId);
  if (!id) return null;
  if (currentStudentId) {
    const current = await pool.query(
      `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
      [currentStudentId, id]
    );
    if (current.rows.length > 0) return null;
  }
  const result = await pool.query<{ is_active: boolean }>(
    `SELECT is_active FROM supervisors WHERE supervisor_id = $1`,
    [id]
  );
  if (result.rows.length === 0 || !(await supervisorInScope(pool, currentScope(), id))) {
    return "Selected supervisor does not exist.";
  }
  if (result.rows[0].is_active) return null;
  return "That supervisor's account is deactivated. Choose an active supervisor.";
}

/**
 * Why a coordinator may not place a trainee here, or null: the trainee must
 * land inside their grant (auth/scope.ts placementInScope), checked before
 * anything is written. A program outside is answered as one that does not
 * exist, the words resolvePlacement uses (Plan B final review I4).
 */
async function placementProblem(
  campusId: number | null | undefined,
  placement: { program_id: number | null; block_id: number | null }
): Promise<string | null> {
  if (await placementInScope(pool, currentScope(), { campusId, programId: placement.program_id, blockId: placement.block_id })) return null;
  return placement.program_id === null ? "Choose one of your programs." : "That program does not exist.";
}

app.post(
  "/api/coordinator/students",
  requireCoordinator,
  async (req, res) => {
    try {
      const {
        email,
        password,
        name,
        program,
        company,
        required_hours,
      } = req.body;
      // Ids are saved trimmed, so every comparison can be a plain one.
      const student_id = cleanId(req.body?.student_id);
      const supervisor_id = cleanId(req.body?.supervisor_id);

      if (!student_id || !email || !password || !name) {
        return res.status(400).json({
          message: "student_id, email, password, and name are required.",
        });
      }

      const policyError = passwordPolicyError(password);
      if (policyError) {
        return res.status(400).json({ message: `Starting password: ${policyError}` });
      }

      const supervisorIssue = await supervisorProblem(supervisor_id);
      if (supervisorIssue) {
        return res.status(400).json({ message: supervisorIssue });
      }
      const hoursIssue = requiredHoursProblem(required_hours);
      if (hoursIssue) {
        return res.status(400).json({ message: hoursIssue });
      }
      // The pickers send ids; an older form sends only the program as text.
      // The student is on a campus of the acting coordinator's grants (services/campuses.ts).
      const campusId = await campusForCreate(pool, currentScope(), req.body?.campus_id);
      const catalogue = await loadCatalogue(pool, campusId);
      const placement = resolvePlacement(catalogue, {
        program_id: req.body.program_id,
        major_id: req.body.major_id,
        block_id: req.body.block_id,
        program: typeof program === "string" ? program : "",
      });
      if ("problem" in placement) {
        return res.status(400).json({ message: placement.problem });
      }
      const outsideGrant = (await placementProblem(campusId, placement)) ?? (await typedCompanyProblem(pool, currentScope(), company));
      if (outsideGrant) return res.status(400).json({ message: outsideGrant });

      const hashed = await hashPassword(password);

      // The coordinator chose this password, so the student must replace it.
      // Plan B Task 8: the placement is a deployment (services/placementService.ts):
      // only at an approved company with a free slot, as in Phase 1.3.
      const actor = { id: String((req as AuthedRequest).auth?.id ?? "") };
      const created = await inTransaction(pool, async (db) => {
        await db.query(
          `
          INSERT INTO students
            (student_id, email, password, name, program, required_hours, is_active, coordinator_id, must_change_password,
             program_id, major_id, block_id, campus_id)
          VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, TRUE, $8, $9, $10, $11)
          `,
          [
            student_id,
            email,
            hashed,
            name,
            placement.program_text,
            // Given hours win, then the program's (migration 077), then 180.
            requiredHoursFor(catalogue, required_hours, placement.program_id),
            (req as AuthedRequest).auth?.id || null,
            placement.program_id,
            placement.major_id,
            placement.block_id,
            campusId,
          ]
        );
        await applyPlacement(db, {
          studentId: student_id,
          company: typeof company === "string" ? company : null,
          supervisorId: supervisor_id || null,
          visibleTo: currentScope(),
          actor,
        });
        return (
          await db.query(
            `SELECT id, student_id, email, name, program, company, supervisor_id, required_hours, is_active,
                    program_id, major_id, block_id
             FROM students WHERE student_id = $1`,
            [student_id]
          )
        ).rows[0];
      });

      await createNotification({
        studentId: String(student_id),
        title: "Welcome to INTERNet",
        message: `Your OJT account has been created. You can now log in as ${email}.`,
        type: "info",
      });

      if (supervisor_id) {
        await notifySupervisorAssignment(String(student_id), name, null, String(supervisor_id));
      }

      return res.status(201).json({
        message: "Student account created.",
        student: created,
      });
    } catch (error: any) {
      if (error instanceof PlacementError) return res.status(error.status).json({ code: error.code, message: error.message });
      // A campus the request may not use (campusForCreate): the global handler answers it.
      if (error?.expose === true) throw error;
      console.error("CREATE STUDENT ERROR:", error);

      if (error?.code === "23505") {
        return res.status(409).json({
          message: "A student with that ID or email already exists.",
        });
      }

      return res.status(500).json({
        message: "Failed to create student.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.put(
  "/api/coordinator/students/:studentId",
  requireCoordinator,
  async (req, res) => {
    try {
      const { studentId } = req.params;

      const {
        name,
        email,
        program,
        company,
        supervisor_id,
        required_hours,
      } = req.body;

      const supervisorIssue = await supervisorProblem(supervisor_id, String(studentId));
      if (supervisorIssue) {
        return res.status(400).json({ message: supervisorIssue });
      }
      const hoursIssue = requiredHoursProblem(required_hours);
      if (hoursIssue) {
        return res.status(400).json({ message: hoursIssue });
      }

      const before = await pool.query<{ supervisor_id: string | null; required_hours: number }>(
        `SELECT supervisor_id, required_hours FROM students WHERE student_id = $1`,
        [studentId]
      );

      // A field named in the request is saved as sent, so an optional field
      // can be cleared; a field left out of the request keeps its value.
      const sent = (field: string) =>
        Object.prototype.hasOwnProperty.call(req.body ?? {}, field);

      // The pickers: when any of the three ids is sent, the student's place
      // is worked out again from them (and from the program text, for an
      // older row with no program chosen). An edit that sends none of them
      // leaves the program, major and block links as they are.
      const placing = sent("program_id") || sent("major_id") || sent("block_id");
      // Looked up in the student's own campus.
      const studentCampus = placing
        ? (await pool.query<{ campus_id: number }>(`SELECT campus_id FROM students WHERE student_id = $1`, [String(studentId)])).rows[0]?.campus_id
        : undefined;
      const placement = placing
        ? resolvePlacement(await loadCatalogue(pool, studentCampus), {
            program_id: req.body.program_id,
            major_id: req.body.major_id,
            block_id: req.body.block_id,
            program: typeof program === "string" ? program : "",
          })
        : null;
      if (placement && "problem" in placement) {
        return res.status(400).json({ message: placement.problem });
      }
      if (placement) {
        const outsideGrant = await placementProblem(studentCampus, placement);
        if (outsideGrant) return res.status(400).json({ message: outsideGrant });
      }
      if (sent("company")) {
        const companyIssue = await typedCompanyProblem(pool, currentScope(), company);
        if (companyIssue) return res.status(400).json({ message: companyIssue });
      }

      // Plan B Task 8: the department where the trainee is placed (PR-042), one of the company's.
      const departmentSent = sent("department_id");
      const departmentRaw = req.body?.department_id;
      if (departmentSent && departmentRaw !== null && departmentRaw !== "" && !/^\d{1,9}$/.test(String(departmentRaw))) {
        return res.status(400).json({ message: "Choose a department from the list." });
      }
      const departmentId = !departmentSent ? undefined : departmentRaw === null || departmentRaw === "" ? null : Number(departmentRaw);

      // The placement (company, supervisor, department) is the deployment's
      // (services/placementService.ts); everything else is written here.
      const actor = { id: String((req as AuthedRequest).auth?.id ?? "") };
      const updated = await inTransaction(pool, async (db) => {
        const saved = await db.query(
          `
          UPDATE students SET
            name = COALESCE($1, name),
            email = COALESCE($2, email),
            program = CASE WHEN $5::boolean THEN $3::text ELSE program END,
            required_hours = COALESCE($4, required_hours),
            program_id = CASE WHEN $7::boolean THEN $8::int ELSE program_id END,
            major_id = CASE WHEN $7::boolean THEN $9::int ELSE major_id END,
            block_id = CASE WHEN $7::boolean THEN $10::int ELSE block_id END
          WHERE student_id = $6
          RETURNING student_id
          `,
          [
            name || null,
            email || null,
            // A chosen program's name is the text that is displayed.
            placement ? placement.program_text : program || null,
            wholeHours(required_hours),
            sent("program") || placing,
            studentId,
            placing,
            placement?.program_id ?? null,
            placement?.major_id ?? null,
            placement?.block_id ?? null,
          ]
        );
        if (saved.rows.length === 0) return null;
        await applyPlacement(db, {
          studentId: String(studentId),
          // A field left out of the request keeps its value.
          company: sent("company") ? (typeof company === "string" ? company : null) : undefined,
          // Only reassign (or unassign) when the request names a supervisor field.
          supervisorId: sent("supervisor_id") ? cleanId(supervisor_id) || null : undefined,
          departmentId,
          visibleTo: currentScope(),
          actor,
        });
        return (
          await db.query(
            `SELECT id, student_id, email, name, program, company, supervisor_id, required_hours, is_active,
                    program_id, major_id, block_id
             FROM students WHERE student_id = $1`,
            [studentId]
          )
        ).rows[0];
      });

      if (!updated) {
        return res.status(404).json({ message: "Student not found." });
      }

      const previousHours = Number(before.rows[0]?.required_hours);
      const currentHours = Number(updated.required_hours);
      if (previousHours !== currentHours) {
        await createNotification({
          studentId: String(updated.student_id),
          title: "Required hours changed",
          message: `Your required OJT hours were changed from ${previousHours} to ${currentHours} by the OJT coordinator.`,
          type: "info",
        }).catch((error) => console.error("REQUIRED HOURS NOTIFICATION ERROR:", error));
      }

      const previousSupervisor = before.rows[0]?.supervisor_id ?? null;
      const currentSupervisor = updated.supervisor_id ?? null;
      if (cleanId(previousSupervisor) !== cleanId(currentSupervisor)) {
        await notifySupervisorAssignment(
          String(updated.student_id),
          updated.name,
          previousSupervisor,
          currentSupervisor
        );
      }

      // Changing the requirement can complete, or un-complete, the student.
      await syncCompletion(String(updated.student_id));

      return res.json({
        message: "Student updated.",
        student: updated,
      });
    } catch (error) {
      if (error instanceof PlacementError) return res.status(error.status).json({ code: error.code, message: error.message });
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({
          message: "That email address is already used by another student.",
        });
      }
      console.error("UPDATE STUDENT ERROR:", error);
      return res.status(500).json({
        message: "Failed to update student.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.patch(
  "/api/coordinator/students/:studentId/status",
  requireCoordinator,
  async (req, res) => {
    try {
      const { studentId } = req.params;
      const { is_active } = req.body;

      const result = await pool.query(
        `
        UPDATE students SET is_active = $1
        WHERE student_id = $2
        RETURNING student_id, name, is_active, supervisor_id
        `,
        [Boolean(is_active), studentId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }
      if (!is_active) await cutOffAccount("student", String(result.rows[0].student_id));

      if (result.rows[0].supervisor_id) {
        await createNotification({
          supervisorId: String(result.rows[0].supervisor_id),
          title: is_active ? "Intern account reactivated" : "Intern account deactivated",
          message: is_active
            ? `${result.rows[0].name}'s account is active again. Their records are back in your lists.`
            : `${result.rows[0].name}'s account was deactivated by the OJT coordinator. Their records no longer appear in your lists.`,
          type: "info",
        }).catch((error) => console.error("STUDENT STATUS NOTIFICATION ERROR:", error));
      }
      if (is_active) {
        await createNotification({
          studentId: String(result.rows[0].student_id),
          title: "Account reactivated",
          message: "Your OJT account is active again. Your records were kept while it was off.",
          type: "info",
        }).catch((error) => console.error("STUDENT STATUS NOTIFICATION ERROR:", error));
      }

      return res.json({
        message: `Student ${is_active ? "activated" : "deactivated"}.`,
        student: result.rows[0],
      });
    } catch (error) {
      console.error("TOGGLE STUDENT STATUS ERROR:", error);
      return res.status(500).json({
        message: "Failed to update student status.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| USER MANAGEMENT — SUPERVISORS (Coordinator only)
|--------------------------------------------------------------------------
*/

app.get(
  "/api/coordinator/supervisors",
  requireCoordinator,
  async (req, res) => {
    try {
      const q = typeof req.query.q === "string" ? `%${req.query.q}%` : "%";
      // Plan B Task 4: only the supervisors inside the coordinator's scope
      // (auth/scope.ts supervisorScopeSql), counting only their interns in it.
      const scope = currentScope();
      const supervisorsInScope = supervisorScopeSql(scope, "sup", 1);
      const internsInScope = traineeScopeSql(scope, "s", 1 + supervisorsInScope.values.length);

      const result = await listQuery(req, { order: "name ASC, supervisor_id ASC" },
        `
        SELECT
          sup.id, sup.supervisor_id, sup.email, sup.name, sup.company,
          supervisor_department_name(sup) AS department, sup.is_active,
          (SELECT COUNT(*) FROM students s
            WHERE ${sqlSameId("s.supervisor_id", "sup.supervisor_id")}
              AND s.is_active = TRUE AND ${internsInScope.sql}
          ) AS intern_count
        FROM supervisors sup
        WHERE (sup.name ILIKE $1 OR sup.email ILIKE $1 OR sup.company ILIKE $1 OR supervisor_department_name(sup) ILIKE $1)
          AND ${supervisorsInScope.sql}
        ORDER BY sup.name ASC
        `,
        [q, ...supervisorsInScope.values, ...internsInScope.values]
      );

      return res.json({ supervisors: result.rows, ...result.page });
    } catch (error) {
      console.error("LIST SUPERVISORS ERROR:", error);
      return res.status(500).json({
        message: "Failed to list supervisors.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/coordinator/search",
  requireCoordinator,
  async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";

    if (query.length > 100) {
      return res.status(400).json({
        message: "Search query must be 100 characters or fewer.",
      });
    }

    if (query.length < 2) {
      return res.json({ results: [] });
    }

    try {
      const pattern = `%${query}%`;
      // Phase 1.6: a scoped coordinator finds only their students and their concerns.
      const studentsInScope = scopeCondition("student_id", 1);
      const concernsInScope = concernScopeCondition("c", 1);
      const supervisorsInScope = supervisorScopeSql(currentScope(), "sup", 1);
      const [students, supervisors, complaints] = await Promise.all([
        pool.query(
          `SELECT student_id, name, company, program
           FROM students
           WHERE (name ILIKE $1
             OR email ILIKE $1
             OR student_id::text ILIKE $1
             OR company ILIKE $1
             OR program ILIKE $1)${studentsInScope.sql}
           ORDER BY name ASC
           LIMIT 5`,
          [pattern, ...studentsInScope.values]
        ),
        pool.query(
          `SELECT supervisor_id, name, company, supervisor_department_name(sup) AS department
           FROM supervisors sup
           WHERE (name ILIKE $1
             OR email ILIKE $1
             OR supervisor_id::text ILIKE $1
             OR company ILIKE $1
             OR supervisor_department_name(sup) ILIKE $1)
             AND ${supervisorsInScope.sql}
           ORDER BY name ASC
           LIMIT 5`,
          [pattern, ...supervisorsInScope.values]
        ),
        pool.query(
          `SELECT id, category, description, reported_student_name,
                  company_name, status, created_at
           FROM complaints c
           WHERE (category ILIKE $1
             OR description ILIKE $1
             OR student_id::text ILIKE $1
             OR reported_student_name ILIKE $1
             OR company_name ILIKE $1
             OR supervisor_name ILIKE $1
             OR created_at::text ILIKE $1)
             ${concernsInScope.sql}
           ORDER BY created_at DESC
           LIMIT 5`,
          [pattern, ...concernsInScope.values]
        ),
      ]);
      const destination = `?q=${encodeURIComponent(query)}`;
      const results = [
        ...students.rows.map((row) => ({
          type: "student",
          id: String(row.student_id),
          title: row.name,
          detail: `${row.student_id} · ${row.company || row.program || "Student"}`,
          href: `/coordinator/students${destination}`,
        })),
        ...supervisors.rows.map((row) => ({
          type: "supervisor",
          id: String(row.supervisor_id),
          title: row.name,
          detail: `${row.company || row.department || "Supervisor"} · ${row.supervisor_id}`,
          href: `/coordinator/supervisors${destination}`,
        })),
        ...complaints.rows.map((row) => ({
          type: "complaint",
          id: String(row.id),
          title: row.category || "Concern",
          detail: `${row.status} · ${row.reported_student_name || row.company_name || row.description}`,
          href: `/coordinator/complaints${destination}`,
        })),
      ];

      return res.json({ results });
    } catch (error) {
      console.error("COORDINATOR SEARCH ERROR:", error);
      return res.status(500).json({
        message: "Failed to search coordinator records.",
      });
    }
  }
);

app.post(
  "/api/coordinator/supervisors",
  requireCoordinator,
  async (req, res) => {
    try {
      const { email, password, name, company, department } = req.body;
      const supervisor_id = cleanId(req.body?.supervisor_id);

      if (!supervisor_id || !email || !password || !name) {
        return res.status(400).json({
          message:
            "supervisor_id, email, password, and name are required.",
        });
      }

      const policyError = passwordPolicyError(password);
      if (policyError) {
        return res.status(400).json({ message: `Starting password: ${policyError}` });
      }

      const hashed = await hashPassword(password);

      // Plan B Task 7: the department is one of the supervisor's own company's
      // (a name from an old client is matched, else "Unassigned"); never made here.
      const newCompanyId = await companyIdByName(pool, company);
      const departmentId = await placeSupervisor(pool, newCompanyId, { id: req.body?.department_id, name: department });
      // No such company yet: the typed text is kept until it exists.
      const held = holdingText(newCompanyId, department);

      // The coordinator chose this password, so the supervisor must replace it.
      const result = await pool.query(
        `
        INSERT INTO supervisors
          (supervisor_id, email, password, name, company, department_id, legacy_department, is_active, must_change_password)
        VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, TRUE)
        RETURNING id, supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
        `,
        [
          supervisor_id,
          email,
          hashed,
          name,
          company || null,
          departmentId,
          held,
        ]
      );

      return res.status(201).json({
        message: "Supervisor account created.",
        supervisor: result.rows[0],
      });
    } catch (error: any) {
      if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
      console.error("CREATE SUPERVISOR ERROR:", error);

      if (error?.code === "23505") {
        return res.status(409).json({
          message: "A supervisor with that ID or email already exists.",
        });
      }

      return res.status(500).json({
        message: "Failed to create supervisor.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.put(
  "/api/coordinator/supervisors/:supervisorId",
  requireCoordinator,
  async (req, res) => {
    try {
      const { supervisorId } = req.params;
      const { name, email, company, department } = req.body;
      // A field named in the request is saved as sent, so it can be cleared.
      const sent = (field: string) =>
        Object.prototype.hasOwnProperty.call(req.body ?? {}, field);

      // Plan B Task 7: a department is one of the supervisor's own company's.
      // The company is the one named now, or the one they have; a name from an
      // old client is matched (case aside), else "Unassigned".
      const placing = sent("department") || sent("department_id");
      let departmentId: number | null = null;
      let held: string | null = null;
      let holding = false;
      if (placing) {
        const current = (await pool.query<{ company_id: number | null; department_id: number | null }>(`SELECT company_id, department_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId])).rows[0];
        const companyId = sent("company") ? await companyIdByName(pool, company) : current?.company_id ?? null;
        departmentId = await placeSupervisor(pool, companyId, { id: req.body?.department_id, name: department, currentId: current?.department_id ?? null });
        // No company on file: the typed text is kept as holding text.
        holding = companyId === null;
        held = holdingText(companyId, department);
      }

      const result = await pool.query(
        `
        UPDATE supervisors SET
          name = COALESCE($1, name),
          email = COALESCE($2, email),
          company = CASE WHEN $6::boolean THEN $3::text ELSE company END,
          department_id = CASE WHEN $7::boolean THEN $4::int ELSE department_id END,
          legacy_department = CASE WHEN $9::boolean THEN $8::text ELSE legacy_department END
        WHERE supervisor_id = $5
        RETURNING id, supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
        `,
        [
          name || null,
          email || null,
          company || null,
          departmentId,
          supervisorId,
          sent("company"),
          placing,
          held,
          holding,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Supervisor not found." });
      }

      return res.json({
        message: "Supervisor updated.",
        supervisor: result.rows[0],
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({
          message: "That email address is already used by another supervisor.",
        });
      }
      if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
      console.error("UPDATE SUPERVISOR ERROR:", error);
      return res.status(500).json({
        message: "Failed to update supervisor.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.patch(
  "/api/coordinator/supervisors/:supervisorId/status",
  requireCoordinator,
  async (req, res) => {
    try {
      const { supervisorId } = req.params;
      const { is_active } = req.body;

      if (!is_active) {
        const assigned = await pool.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM students
           WHERE supervisor_id = $1 AND is_active = TRUE`,
          [supervisorId]
        );
        const interns = Number(assigned.rows[0]?.count || 0);
        if (interns > 0) {
          return res.status(409).json({
            message: `This supervisor still has ${interns} active ${
              interns === 1 ? "intern" : "interns"
            }. Assign ${interns === 1 ? "that intern" : "them"} to another supervisor first, so their work is not left without a reviewer.`,
          });
        }
      }

      const result = await pool.query(
        `
        UPDATE supervisors SET is_active = $1
        WHERE supervisor_id = $2
        RETURNING supervisor_id, name, is_active
        `,
        [Boolean(is_active), supervisorId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Supervisor not found." });
      }
      if (!is_active) await cutOffAccount("supervisor", String(result.rows[0].supervisor_id));

      return res.json({
        message: `Supervisor ${is_active ? "activated" : "deactivated"}.`,
        supervisor: result.rows[0],
      });
    } catch (error) {
      console.error("TOGGLE SUPERVISOR STATUS ERROR:", error);
      return res.status(500).json({
        message: "Failed to update supervisor status.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| COORDINATOR DASHBOARD
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| ATTENDANCE DISCREPANCY RULES (Feature 4: flagged discrepancies)
|--------------------------------------------------------------------------
|
| A log is flagged when any of these is true:
|  - Rejected:        the supervisor rejected the log.
|  - Missing time-out: the log is from an earlier day and was never closed.
|  - Stale pending:   the log has waited more than STALE_PENDING_DAYS days
|                     for supervisor verification.
|
*/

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

app.get(
  "/api/coordinator/discrepancies",
  requireCoordinator,
  async (req, res) => {
    try {
      const studentId =
        typeof req.query.student_id === "string" && req.query.student_id.trim()
          ? req.query.student_id.trim()
          : null;
      // Phase 1.6: a scoped coordinator sees only their students' flagged logs.
      const inScope = scopeCondition("a.student_id", 1);
      const result = await listQuery(req, { order: "date DESC, id DESC", search: ["student_name", "student_id", "company", "supervisor_name"], status: "status", date: "date" },
        `
        SELECT
          a.id,
          a.student_id,
          s.name AS student_name,
          s.company,
          sup.name AS supervisor_name,
          TO_CHAR(a.date, 'YYYY-MM-DD') AS date,
          a.time_in,
          a.break_time,
          a.break_end_time,
          a.time_out,
          a.hours,
          a.note,
          a.status,
          a.image_url,
          a.review_notes,
          a.correction_note,
          (a.offline_time_in_request IS NOT NULL) AS offline_time_in,
          a.offline_attestation,
          ARRAY_REMOVE(ARRAY[
            CASE WHEN ${openRejectionCondition("a")} THEN 'Rejected by supervisor' END,
            CASE WHEN ${missingTimeoutCondition("a")} THEN 'No time-out recorded' END,
            CASE WHEN ${stalePendingCondition("a")}
              THEN 'Unverified for more than ${STALE_PENDING_DAYS} days' END
          ], NULL) AS reasons
        FROM attendance a
        INNER JOIN students s ON s.student_id = a.student_id
        LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
        WHERE ${flaggedLogCondition("a")}
          AND s.is_active = TRUE
          AND ($1::text IS NULL OR a.student_id = $1)${inScope.sql}
        ORDER BY a.date DESC, a.id DESC
        `,
        [studentId, ...inScope.values]
      );
      return res.json({ discrepancies: result.rows, ...result.page });
    } catch (error) {
      console.error("COORDINATOR DISCREPANCIES ERROR:", error);
      return res.status(500).json({ message: "Failed to load flagged logs." });
    }
  }
);

/*
|--------------------------------------------------------------------------
| ONE TERM'S STUDENTS
|--------------------------------------------------------------------------
|
| The dashboard and Analytics count every active student unless the
| request names a term: its id, or "none" for students with no term. The
| value is checked to be exactly one of those before it is put into the
| SQL, so the pieces below never carry anything the caller typed.
|
|   sql        added to a condition on the students alias `s`
|   plain      the same, for a query on `students` with no alias
|   query      runs a query that uses them, binding the filter values
|   ofStudent  for a table with only a student_id column: "<column> is one
|              of this term's students"
|
*/

type StudentScope = {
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

app.get(
  "/api/coordinator/dashboard",
  requireCoordinator,
  async (req, res) => {
    try {
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });

      const [
        studentCount,
        supervisorCount,
        pendingAttendance,
        flagged,
        pendingComplaints,
        taskStats,
        hoursStats,
        todayStats,
        hoursTrend,
      ] = await Promise.all([
        scope.query(
          `SELECT COUNT(*) FILTER (WHERE is_active) AS active, COUNT(*) AS total FROM students WHERE TRUE${scope.plain}`
        ),
        // Plan B Task 10: the supervisors inside the reader's scope (auth/scope.ts), not every campus's.
        (() => {
          const supervisorsInScope = supervisorScopeSql(currentScope(), "sup", 0);
          return pool.query(
            `SELECT COUNT(*) FILTER (WHERE sup.is_active) AS active, COUNT(*) AS total FROM supervisors sup WHERE ${supervisorsInScope.sql}`,
            supervisorsInScope.values
          );
        })(),
        scope.query(
          `SELECT COUNT(*) AS count FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE a.status = 'Pending'`
        ),
        scope.query(
          `SELECT COUNT(*) AS count FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE ${flaggedLogCondition("a")}`
        ),
        // The concerns about the reader's own trainees, as the Concerns page lists them.
        scope.query(
          `SELECT COUNT(*) AS count FROM complaints c WHERE c.status = 'Pending' AND ${concernInScope(scope.filters, "c")}`
        ),
        scope.query(
          `
          SELECT
            COUNT(*) FILTER (WHERE status = 'Submitted') AS awaiting_review,
            COUNT(*) FILTER (WHERE status = 'Reviewed') AS completed,
            COUNT(*) AS total
          FROM tasks t
          JOIN students s ON s.student_id = t.student_id AND s.is_active = TRUE${scope.sql}
          `
        ),
        scope.query(
          `SELECT COALESCE(SUM(a.hours), 0) AS total_hours FROM attendance a
           JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
           WHERE a.status = 'Verified'`
        ),
        // Today at a glance: who has timed in, who is still on the clock,
        // who filed an absence, and the hours verified over the past week.
        scope.query(
          `
          SELECT
            (SELECT COUNT(DISTINCT a.student_id) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.date = CURRENT_DATE) AS timed_in,
            (SELECT COUNT(*) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.date = CURRENT_DATE AND a.time_out IS NULL) AS on_the_clock,
            (SELECT COUNT(*) FROM absences b
              JOIN students s ON s.student_id = b.student_id AND s.is_active = TRUE${scope.sql}
              WHERE b.date = CURRENT_DATE) AS absent,
            (SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
              JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
              WHERE a.status = 'Verified' AND a.date > CURRENT_DATE - 7) AS week_hours
          `
        ),
        // Verified hours for each of the last 14 days, quiet days included.
        scope.query(
          `
          SELECT
            TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(a.id) AS logs
          FROM generate_series(CURRENT_DATE - 13, CURRENT_DATE, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY d.day
          ORDER BY d.day
          `
        ),
      ]);

      return res.json({
        today: {
          timedIn: Number(todayStats.rows[0].timed_in),
          onTheClock: Number(todayStats.rows[0].on_the_clock),
          absent: Number(todayStats.rows[0].absent),
        },
        weekHours: Number(todayStats.rows[0].week_hours),
        hoursTrend: hoursTrend.rows.map((row) => ({
          day: row.day,
          hours: Number(row.hours),
          logs: Number(row.logs),
        })),
        students: {
          active: Number(studentCount.rows[0].active),
          total: Number(studentCount.rows[0].total),
        },
        supervisors: {
          active: Number(supervisorCount.rows[0].active),
          total: Number(supervisorCount.rows[0].total),
        },
        pendingAttendance: Number(pendingAttendance.rows[0].count),
        flaggedAttendance: Number(flagged.rows[0].count),
        pendingComplaints: Number(pendingComplaints.rows[0].count),
        tasks: {
          awaitingReview: Number(taskStats.rows[0].awaiting_review),
          completed: Number(taskStats.rows[0].completed),
          total: Number(taskStats.rows[0].total),
        },
        totalHoursLogged: Number(hoursStats.rows[0].total_hours),
      });
    } catch (error) {
      console.error("COORDINATOR DASHBOARD ERROR:", error);
      return res.status(500).json({
        message: "Failed to load coordinator dashboard.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| COORDINATOR MONITORING (per-student progress + flagged logs)
|--------------------------------------------------------------------------
*/

// scope: studentScope() reads the reader's scope into the filters; scope.sql keeps their own trainees, scopeCondition their concerns (homes.test.cjs).
app.get(
  "/api/coordinator/monitoring",
  requireCoordinator,
  async (req, res) => {
    try {
      // Optional date range. Without it the answer is exactly what it has
      // always been. With it, each student also gets the verified hours and
      // the number of logs dated inside the range; overall progress and the
      // attention counts stay whole, because a requirement is met over the
      // whole placement and a problem does not go away by narrowing dates.
      const isDate = (value: unknown): value is string =>
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
      const from = req.query.from === undefined || req.query.from === "" ? null : req.query.from;
      const to = req.query.to === undefined || req.query.to === "" ? null : req.query.to;
      if ((from !== null && !isDate(from)) || (to !== null && !isDate(to))) {
        return res.status(400).json({ message: "Dates must be written as YYYY-MM-DD." });
      }
      if (from !== null && to !== null && from > to) {
        return res.status(400).json({ message: "The start date must not be after the end date." });
      }
      const hasPeriod = from !== null || to !== null;

      // Optional: which students (term, college, program, block, company, supervisor).
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });

      // Attendance and task aggregates are computed in separate LATERAL
      // subqueries. Joining both tables in one GROUP BY multiplies rows
      // (each log x each task) and inflated hours and counts.
      const result = await scope.query(
        `
        SELECT
          s.student_id, s.name, s.program, s.company, s.required_hours,
          s.completed_at,
          sup.name AS supervisor_name,
          prog.short_code AS program_code,
          CASE WHEN blk.id IS NULL THEN NULL
               ELSE blkprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END AS block_name,
          att.hours_rendered,
          att.pending_logs,
          att.rejected_logs,
          att.missing_timeout_logs,
          att.stale_pending_logs,
          att.flagged_logs,
          att.last_log_date,
          att.period_hours,
          att.period_logs,
          tk.active_tasks,
          tk.tasks_awaiting_review,
          tk.overdue_tasks
        FROM students s
        LEFT JOIN supervisors sup
          ON ${sqlSameId("sup.supervisor_id", "s.supervisor_id")}
        LEFT JOIN programs prog ON prog.id = s.program_id
        LEFT JOIN blocks blk ON blk.id = s.block_id
        LEFT JOIN programs blkprog ON blkprog.id = blk.program_id
        LEFT JOIN LATERAL (
          SELECT
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours_rendered,
            COUNT(*) FILTER (WHERE a.status = 'Pending') AS pending_logs,
            COUNT(*) FILTER (WHERE ${openRejectionCondition("a")}) AS rejected_logs,
            COUNT(*) FILTER (WHERE ${missingTimeoutCondition("a")}) AS missing_timeout_logs,
            COUNT(*) FILTER (WHERE ${stalePendingCondition("a")}) AS stale_pending_logs,
            COUNT(*) FILTER (WHERE ${flaggedLogCondition("a")}) AS flagged_logs,
            TO_CHAR(MAX(a.date), 'YYYY-MM-DD') AS last_log_date,
            COALESCE(SUM(a.hours) FILTER (
              WHERE a.status = 'Verified'
                AND ($1::date IS NULL OR a.date >= $1::date)
                AND ($2::date IS NULL OR a.date <= $2::date)
            ), 0) AS period_hours,
            COUNT(*) FILTER (
              WHERE ($1::date IS NULL OR a.date >= $1::date)
                AND ($2::date IS NULL OR a.date <= $2::date)
            ) AS period_logs
          FROM attendance a
          WHERE ${sqlSameId("a.student_id", "s.student_id")}
        ) att ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) FILTER (WHERE t.status IN ('Pending', 'In Progress')) AS active_tasks,
            COUNT(*) FILTER (WHERE t.status = 'Submitted') AS tasks_awaiting_review,
            COUNT(*) FILTER (
              WHERE t.status IN ('Pending', 'In Progress') AND t.due_date < CURRENT_DATE
            ) AS overdue_tasks
          FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND ${released("t.")}
        ) tk ON TRUE
        WHERE s.is_active = TRUE${scope.sql}
        ORDER BY s.name ASC
        `,
        [from, to]
      );

      const students = result.rows.map(({ period_hours, period_logs, ...row }) => ({
        ...row,
        ...(hasPeriod
          ? { period_hours: Number(period_hours), period_logs: Number(period_logs) }
          : {}),
        hours_rendered: Number(row.hours_rendered),
        pending_logs: Number(row.pending_logs),
        rejected_logs: Number(row.rejected_logs),
        missing_timeout_logs: Number(row.missing_timeout_logs),
        stale_pending_logs: Number(row.stale_pending_logs),
        flagged_logs: Number(row.flagged_logs),
        active_tasks: Number(row.active_tasks),
        tasks_awaiting_review: Number(row.tasks_awaiting_review),
        overdue_tasks: Number(row.overdue_tasks),
        completion: row.required_hours
          ? Math.min(
              100,
              Math.round(
                (Number(row.hours_rendered) / Number(row.required_hours)) *
                  100
              )
            )
          : 0,
      }));

      return res.json(hasPeriod ? { students, period: { from, to } } : { students });
    } catch (error) {
      console.error("COORDINATOR MONITORING ERROR:", error);
      return res.status(500).json({
        message: "Failed to load monitoring data.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| COORDINATOR COMPLAINT OVERSIGHT
|--------------------------------------------------------------------------
*/

/*
| How many concerns each status tile of the Concerns page would show
| (system pass), for the same search as the list, in one query.
*/
app.get(
  "/api/coordinator/complaints/counts",
  requireCoordinator,
  async (req, res) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (query.length > 100) return res.status(400).json({ message: "Search query must be 100 characters or fewer." });
      // Phase 1.6: a scoped coordinator counts only their concerns (auth/scope.ts concernScopeSql: about their students, or naming none, filed by a supervisor they see).
      const inScope = concernScopeCondition("c", 1);
      const result = await pool.query<{ status: string; count: number }>(
        `
        SELECT c.status, COUNT(*)::int AS count
        FROM complaints c
        LEFT JOIN students s ON s.student_id::text = c.student_id::text
        LEFT JOIN supervisors sup ON sup.supervisor_id::text = c.filed_by_supervisor_id::text
        WHERE ($1::text IS NULL
            OR c.id::text ILIKE $1
            OR c.student_id::text ILIKE $1
            OR c.category ILIKE $1
            OR c.description ILIKE $1
            OR COALESCE(c.reported_student_name, '') ILIKE $1
            OR COALESCE(c.company_name, '') ILIKE $1
            OR COALESCE(c.supervisor_name, '') ILIKE $1
            OR COALESCE(s.name, sup.name, '') ILIKE $1
            OR c.created_at::text ILIKE $1)
          ${inScope.sql}
        GROUP BY c.status
        `,
        [query ? `%${query}%` : null, ...inScope.values]
      );
      const counts: Record<string, number> = { all: 0, Pending: 0, "In Review": 0, Resolved: 0, Dismissed: 0 };
      for (const row of result.rows) {
        counts[row.status] = (counts[row.status] ?? 0) + row.count;
        counts.all += row.count;
      }
      return res.json({ counts });
    } catch (error) {
      console.error("COMPLAINT COUNTS ERROR:", error);
      return res.status(500).json({ message: "Failed to count concerns." });
    }
  }
);

app.get(
  "/api/coordinator/complaints",
  requireCoordinator,
  async (req, res) => {
    try {
      const status = req.query.status as string | undefined;
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";

      if (query.length > 100) {
        return res.status(400).json({
          message: "Search query must be 100 characters or fewer.",
        });
      }

      // Phase 1.6: a scoped coordinator sees only their concerns (auth/scope.ts concernScopeSql: about their students, or naming none, filed by a supervisor they see).
      const inScope = concernScopeCondition("c", 2);
      const result = await listQuery(req, { order: "created_at DESC, id DESC", date: "created_at" },
        `
        SELECT
          c.id, c.student_id, c.filed_by_supervisor_id,
          COALESCE(s.name, sup.name) AS filed_by_name,
          CASE WHEN c.filed_by_supervisor_id IS NOT NULL THEN 'supervisor' ELSE 'student' END AS filed_by_role,
          c.report_type, c.reported_student_name, c.reported_student_id, c.reported_program_section,
          c.supervisor_name, c.company_name, c.category, c.description,
          c.evidence_url, c.status, c.resolved_by, c.resolution_notes,
          c.resolved_at, c.created_at, c.updated_at
        FROM complaints c
        LEFT JOIN students s ON s.student_id::text = c.student_id::text
        LEFT JOIN supervisors sup ON sup.supervisor_id::text = c.filed_by_supervisor_id::text
        WHERE ($1::text IS NULL OR c.status = $1)
          AND ($2::text IS NULL
            OR c.id::text ILIKE $2
            OR c.student_id::text ILIKE $2
            OR c.category ILIKE $2
            OR c.description ILIKE $2
            OR COALESCE(c.reported_student_name, '') ILIKE $2
            OR COALESCE(c.company_name, '') ILIKE $2
            OR COALESCE(c.supervisor_name, '') ILIKE $2
            OR COALESCE(s.name, sup.name, '') ILIKE $2
            OR c.created_at::text ILIKE $2)
          ${inScope.sql}
        ORDER BY c.created_at DESC
        `,
        [status || null, query ? `%${query}%` : null, ...inScope.values]
      );

      return res.json({ complaints: result.rows, ...result.page });
    } catch (error) {
      console.error("COORDINATOR COMPLAINTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load concerns.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.patch(
  "/api/coordinator/complaints/:id/resolve",
  requireCoordinator,
  async (req: AuthedRequest, res) => {
    try {
      const { id } = req.params;
      const { status, resolution_notes } = req.body;

      if (!["In Review", "Resolved", "Dismissed"].includes(status)) {
        return res.status(400).json({
          message:
            "Status must be 'In Review', 'Resolved', or 'Dismissed'.",
        });
      }

      // Re-saving a closed complaint replaces its note; keep the old one in
      // the conversation so the record of what was decided is not lost.
      const earlier = await pool.query<{ status: string; resolution_notes: string | null }>(
        `SELECT status, resolution_notes FROM complaints WHERE id = $1`,
        [id]
      );
      const previousNote = earlier.rows[0]?.resolution_notes?.trim();
      if (
        previousNote &&
        ["Resolved", "Dismissed"].includes(earlier.rows[0].status) &&
        typeof resolution_notes === "string" &&
        resolution_notes.trim() &&
        resolution_notes.trim() !== previousNote
      ) {
        await pool
          .query(
            `INSERT INTO complaint_messages (complaint_id, author_role, author_id, author_name, message)
             VALUES ($1, 'coordinator', $2, 'OJT Coordinator', $3)`,
            [id, req.auth?.id || "coordinator", `Earlier note (${earlier.rows[0].status.toLowerCase()}): ${previousNote}`]
          )
          .catch((error) => console.error("KEEP RESOLUTION NOTE ERROR:", error));
      }

      const result = await pool.query(
        `
        UPDATE complaints SET
          status = $1::text,
          resolution_notes = COALESCE($2::text, resolution_notes),
          resolved_by = $3,
          resolved_at = CASE WHEN $1::text IN ('Resolved', 'Dismissed') THEN NOW() ELSE resolved_at END
        WHERE id = $4
        RETURNING *
        `,
        [
          status,
          resolution_notes || null,
          req.auth?.id || "OJT Coordinator",
          id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Concern not found." });
      }

      const complaint = result.rows[0];

      if (complaint.student_id) {
        await createNotification({
          studentId: complaint.student_id,
          entity: { type: "complaint", id: complaint.id },
          title: `Concern ${status.toLowerCase()}`,
          message: `Your concern (${complaint.category}) is now ${status.toLowerCase()}.`,
          type: status === "Resolved" ? "success" : "info",
        });
      }

      if (complaint.filed_by_supervisor_id) {
        await createNotification({
          supervisorId: complaint.filed_by_supervisor_id,
          entity: { type: "complaint", id: complaint.id },
          title: `Concern ${status.toLowerCase()}`,
          message: `Your concern (${complaint.category}) is now ${status.toLowerCase()}.`,
          type: status === "Resolved" ? "success" : "info",
        });
      }

      return res.json({
        message: "Concern updated.",
        complaint,
      });
    } catch (error) {
      console.error("RESOLVE COMPLAINT ERROR:", error);
      return res.status(500).json({
        message: "Failed to update the concern.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| COORDINATOR ANALYTICS
|--------------------------------------------------------------------------
|
| Every figure here counts active students only, the same rule the
| dashboard and Monitoring use, so the three pages never disagree.
|
| `?days=14|30|90` sets the period for the attendance figures. Progress,
| tasks, companies, complaints and evaluations are totals to date.
|
*/


// Each active student's verified hours and how far that is toward their
// requirement (0 to 100).
const studentProgressCte = (scope = "") => `
  progress AS (
    SELECT
      s.student_id,
      NULLIF(TRIM(s.company), '') AS company,
      hrs.hours,
      CASE
        WHEN COALESCE(s.required_hours, 0) > 0
        THEN LEAST(100, hrs.hours / s.required_hours * 100)
        ELSE 0
      END AS percent
    FROM students s
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(a.hours), 0)::numeric AS hours
      FROM attendance a
      WHERE a.student_id = s.student_id AND a.status = 'Verified'
    ) hrs
    WHERE s.is_active = TRUE${scope}
  )
`;

// scope: studentScope() reads the reader's scope into the filters; every query takes scope.sql or scope.ofStudent (Plan B Task 10 check).
app.get(
  "/api/coordinator/analytics",
  requireCoordinator,
  async (req, res) => {
    try {
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });
      // The days covered: "the last N days", or any first and last day (services/analyticsRange.ts).
      const range = readRange(
        req.query as Record<string, unknown>,
        phToday()
      );
      if ("problem" in range) return res.status(400).json({ message: range.problem });
      const days = range.days;

      const [
        trend,
        grouped,
        period,
        progress,
        companies,
        companyRatings,
        companyComplaints,
        complaintsByCategory,
        taskFunnel,
        evaluationSummary,
      ] = await Promise.all([
        // One row for every day of the period, including days with no logs,
        // so the chart's spacing is true to the calendar.
        scope.query(
          `
          SELECT
            TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
            COUNT(a.id) AS logs,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(DISTINCT a.student_id) AS students
          FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY d.day
          ORDER BY d.day
          `,
          [range.from, range.to]
        ),
        // The same days added up for the chart: by day, by week (Monday first)
        // or by month. A group at either end holds only its days inside the range.
        scope.query(
          `
          SELECT
            TO_CHAR(MIN(d.day), 'YYYY-MM-DD') AS start,
            TO_CHAR(MAX(d.day), 'YYYY-MM-DD') AS "end",
            COUNT(a.id) AS logs,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified'), 0) AS hours,
            COUNT(DISTINCT a.student_id) AS students
          FROM generate_series($1::date, $2::date, INTERVAL '1 day') AS d(day)
          LEFT JOIN (
            attendance a
            JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          ) ON a.date = d.day::date
          GROUP BY DATE_TRUNC($3::text, d.day)
          ORDER BY MIN(d.day)
          `,
          [range.from, range.to, range.group]
        ),
        // This period beside the one before it, for the change figures.
        scope.query(
          `
          SELECT
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified' AND a.date BETWEEN $1::date AND $2::date), 0) AS hours,
            COALESCE(SUM(a.hours) FILTER (WHERE a.status = 'Verified' AND a.date < $1::date), 0) AS previous_hours,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date) AS logs,
            COUNT(*) FILTER (WHERE a.date < $1::date) AS previous_logs,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status = 'Verified') AS verified,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status = 'Pending') AS pending,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.status IN ('Rejected', 'Flagged')) AS rejected,
            COUNT(DISTINCT a.student_id) FILTER (WHERE a.date BETWEEN $1::date AND $2::date) AS students_logged,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method = 'liveness') AS camera_checked,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method = 'supervisor') AS by_supervisor,
            COUNT(*) FILTER (WHERE a.date BETWEEN $1::date AND $2::date AND a.capture_method IS NULL) AS unchecked
          FROM attendance a
          JOIN students s ON s.student_id = a.student_id AND s.is_active = TRUE${scope.sql}
          WHERE a.date >= $1::date - $3::int AND a.date <= $2::date
          `,
          [range.from, range.to, days]
        ),
        scope.query(
          `
          WITH ${studentProgressCte(scope.sql)}
          SELECT
            COUNT(*) AS students,
            COALESCE(AVG(percent), 0) AS average,
            COALESCE(SUM(hours), 0) AS hours,
            COUNT(*) FILTER (WHERE percent <= 0) AS not_started,
            COUNT(*) FILTER (WHERE percent > 0 AND percent < 25) AS under_25,
            COUNT(*) FILTER (WHERE percent >= 25 AND percent < 50) AS under_50,
            COUNT(*) FILTER (WHERE percent >= 50 AND percent < 75) AS under_75,
            COUNT(*) FILTER (WHERE percent >= 75 AND percent < 100) AS under_100,
            COUNT(*) FILTER (WHERE percent >= 100) AS completed
          FROM progress
          `
        ),
        scope.query(
          `
          WITH ${studentProgressCte(scope.sql)}
          SELECT
            company,
            COUNT(*) AS students,
            COALESCE(SUM(hours), 0) AS hours,
            COALESCE(AVG(percent), 0) AS average
          FROM progress
          GROUP BY company
          ORDER BY COUNT(*) DESC, company ASC NULLS LAST
          `
        ),
        // What students said about the company they trained at.
        scope.query(
          `
          SELECT
            LOWER(TRIM(s.company)) AS company_key,
            COUNT(*) AS ratings,
            ROUND(AVG(e.rating)::numeric, 2) AS average_rating
          FROM evaluations e
          JOIN students s ON s.student_id = e.student_id
          WHERE e.evaluator_type = 'student' AND NULLIF(TRIM(s.company), '') IS NOT NULL${scope.sql}
          GROUP BY LOWER(TRIM(s.company))
          `
        ),
        scope.query(
          `
          SELECT LOWER(TRIM(company_name)) AS company_key, COUNT(*) AS complaints
          FROM complaints
          WHERE NULLIF(TRIM(company_name), '') IS NOT NULL${scope.ofStudent("student_id")}
          GROUP BY LOWER(TRIM(company_name))
          `
        ),
        scope.query(
          `
          SELECT
            category,
            COUNT(*) AS count,
            COUNT(*) FILTER (WHERE status NOT IN ('Resolved', 'Dismissed')) AS open
          FROM complaints
          WHERE TRUE${scope.ofStudent("student_id")}
          GROUP BY category
          ORDER BY COUNT(*) DESC, category ASC
          `
        ),
        scope.query(
          `
          SELECT
            t.status,
            COUNT(*) AS count,
            COUNT(*) FILTER (
              WHERE t.status IN ('Pending', 'In Progress') AND t.due_date < CURRENT_DATE
            ) AS overdue
          FROM tasks t
          JOIN students s ON s.student_id = t.student_id AND s.is_active = TRUE${scope.sql}
          GROUP BY t.status
          `
        ),
        scope.query(
          `
          SELECT
            e.evaluator_type,
            e.category,
            COUNT(*) AS count,
            ROUND(AVG(e.rating)::numeric, 2) AS average_rating
          FROM evaluations e
          WHERE TRUE${scope.ofStudent("e.student_id")}
          GROUP BY e.evaluator_type, e.category
          ORDER BY e.evaluator_type, e.category
          `
        ),
      ]);

      const ratingByCompany = new Map(
        companyRatings.rows.map((row) => [String(row.company_key), row])
      );
      const complaintsByCompany = new Map(
        companyComplaints.rows.map((row) => [String(row.company_key), Number(row.complaints)])
      );
      const companyRows = companies.rows.map((row) => {
        const key = row.company ? String(row.company).trim().toLowerCase() : "";
        const rating = ratingByCompany.get(key);
        return {
          company: row.company as string | null,
          students: Number(row.students),
          hours: Number(row.hours),
          averageCompletion: Math.round(Number(row.average)),
          ratings: rating ? Number(rating.ratings) : 0,
          averageRating: rating ? Number(rating.average_rating) : null,
          complaints: complaintsByCompany.get(key) ?? 0,
        };
      });

      // The four task stages, always all four and always in working order.
      const taskCounts = new Map(taskFunnel.rows.map((row) => [String(row.status), row]));
      const taskStages = ["Pending", "In Progress", "Submitted", "Reviewed"].map((status) => ({
        status,
        count: Number(taskCounts.get(status)?.count ?? 0),
        overdue: Number(taskCounts.get(status)?.overdue ?? 0),
      }));

      const totals = period.rows[0];
      const spread = progress.rows[0];

      return res.json({
        days,
        from: range.from,
        to: range.to,
        group: range.group,
        // The chart's columns. attendanceTrend below stays day by day.
        trend: grouped.rows.map((row) => ({
          start: row.start,
          end: row.end,
          logs: Number(row.logs),
          hours: Number(row.hours),
          students: Number(row.students),
        })),
        attendanceTrend: trend.rows.map((row) => ({
          day: row.day,
          logs: Number(row.logs),
          hours: Number(row.hours),
          students: Number(row.students),
        })),
        period: {
          hours: Number(totals.hours),
          previousHours: Number(totals.previous_hours),
          logs: Number(totals.logs),
          previousLogs: Number(totals.previous_logs),
          verified: Number(totals.verified),
          pending: Number(totals.pending),
          rejected: Number(totals.rejected),
          studentsLogged: Number(totals.students_logged),
          capture: {
            cameraChecked: Number(totals.camera_checked),
            bySupervisor: Number(totals.by_supervisor),
            unchecked: Number(totals.unchecked),
          },
        },
        progress: {
          students: Number(spread.students),
          averageCompletion: Math.round(Number(spread.average)),
          hours: Number(spread.hours),
          bands: [
            { label: "Not started", count: Number(spread.not_started) },
            { label: "Under 25%", count: Number(spread.under_25) },
            { label: "25 to 49%", count: Number(spread.under_50) },
            { label: "50 to 74%", count: Number(spread.under_75) },
            { label: "75 to 99%", count: Number(spread.under_100) },
            { label: "Completed", count: Number(spread.completed) },
          ],
        },
        companies: companyRows,
        // Kept for the exports and older clients: companies that have a name.
        studentsByCompany: companyRows
          .filter((row) => row.company)
          .map((row) => ({ company: row.company, student_count: String(row.students) })),
        complaintsByCategory: complaintsByCategory.rows.map((row) => ({
          category: row.category,
          count: Number(row.count),
          open: Number(row.open),
        })),
        taskFunnel: taskStages,
        evaluationSummary: evaluationSummary.rows.map((r) => ({
          evaluatorType: r.evaluator_type === "teacher" ? "coordinator" : r.evaluator_type,
          category: r.category,
          count: Number(r.count),
          averageRating: Number(r.average_rating),
        })),
      });
    } catch (error) {
      console.error("COORDINATOR ANALYTICS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load analytics.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| TASK ASSIGNMENT (Supervisor assigns a task to their intern)
|--------------------------------------------------------------------------
*/

app.post("/api/tasks", requireRole("supervisor"), upload.single("attachment"), uploadQuota(pool, "task_file"), async (req, res) => {
  let attachmentFileName: string | undefined;
  let taskSaved = false;
  try {
    const auth = (req as AuthedRequest).auth;
    if (!auth || auth.role !== "supervisor") {
      return res.status(401).json({ message: "Supervisor login is required." });
    }
    const {
      student_id,
      title,
      description,
      priority,
      due_date,
      available_from,
    } = req.body;

    if (!student_id || !title || !due_date) {
      return res.status(400).json({
        message: "student_id, title, and due_date are required.",
      });
    }

    // Dates are compared as text in Philippine time, the zone deadlines use.
    const todayInManila = phToday();
    if (
      typeof due_date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(due_date) ||
      Number.isNaN(Date.parse(due_date))
    ) {
      return res.status(400).json({
        message: "Due date must be a valid date (YYYY-MM-DD).",
      });
    }
    if (due_date < todayInManila) {
      return res.status(400).json({
        message: "The due date cannot be in the past.",
      });
    }
    // Optional: a later day for the intern to first see it (services/taskRelease.ts).
    const release = readReleaseDay(available_from, todayInManila, due_date);
    if ("problem" in release) {
      return res.status(400).json({ message: release.problem });
    }

    const intern = await pool.query(
      `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
      [student_id, auth.id]
    );
    if (intern.rows.length === 0) {
      return res.status(403).json({
        message: "Tasks can only be assigned to your active interns.",
      });
    }
    if (typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ message: "A task title is required." });
    }

    const supervisor = await pool.query(
      `SELECT name FROM supervisors WHERE supervisor_id = $1`,
      [auth.id]
    );
    if (req.file) {
      attachmentFileName = await savePrivateFile(req.file);
    }
    const result = await pool.query(
      `
      INSERT INTO tasks
        (student_id, title, description, assigned_by, assigned_by_id, priority, status, due_date, created_at,
         attachment_file, attachment_name, available_from)
      VALUES ($1, $2, $3, $4, $5, $6, 'Pending', $7, NOW(), $8, $9, $10::date)
      RETURNING *
      `,
      [
        student_id,
        title.trim(),
        description || null,
        supervisor.rows[0].name,
        auth.id,
        priority || "Medium",
        due_date,
        attachmentFileName ? `/uploads/${attachmentFileName}` : null,
        req.file ? req.file.originalname.slice(0, 200) : null,
        release.day,
      ]
    );
    taskSaved = true;

    // A task for a later day is announced on that day, by the release loop.
    if (!release.day) {
      await createNotification({
        studentId: String(student_id),
        title: "New task assigned",
        message: `"${title.trim()}" was assigned to you, due ${due_date}.`,
        type: "info",
        entity: { type: "task", id: result.rows[0]?.id },
      });
    }

    return res.status(201).json({
      message: release.day ? `Task scheduled. Your intern will see it on ${release.day}.` : "Task assigned.",
      task: { ...result.rows[0], scheduled: Boolean(release.day), release_day: release.day },
    });
  } catch (error) {
    if (attachmentFileName && !taskSaved) {
      await deletePrivateFile(attachmentFileName).catch((cleanupError) => {
        console.error("FAILED TO REMOVE UNRECORDED TASK ATTACHMENT:", cleanupError);
      });
    }
    console.error("ASSIGN TASK ERROR:", error);
    return res.status(500).json({
      message: "Failed to assign task.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/*
|--------------------------------------------------------------------------
| GET TASKS FOR A SUPERVISOR'S INTERNS (assign + review queue)
|--------------------------------------------------------------------------
*/

app.get(
  "/api/tasks/supervisor/:supervisorId",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({ message: "You can only view your own task queue." });
      }

      const result = await pool.query(
        `
        SELECT
          t.*, s.name AS student_name,
          ${scheduledLater("t.")} AS scheduled,
          TO_CHAR(t.available_from, 'YYYY-MM-DD') AS release_day,
          (SELECT g.name FROM task_groups g WHERE g.id = t.task_group_id) AS team_name
        FROM tasks t
        INNER JOIN students s
          ON ${sqlSameId("s.student_id", "t.student_id")}
        WHERE ${sqlSameId("s.supervisor_id", "$1")}
          AND s.is_active = TRUE
        ORDER BY
          CASE t.status WHEN 'Submitted' THEN 0 ELSE 1 END,
          t.due_date ASC
        `,
        [supervisorId]
      );

      return res.json({ tasks: result.rows });
    } catch (error) {
      console.error("GET SUPERVISOR TASKS ERROR:", error);
      return res.status(500).json({
        message: "Failed to get tasks.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| SUBMIT A COMPLETED TASK (Student)
|--------------------------------------------------------------------------
*/

app.post(
  "/api/tasks/:id/submit",
  requireRole("student"),
  upload.single("attachment"),
  uploadQuota(pool, "task_file"),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    let taskSaved = false;
    try {
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "student") {
        return res.status(401).json({ message: "Student login is required." });
      }
      const { id } = req.params;
      const { submission_notes } = req.body;

      let fileUrl: string | null = null;

      if (req.file) {
        uploadedFileName = await savePrivateFile(req.file);
        fileUrl = `/uploads/${uploadedFileName}`;
      }

      const result = await pool.query(
        `
        UPDATE tasks SET
          status = 'Submitted',
          submission_notes = $1,
          submission_file = COALESCE($2, submission_file),
          submitted_at = NOW()
        WHERE id = $3
          AND student_id = $4
          AND status IN ('Pending', 'In Progress')
          AND ${released()}
        RETURNING *
        `,
        [submission_notes || null, fileUrl, id, auth.id]
      );

      if (result.rows.length === 0) {
        if (uploadedFileName) {
          await deletePrivateFile(uploadedFileName).catch((error) => {
            console.error("FAILED TO REMOVE UNOWNED TASK ATTACHMENT:", error);
          });
        }
        return res.status(404).json({ message: "Task not found." });
      }

      const task = result.rows[0];
      taskSaved = true;

      // The intern may have been reassigned since the task was given.
      const reviewer = await pool.query<{ supervisor_id: string | null }>(
        `SELECT supervisor_id FROM students WHERE student_id = $1`,
        [auth.id]
      );
      const reviewerId = reviewer.rows[0]?.supervisor_id || task.assigned_by_id;
      if (reviewerId) {
        await createNotification({
          supervisorId: String(reviewerId),
          entity: { type: "task", id: task?.id },
          title: "Task submitted",
          message: `A student submitted "${task.title}" for your review.`,
          type: "info",
        });
      }

      await markActed(pool, String(task.student_id ?? (req as AuthedRequest).auth?.id), { entity: { type: "task", id: task.id } });
      return res.json({
        message: "Task submitted for review.",
        task,
      });
    } catch (error) {
      if (uploadedFileName && !taskSaved) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
          console.error("FAILED TO REMOVE UNRECORDED TASK ATTACHMENT:", cleanupError);
        });
      }
      console.error("SUBMIT TASK ERROR:", error);
      return res.status(500).json({
        message: "Failed to submit task.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| REVIEW A SUBMITTED TASK (Supervisor)
|--------------------------------------------------------------------------
*/

app.patch(
  "/api/tasks/:id/review",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      if (!auth || auth.role !== "supervisor") {
        return res.status(401).json({ message: "Supervisor login is required." });
      }
      const { id } = req.params;
      const { status, review_notes, review_rating } = req.body;
      // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
      const stale = await staleDecision(pool, "task", String(id), req.body, auth);
      if (stale) return res.status(409).json(stale);

      if (!["Reviewed", "In Progress"].includes(status)) {
        return res.status(400).json({
          message:
            "Status must be 'Reviewed' (approve) or 'In Progress' (send back for revision).",
        });
      }
      if (
        review_rating !== undefined &&
        review_rating !== null &&
        (!Number.isInteger(Number(review_rating)) ||
          Number(review_rating) < 1 ||
          Number(review_rating) > 5)
      ) {
        return res.status(400).json({
          message: "Review rating must be between 1 and 5.",
        });
      }

      const result = await pool.query(
        `
        UPDATE tasks t SET
          status = $1,
          review_notes = $2,
          review_rating = $3,
          reviewed_at = NOW()
        FROM students s
        WHERE t.id = $4
          AND s.student_id = t.student_id
          AND s.supervisor_id = $5
          AND t.status = 'Submitted'
        RETURNING t.*
        `,
        [status, review_notes || null, review_rating ?? null, id, auth.id]
      );

      if (result.rows.length === 0) {
        const current = await pool.query(
          `SELECT 1 FROM tasks t JOIN students s ON s.student_id = t.student_id
           WHERE t.id = $1 AND s.supervisor_id = $2`,
          [id, auth.id]
        );
        if (current.rows.length > 0) {
          return res.status(409).json({
            message: "This task is no longer waiting for review. It was already reviewed, or the intern's submission changed.",
          });
        }
        return res.status(404).json({ message: "Submitted task not found for your assigned interns." });
      }

      const task = result.rows[0];

      await createNotification({
        studentId: task.student_id,
        entity: { type: "task", id: task.id },
        title:
          status === "Reviewed" ? "Task reviewed" : "Revisions requested",
        message:
          status === "Reviewed"
            ? `"${task.title}" has been reviewed and marked complete.`
            : `"${task.title}" needs revisions before it can be approved.${
                review_notes ? ` Note: ${review_notes}` : ""
              }`,
        type: status === "Reviewed" ? "success" : "warning",
      });

      return res.json({
        message: "Task review saved.",
        task,
      });
    } catch (error) {
      console.error("REVIEW TASK ERROR:", error);
      return res.status(500).json({
        message: "Failed to review task.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| EVALUATION & FEEDBACK
|--------------------------------------------------------------------------
*/

app.post(
  "/api/evaluations",
  requireRole(["student", "supervisor", "coordinator"]),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { student_id, category, rating, comments } = req.body;

    // Plan B Task 9: a coordinator rates only a trainee inside their grant; one
    // outside it is "not found", as one that does not exist is, before the body is read.
    if (auth?.role === "coordinator" && student_id && !(await traineeInScope(pool, currentScope(), String(student_id)))) {
      return res.status(404).json({ message: "Student not found." });
    }

    if (!auth || !student_id || !rating) {
      return res.status(400).json({
        message:
          "student_id and rating are required.",
      });
    }

    if (!Number.isInteger(Number(rating)) || Number(rating) < 1 || Number(rating) > 5) {
      return res.status(400).json({
        message: "Rating must be between 1 and 5.",
      });
    }

    const evaluatorType =
      auth.role === "coordinator" ? "teacher" : auth.role;
    if (auth.role === "student" && !sameId(auth.id, String(student_id))) {
      return res.status(403).json({
        message: "Students can only submit feedback about their own placement.",
      });
    }
    if (auth.role === "supervisor") {
      const assignedStudent = await pool.query(
        `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2 AND is_active = TRUE`,
        [student_id, auth.id]
      );
      if (assignedStudent.rows.length === 0) {
        return res.status(403).json({
          message: "You can only evaluate your assigned interns.",
        });
      }
    }

    const targetStudent = await pool.query(
      `SELECT 1 FROM students WHERE student_id = $1 AND is_active = TRUE`,
      [student_id]
    );
    if (targetStudent.rows.length === 0) {
      return res.status(404).json({ message: "Student not found." });
    }
    // A student's rating of their placement feeds the company averages and
    // alerts every coordinator, so one a day is enough: a double tap or a
    // run of repeats must not flood either.
    if (auth.role === "student") {
      const sentToday = await pool.query(
        `
        SELECT 1 FROM evaluations
        WHERE evaluator_type = 'student' AND evaluator_id = $1 AND eval_date = CURRENT_DATE
        LIMIT 1
        `,
        [auth.id]
      );
      if (sentToday.rows.length > 0) {
        return res.status(409).json({
          message: "You already sent feedback today. You can send more tomorrow.",
        });
      }
    }
    const { table: evaluatorTable, idColumn: evaluatorIdColumn } =
      accountTables[auth.role];
    const evaluator = await pool.query<{ name: string }>(
      `SELECT name FROM ${evaluatorTable} WHERE ${evaluatorIdColumn} = $1`,
      [auth.id]
    );
    const result = await pool.query(
      `
      INSERT INTO evaluations
        (student_id, evaluator_type, evaluator_id, evaluator_name, category, rating, comments)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
      `,
      [
        student_id,
        evaluatorType,
        auth.id,
        evaluator.rows[0]?.name || null,
        category || "Overall Performance",
        rating,
        comments || null,
      ]
    );

    if (evaluatorType !== "student") {
      await createNotification({
        studentId: String(student_id),
        title: "New evaluation received",
        message: `You received a new ${category || "performance"} evaluation.`,
        type: "evaluation",
      });
    } else {
      await notifyCoordinators({ studentId: String(student_id) }, {
        title: "New company feedback",
        message: `${evaluator.rows[0]?.name || "A student"} rated their training experience ${rating} out of 5.`,
        type: "evaluation",
      });
    }

    return res.status(201).json({
      message: "Evaluation submitted.",
      evaluation: result.rows[0],
    });
  } catch (error) {
    console.error("SUBMIT EVALUATION ERROR:", error);
    return res.status(500).json({
      message: "Failed to submit evaluation.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

// scope: studentScope() reads the reader's scope into the filters (readStudentFilters); scope.ofStudent keeps their own trainees' evaluations (homes.test.cjs).
app.get(
  "/api/coordinator/evaluations",
  requireCoordinator,
  async (req, res) => {
    try {
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });
      const result = await scope.query(
        `
        SELECT e.*, s.name AS student_name, s.company, s.program,
               (e.evaluator_type = 'teacher' AND e.evaluator_id = $1) AS mine
        FROM evaluations e
        LEFT JOIN students s ON s.student_id::text = e.student_id::text
        WHERE TRUE${scope.ofStudent("e.student_id")}
        ORDER BY e.created_at DESC
        LIMIT 200
        `,
        [(req as AuthedRequest).auth?.id || ""]
      );

      return res.json({ evaluations: result.rows });
    } catch (error) {
      console.error("COORDINATOR EVALUATIONS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load evaluations.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/evaluations/student/:studentId",
  requireRole(["student", "supervisor"]),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { studentId } = req.params;
    if (!auth) {
      return res.status(401).json({ message: "Login is required." });
    }
    if (auth.role === "student" && !sameId(auth.id, studentId)) {
      return res.status(403).json({ message: "You can only view your own evaluations." });
    }
    if (auth.role === "supervisor") {
      const assignedStudent = await pool.query(
        `SELECT 1 FROM students WHERE student_id = $1 AND supervisor_id = $2`,
        [studentId, auth.id]
      );
      if (assignedStudent.rows.length === 0) {
        return res.status(403).json({ message: "You can only view your assigned interns." });
      }
    }
    // A student's own feedback about their placement is written for the
    // coordinator, so it is not shown to the supervisor it may be about.
    const result = await pool.query(
      `
      SELECT *, (evaluator_type = $2 AND evaluator_id = $3) AS mine
      FROM evaluations
      WHERE student_id = $1
        AND ($2 = 'student' OR evaluator_type <> 'student')
      ORDER BY created_at DESC
      `,
      [studentId, auth.role, auth.id]
    );

    return res.json({ evaluations: result.rows });
  } catch (error) {
    console.error("GET EVALUATIONS ERROR:", error);
    return res.status(500).json({
      message: "Failed to get evaluations.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

/*
|--------------------------------------------------------------------------
| ROLE-BASED NOTIFICATIONS — SUPERVISOR & COORDINATOR
|--------------------------------------------------------------------------
*/

app.get(
  "/api/notifications/supervisor/:supervisorId",
  requireRole("supervisor"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { supervisorId } = req.params;
      if (!auth || !sameId(auth.id, supervisorId)) {
        return res.status(403).json({
          message: "You can only view your own notifications.",
        });
      }

      return res.json(await notificationList(req, "supervisor_id", auth.id, "LIMIT 100"));
    } catch (error) {
      console.error("GET SUPERVISOR NOTIFICATIONS ERROR:", error);
      return res.status(500).json({
        message: "Failed to get notifications.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/notifications/coordinator/:coordinatorId",
  requireRole("coordinator"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { coordinatorId } = req.params;
      if (!auth || !sameId(auth.id, coordinatorId)) {
        return res.status(403).json({
          message: "You can only view your own notifications.",
        });
      }

      return res.json(await notificationList(req, "coordinator_id", auth.id, "LIMIT 100"));
    } catch (error) {
      console.error("GET COORDINATOR NOTIFICATIONS ERROR:", error);
      return res.status(500).json({
        message: "Failed to get notifications.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| PROFILE MANAGEMENT (Feature 11) — self-service, any logged-in user
|--------------------------------------------------------------------------
|
| This was completely missing — every "Profile" button across the app
| pointed at a route that didn't exist. Students and supervisors can now
| view and update their own name/email, and change their password.
|
*/

app.get(
  "/api/students/:studentId/profile",
  requireRole("student"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { studentId } = req.params;
    if (!auth || !sameId(auth.id, studentId)) {
      return res.status(403).json({ message: "You can only view your own profile." });
    }

    const result = await pool.query(
      `
      SELECT s.student_id, s.email, s.name, s.program, s.company, s.supervisor_id,
        s.required_hours, s.is_active,
        s.phone, s.home_phone, s.emergency_contact_name, s.emergency_contact_phone, s.emergency_contact_address,
        -- Migration 078: optional, the student's own.
        s.sex, s.sss_number, s.pagibig_number,
        -- Migration 115: PSU Student Master File structured life data for pre-filled, locked forms.
        s.first_name, s.middle_name, s.last_name, s.suffix,
        s.student_batch, s.student_class, s.province_origin, s.nationality, s.religion,
        TO_CHAR(s.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
        s.place_of_birth, s.civil_status, s.birth_order, s.lrn, s.mother_tongue,
        s.address_region, s.address_province, s.address_city, s.address_zip, s.address_barangay, s.address_street,
        s.current_address, s.home_address,
        s.guardian_name, s.guardian_phone, s.guardian_relationship, s.guardian_job,
        s.guardian_address_region, s.guardian_address_province, s.guardian_address_city,
        s.guardian_address_zip, s.guardian_address_barangay, s.guardian_address_street,
        s.financial_source,
        b.year_level, b.section,
        -- PSU redesign (migration 071): the program's or major's organisation mark for Profile.
        p.short_code AS program_code, m.name AS major,
        COALESCE(m.mark_key, p.mark_key) AS org_mark_key,
        CASE WHEN m.mark_key IS NOT NULL THEN m.org_name ELSE p.org_name END AS org_name,
        c.short_name AS college_short, c.mark_key AS college_mark_key
      FROM students s
      LEFT JOIN programs p ON p.id = s.program_id
      LEFT JOIN majors m ON m.id = s.major_id
      LEFT JOIN colleges c ON c.id = p.college_id
      LEFT JOIN blocks b ON b.id = s.block_id
      WHERE s.student_id = $1
      `,
      [studentId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Student not found." });
    }

    // Who runs the programme for this student: of the active coordinators
    // whose grant covers them, the one they are assigned to or, for the many
    // students assigned to none, the one who has been a coordinator longest.
    // Never a coordinator of another campus or program (Plan B final review C1):
    // with none covering them, no card.
    const coordinator = await pool.query(
      `
      SELECT c.coordinator_id, c.name, c.email, c.department, c.position, c.office_hours,
             CASE WHEN c.show_mobile THEN c.mobile_number END AS mobile
      FROM coordinators c
      WHERE c.is_active = TRUE AND ${coordinatorCoversStudentSql("c.coordinator_id", "$1")}
      ORDER BY (c.coordinator_id::text = (
                 SELECT coordinator_id::text FROM students WHERE student_id = $1
               )) DESC NULLS LAST,
               c.created_at ASC NULLS LAST, c.coordinator_id ASC
      LIMIT 1
      `,
      [studentId]
    );

    // The student's supervisor, for the card on their Profile.
    const supervisorCard = result.rows[0].supervisor_id
      ? await pool.query(
          `SELECT supervisor_id, name, email, company, supervisor_department_name(supervisors) AS department, job_title AS position, contact_hours AS office_hours,
                  CASE WHEN show_mobile THEN mobile_number END AS mobile
           FROM supervisors WHERE supervisor_id = $1 AND is_active = TRUE`,
          [result.rows[0].supervisor_id]
        )
      : null;

    // The term the student is in, for counting the weeks of their OJT from
    // its start when they have no log yet.
    const term = await pool.query(
      `SELECT t.name, TO_CHAR(t.start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(t.end_date, 'YYYY-MM-DD') AS end_date
       FROM terms t JOIN students s ON s.term_id = t.id
       WHERE s.student_id = $1`,
      [studentId]
    );

    const studentRow = {
      ...result.rows[0],
      age: computeAgeFromDateOfBirth(result.rows[0].date_of_birth),
    };

    return res.json({
      student: studentRow,
      coordinator: coordinator.rows[0] ?? null,
      supervisor: supervisorCard?.rows[0] ?? null,
      term: term.rows[0] ?? null,
    });
  } catch (error) {
    console.error("GET STUDENT PROFILE ERROR:", error);
    return res.status(500).json({
      message: "Failed to load profile.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

app.put(
  "/api/students/:studentId/profile",
  requireRole("student"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { studentId } = req.params;

    if (!auth || !sameId(auth.id, studentId)) {
      return res.status(403).json({ message: "You can only update your own profile." });
    }
    // A request with no body leaves req.body undefined.
    const { name, email } = req.body ?? {};
    if (!name || !email) {
      return res.status(400).json({
        message: "Name and email are required.",
      });
    }

    const result = await pool.query(
      `
      UPDATE students SET name = $1, email = $2
      WHERE student_id = $3
      RETURNING student_id, email, name, program, company, supervisor_id, required_hours
      `,
      [name, email, studentId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Student not found." });
    }

    return res.json({
      message: "Profile updated.",
      student: result.rows[0],
    });
  } catch (error: any) {
    console.error("UPDATE STUDENT PROFILE ERROR:", error);

    if (error?.code === "23505") {
      return res.status(409).json({
        message: "That email is already in use.",
      });
    }

    return res.status(500).json({
      message: "Failed to update profile.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

/*
|--------------------------------------------------------------------------
| STUDENT CONTACT DETAILS
|--------------------------------------------------------------------------
|
| The student's own phone number and emergency contact. Kept apart from the
| name-and-email route above, so that route answers exactly as it always
| has. A field that is not sent is left as it is; an empty one is cleared.
|
*/

const PHONE_PATTERN = /^[0-9+() .-]{7,20}$/;

app.put(
  "/api/students/:studentId/contact",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;
      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only update your own contact details." });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const read = (key: string, max: number): { sent: boolean; value: string | null } | null => {
        if (body[key] === undefined) return { sent: false, value: null };
        if (body[key] !== null && typeof body[key] !== "string") return null;
        const value = typeof body[key] === "string" ? (body[key] as string).trim() : "";
        return value.length > max ? null : { sent: true, value: value || null };
      };
      const phone = read("phone", 20);
      const homePhone = read("home_phone", 20);
      const contactName = read("emergency_contact_name", 150);
      const contactPhone = read("emergency_contact_phone", 20);
      const contactAddress = read("emergency_contact_address", 300);
      if (!phone || !homePhone || !contactName || !contactPhone || !contactAddress) {
        return res.status(400).json({ message: "Those contact details are not readable." });
      }
      for (const number of [phone.value, homePhone.value, contactPhone.value]) {
        if (number && !PHONE_PATTERN.test(number)) {
          return res.status(400).json({
            message: "Write phone numbers with 7 to 20 digits. Spaces, +, - and brackets are fine.",
          });
        }
      }
      if (contactName.value && contactName.value.length < 2) {
        return res.status(400).json({ message: "Give your emergency contact's name." });
      }

      const result = await pool.query(
        `
        UPDATE students SET
          phone = CASE WHEN $2 THEN $3 ELSE phone END,
          home_phone = CASE WHEN $4 THEN $5 ELSE home_phone END,
          emergency_contact_name = CASE WHEN $6 THEN $7 ELSE emergency_contact_name END,
          emergency_contact_phone = CASE WHEN $8 THEN $9 ELSE emergency_contact_phone END,
          emergency_contact_address = CASE WHEN $10 THEN $11 ELSE emergency_contact_address END
        WHERE student_id = $1
        RETURNING phone, home_phone, emergency_contact_name, emergency_contact_phone, emergency_contact_address
        `,
        [
          studentId,
          phone.sent, phone.value,
          homePhone.sent, homePhone.value,
          contactName.sent, contactName.value,
          contactPhone.sent, contactPhone.value,
          contactAddress.sent, contactAddress.value,
        ]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Student not found." });
      }
      return res.json({ message: "Contact details saved.", contact: result.rows[0] });
    } catch (error) {
      console.error("UPDATE STUDENT CONTACT ERROR:", error);
      return res.status(500).json({ message: "Failed to save your contact details." });
    }
  }
);

/*
| Migration 078: the student's own optional details. Sex is used only to
| target a requirement (the pregnancy test); the SSS and Pag-IBIG numbers
| are advised for employment after OJT. Each is checked in form only and
| stored in one way ("34-5678901-2", "1234-5678-9012"). A field left out is
| kept; null or "" clears it.
*/
const GOVERNMENT_NUMBERS = {
  sss_number: { digits: 10, groups: [2, 7, 1], label: "An SSS number has 10 digits, as in 34-5678901-2." },
  pagibig_number: { digits: 12, groups: [4, 4, 4], label: "A Pag-IBIG MID number has 12 digits, as in 1234-5678-9012." },
} as const;

/** The number in its stored form, null for empty, or "bad". */
function governmentNumber(value: unknown, kind: keyof typeof GOVERNMENT_NUMBERS): string | null | "bad" {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !/^[\d\s-]{1,30}$/.test(value)) return "bad";
  const digits = value.replace(/\D/g, "");
  const { digits: length, groups } = GOVERNMENT_NUMBERS[kind];
  if (digits.length !== length) return "bad";
  let at = 0;
  return groups.map((size) => digits.slice(at, (at += size))).join("-");
}

app.put(
  "/api/students/:studentId/personal",
  requireRole("student"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      const { studentId } = req.params;
      if (!auth || !sameId(auth.id, studentId)) {
        return res.status(403).json({ message: "You can only update your own details." });
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sent = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
      const sex = body.sex === null || body.sex === "" ? null : body.sex;
      if (sent("sex") && sex !== null && sex !== "female" && sex !== "male") {
        return res.status(400).json({ message: "Choose female or male, or leave it empty." });
      }
      const civilStatus = body.civil_status === null || body.civil_status === "" ? null : body.civil_status;
      if (
        sent("civil_status") &&
        civilStatus !== null &&
        !["single", "married", "widowed", "separated"].includes(String(civilStatus))
      ) {
        return res.status(400).json({ message: "Choose a valid civil status, or leave it empty." });
      }
      const dateOfBirth = body.date_of_birth === null || body.date_of_birth === "" ? null : body.date_of_birth;
      if (sent("date_of_birth") && dateOfBirth !== null) {
        if (typeof dateOfBirth !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
          return res.status(400).json({ message: "Enter your date of birth in YYYY-MM-DD format." });
        }
        // A real calendar day (2001-02-31 would otherwise reach the database and fail there).
        const [y, m, d] = dateOfBirth.split("-").map(Number);
        const asDate = new Date(Date.UTC(y, m - 1, d));
        if (asDate.getUTCFullYear() !== y || asDate.getUTCMonth() !== m - 1 || asDate.getUTCDate() !== d) {
          return res.status(400).json({ message: "Check your date of birth and save again." });
        }
        const computedAge = computeAgeFromDateOfBirth(dateOfBirth);
        if (computedAge === null || computedAge < 14 || computedAge > 90) {
          return res.status(400).json({ message: "Check your date of birth and save again." });
        }
      }
      const readText = (key: string, max: number): { sent: boolean; value: string | null } | "bad" => {
        if (!sent(key)) return { sent: false, value: null };
        if (body[key] === null || body[key] === "") return { sent: true, value: null };
        if (typeof body[key] !== "string") return "bad";
        const trimmed = (body[key] as string).trim();
        if (trimmed.length > max) return "bad";
        return { sent: true, value: trimmed || null };
      };
      const TEXT_LIMITS: Record<string, number> = {
        first_name: 80,
        middle_name: 80,
        last_name: 80,
        suffix: 20,
        student_batch: 20,
        student_class: 40,
        province_origin: 100,
        nationality: 80,
        religion: 100,
        place_of_birth: 150,
        birth_order: 30,
        lrn: 30,
        mother_tongue: 80,
        address_region: 80,
        address_province: 100,
        address_city: 100,
        address_zip: 15,
        address_barangay: 100,
        address_street: 200,
        current_address: 300,
        home_address: 300,
        home_phone: 30,
        guardian_name: 150,
        guardian_phone: 30,
        guardian_relationship: 60,
        guardian_job: 120,
        guardian_address_region: 80,
        guardian_address_province: 100,
        guardian_address_city: 100,
        guardian_address_zip: 15,
        guardian_address_barangay: 100,
        guardian_address_street: 200,
        emergency_contact_address: 300,
        financial_source: 100,
      };
      const textUpdates: Record<string, string | null> = {};
      for (const [col, max] of Object.entries(TEXT_LIMITS)) {
        const parsed = readText(col, max);
        if (parsed === "bad") {
          return res.status(400).json({ message: "One or more personal details are too long or not readable." });
        }
        if (parsed.sent) textUpdates[col] = parsed.value;
      }

      const numbers: Record<string, string | null> = {};
      for (const kind of Object.keys(GOVERNMENT_NUMBERS) as (keyof typeof GOVERNMENT_NUMBERS)[]) {
        if (!sent(kind)) continue;
        const value = governmentNumber(body[kind], kind);
        if (value === "bad") return res.status(400).json({ message: `${GOVERNMENT_NUMBERS[kind].label} Check it and save again.` });
        numbers[kind] = value;
      }

      const updates: Array<{ col: string; val: unknown; cast?: string }> = [];
      if (sent("sex")) updates.push({ col: "sex", val: sex });
      if (sent("civil_status")) updates.push({ col: "civil_status", val: civilStatus });
      if (sent("date_of_birth")) updates.push({ col: "date_of_birth", val: dateOfBirth, cast: "::date" });
      for (const [col, val] of Object.entries(numbers)) updates.push({ col, val });
      for (const [col, val] of Object.entries(textUpdates)) updates.push({ col, val });

      const changed = updates.map((u) => u.col);
      if (changed.length === 0) return res.status(400).json({ message: "Nothing to save." });

      const setSql = updates.map((u, i) => `${u.col} = $${i + 2}${u.cast ?? ""}`).join(", ");
      const result = await pool.query(
        `UPDATE students SET ${setSql}
         WHERE student_id = $1
         RETURNING name, sex, sss_number, pagibig_number,
                   first_name, middle_name, last_name, suffix,
                   student_batch, student_class, province_origin, nationality, religion,
                   TO_CHAR(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
                   place_of_birth, civil_status, birth_order, lrn, mother_tongue,
                   address_region, address_province, address_city, address_zip, address_barangay, address_street,
                   current_address, home_address, home_phone,
                   guardian_name, guardian_phone, guardian_relationship, guardian_job,
                   guardian_address_region, guardian_address_province, guardian_address_city,
                   guardian_address_zip, guardian_address_barangay, guardian_address_street,
                   emergency_contact_address, financial_source`,
        [studentId, ...updates.map((u) => u.val)]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Student not found." });

      // Keep legacy `name`, `current_address`, and `home_address` synchronized
      let personal = result.rows[0];
      const syncCols: string[] = [];
      const syncVals: unknown[] = [studentId];
      if (sent("first_name") || sent("middle_name") || sent("last_name") || sent("suffix")) {
        const syncedName = composeFullName(personal);
        if (syncedName && syncedName !== personal.name) {
          syncVals.push(syncedName);
          syncCols.push(`name = $${syncVals.length}`);
          personal = { ...personal, name: syncedName };
        }
      }
      if (
        sent("address_street") ||
        sent("address_barangay") ||
        sent("address_city") ||
        sent("address_province") ||
        sent("address_zip") ||
        sent("address_region")
      ) {
        const composedCur = composePhilippineAddress({
          street: personal.address_street,
          barangay: personal.address_barangay,
          city: personal.address_city,
          province: personal.address_province,
          zip: personal.address_zip,
          region: personal.address_region,
          fallback: personal.current_address,
        });
        if (composedCur !== (personal.current_address ?? "")) {
          syncVals.push(composedCur || null);
          syncCols.push(`current_address = $${syncVals.length}`);
          personal = { ...personal, current_address: composedCur || null };
        }
      }
      if (
        sent("guardian_address_street") ||
        sent("guardian_address_barangay") ||
        sent("guardian_address_city") ||
        sent("guardian_address_province") ||
        sent("guardian_address_zip") ||
        sent("guardian_address_region")
      ) {
        const composedHome = composePhilippineAddress({
          street: personal.guardian_address_street,
          barangay: personal.guardian_address_barangay,
          city: personal.guardian_address_city,
          province: personal.guardian_address_province,
          zip: personal.guardian_address_zip,
          region: personal.guardian_address_region,
          fallback: personal.home_address,
        });
        if (composedHome !== (personal.home_address ?? "")) {
          syncVals.push(composedHome || null);
          syncCols.push(`home_address = $${syncVals.length}`);
          personal = { ...personal, home_address: composedHome || null };
        }
      }
      if (syncCols.length > 0) {
        await pool.query(`UPDATE students SET ${syncCols.join(", ")} WHERE student_id = $1`, syncVals);
      }
      personal = { ...personal, age: computeAgeFromDateOfBirth(personal.date_of_birth) };
      // `changed` names the fields for the audit log, never their values.
      return res.json({ message: "Details saved.", personal, changed });
    } catch (error) {
      console.error("UPDATE STUDENT PERSONAL ERROR:", error);
      return res.status(500).json({ message: "Failed to save your details." });
    }
  }
);

app.put(
  "/api/students/:studentId/password",
  requireRole("student"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const accountId = String(req.params.studentId);

    if (!auth || !sameId(auth.id, accountId)) {
      return res.status(403).json({
        message: "You can only change your own password.",
      });
    }

    try {
      const outcome = await changeOwnPassword(
        "student",
        accountId,
        req.body?.current_password,
        req.body?.new_password
      );
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("UPDATE STUDENT PASSWORD ERROR:", error);
      return res.status(500).json({
        message: "Failed to update password.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/supervisors/:supervisorId/profile",
  requireRole("supervisor"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { supervisorId } = req.params;
    if (!auth || !sameId(auth.id, supervisorId)) {
      return res.status(403).json({ message: "You can only view your own profile." });
    }

    const result = await pool.query(
      `
      SELECT supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id, is_active
      FROM supervisors
      WHERE supervisor_id = $1
      `,
      [supervisorId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Supervisor not found." });
    }

    // Who to write to about the programme. A supervisor is not assigned to
    // a coordinator, so it is the active coordinator who has been one
    // longest, of those whose grant sees this supervisor (their company's
    // campus, or an intern inside the grant); never one of another campus
    // (Plan B final review C1). With none, no card.
    const coordinator = await pool.query(
      `
      SELECT c.coordinator_id, c.name, c.email, c.department, c.position, c.office_hours,
             CASE WHEN c.show_mobile THEN c.mobile_number END AS mobile
      FROM coordinators c
      WHERE c.is_active = TRUE AND ${coordinatorCoversSupervisorSql("c.coordinator_id", "$1")}
      ORDER BY c.created_at ASC NULLS LAST, c.coordinator_id ASC
      LIMIT 1
      `,
      [supervisorId]
    );

    // Plan B Task 7: the departments of their own company, for the choice on the profile.
    const departments = await pool.query(
      `SELECT d.id, d.name, d.is_unassigned, b.name AS branch_name
       FROM departments d JOIN supervisors p ON p.company_id = d.company_id AND p.supervisor_id = $1
       LEFT JOIN branches b ON b.id = d.branch_id
       ORDER BY d.is_unassigned DESC, LOWER(d.name), d.id`,
      [supervisorId]
    );
    // Plan B Task 9: the profile's other fields, and how complete it is (design B section 8).
    const view = await profileView(pool, supervisorId);
    return res.json({
      supervisor: { ...result.rows[0], ...view?.profile },
      completeness: view?.completeness ?? { percent: 0, missing: [] },
      coordinator: coordinator.rows[0] ?? null,
      departments: departments.rows,
    });
  } catch (error) {
    console.error("GET SUPERVISOR PROFILE ERROR:", error);
    return res.status(500).json({
      message: "Failed to load profile.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

app.put(
  "/api/supervisors/:supervisorId/profile",
  requireRole("supervisor"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { supervisorId } = req.params;
    const { name, email, department } = req.body;

    if (!auth || !sameId(auth.id, supervisorId)) {
      return res.status(403).json({ message: "You can only update your own profile." });
    }
    if (!name || !email) {
      return res.status(400).json({
        message: "Name and email are required.",
      });
    }
    const own = readOwnProfile(req.body);
    if ("problem" in own) return res.status(400).json({ message: own.problem });

    // Plan B Task 7: the department is one of the company's own (a name from an
    // old client is matched, else "Unassigned"). Nothing sent keeps the one they have.
    const mine = await pool.query<{ company_id: number | null; department_id: number | null }>(`SELECT company_id, department_id FROM supervisors WHERE supervisor_id = $1`, [supervisorId]);
    const departmentSent = (req.body?.department_id ?? "") !== "" || (department ?? "") !== "";
    const myCompany = mine.rows[0]?.company_id ?? null;
    const departmentId = departmentSent
      ? await placeSupervisor(pool, myCompany, { id: req.body?.department_id, name: department, currentId: mine.rows[0]?.department_id ?? null })
      : null;
    const held = departmentSent ? holdingText(myCompany, department) : null;
    const holding = departmentSent && myCompany === null;
    const result = await pool.query(
      `
      UPDATE supervisors SET name = $1, email = $2, department_id = CASE WHEN $5::boolean THEN $3::int ELSE department_id END,
        legacy_department = CASE WHEN $7::boolean THEN $6::text ELSE legacy_department END
      WHERE supervisor_id = $4
      RETURNING supervisor_id, email, name, company, supervisor_department_name(supervisors) AS department, department_id
      `,
      [name, email, departmentId, supervisorId, departmentSent, held, holding]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Supervisor not found." });
    }
    await saveOwnProfile(pool, supervisorId, own.changes);
    const view = await profileView(pool, supervisorId);

    return res.json({
      message: "Profile updated.",
      supervisor: { ...result.rows[0], ...view?.profile },
      completeness: view?.completeness,
    });
  } catch (error: any) {
    if (error instanceof DepartmentError) return res.status(error.status).json({ message: error.reply });
    console.error("UPDATE SUPERVISOR PROFILE ERROR:", error);

    if (error?.code === "23505") {
      return res.status(409).json({
        message: "That email is already in use.",
      });
    }

    return res.status(500).json({
      message: "Failed to update profile.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

app.put(
  "/api/supervisors/:supervisorId/password",
  requireRole("supervisor"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const accountId = String(req.params.supervisorId);

    if (!auth || !sameId(auth.id, accountId)) {
      return res.status(403).json({
        message: "You can only change your own password.",
      });
    }

    try {
      const outcome = await changeOwnPassword(
        "supervisor",
        accountId,
        req.body?.current_password,
        req.body?.new_password
      );
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("UPDATE SUPERVISOR PASSWORD ERROR:", error);
      return res.status(500).json({
        message: "Failed to update password.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

/*
| Phase 1.6: the OJT Director's own account and notifications.
*/

/** True once an active OJT Director account exists. Until then the coordinators keep the office's powers. */
async function hasActiveDirector(): Promise<boolean> {
  const found = await pool.query(`SELECT 1 FROM directors WHERE is_active = TRUE LIMIT 1`);
  return found.rows.length > 0;
}

app.get(
  "/api/notifications/director/:directorId",
  requireRole("director"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.directorId)) {
        return res.status(403).json({ message: "You can only view your own notifications." });
      }
      return res.json(await notificationList(req, "director_id", auth.id, "LIMIT 100"));
    } catch (error) {
      console.error("GET DIRECTOR NOTIFICATIONS ERROR:", error);
      return res.status(500).json({ message: "Failed to get notifications." });
    }
  }
);

app.get(
  "/api/directors/:directorId/profile",
  requireRole("director"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || !sameId(auth.id, req.params.directorId)) {
      return res.status(403).json({ message: "You can only view your own profile." });
    }
    try {
      const result = await pool.query(
        `SELECT director_id, email, name, department, is_active, position, office_hours, mobile_number, show_mobile, office_location
         FROM directors WHERE director_id = $1`,
        [auth.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
      return res.json({ director: result.rows[0] });
    } catch (error) {
      console.error("GET DIRECTOR PROFILE ERROR:", error);
      return res.status(500).json({ message: "Failed to load profile." });
    }
  }
);

app.put(
  "/api/directors/:directorId/profile",
  requireRole("director"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || !sameId(auth.id, req.params.directorId)) {
      return res.status(403).json({ message: "You can only change your own profile." });
    }
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (name.length < 2 || name.length > 150) return res.status(400).json({ message: "Enter your full name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    try {
      const result = await pool.query(
        `UPDATE directors SET name = $2, email = $3 WHERE director_id = $1
         RETURNING director_id, email, name, department, is_active`,
        [auth.id, name, email]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
      return res.json({ message: "Profile saved.", director: result.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "Another OJT Director account already uses that email." });
      }
      console.error("UPDATE DIRECTOR PROFILE ERROR:", error);
      return res.status(500).json({ message: "Failed to save your profile." });
    }
  }
);

// For the coordinator's Home: whether an OJT Director account exists yet (the banner when not).
app.get("/api/coordinator/office", requireCoordinator, async (_req, res) => {
  try {
    return res.json({ director_exists: await hasActiveDirector() });
  } catch (error) {
    console.error("GET OFFICE ERROR:", error);
    return res.status(500).json({ message: "Failed to load the OJT office." });
  }
});

app.get(
  "/api/coordinators/:coordinatorId/profile",
  requireRole("coordinator"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const { coordinatorId } = req.params;

    if (!auth || !sameId(auth.id, coordinatorId)) {
      return res.status(403).json({
        message: "You can only view your own profile.",
      });
    }

    try {
      const result = await pool.query(
        `
        SELECT coordinator_id, email, name, department, is_active
        FROM coordinators
        WHERE coordinator_id = $1
        `,
        [coordinatorId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Coordinator not found." });
      }

      return res.json({ coordinator: result.rows[0] });
    } catch (error) {
      console.error("GET COORDINATOR PROFILE ERROR:", error);
      return res.status(500).json({
        message: "Failed to load profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.put(
  "/api/coordinators/:coordinatorId/profile",
  requireRole("coordinator"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const { coordinatorId } = req.params;
    const name =
      typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    const department =
      typeof req.body?.department === "string"
        ? req.body.department.trim()
        : null;

    if (!auth || !sameId(auth.id, coordinatorId)) {
      return res.status(403).json({
        message: "You can only update your own profile.",
      });
    }

    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        message: "A valid name and email are required.",
      });
    }

    try {
      const result = await pool.query(
        `
        UPDATE coordinators
        SET name = $1, email = $2, department = $3
        WHERE coordinator_id = $4
        RETURNING coordinator_id, email, name, department, is_active
        `,
        [name, email, department || null, coordinatorId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Coordinator not found." });
      }

      return res.json({
        message: "Profile updated.",
        coordinator: result.rows[0],
      });
    } catch (error) {
      console.error("UPDATE COORDINATOR PROFILE ERROR:", error);
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "23505"
      ) {
        return res.status(409).json({ message: "That email is already in use." });
      }

      return res.status(500).json({
        message: "Failed to update profile.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.put(
  "/api/coordinators/:coordinatorId/password",
  requireRole(["coordinator", "instructor"]),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const accountId = String(req.params.coordinatorId);

    if (!auth || !sameId(auth.id, accountId)) {
      return res.status(403).json({
        message: "You can only change your own password.",
      });
    }

    try {
      const outcome = await changeOwnPassword(
        "coordinator",
        accountId,
        req.body?.current_password,
        req.body?.new_password,
        auth.activeRole
      );
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("UPDATE COORDINATOR PASSWORD ERROR:", error);
      return res.status(500).json({
        message: "Failed to update password.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// Phase 1.6: the OJT Director changes their own password the same way.
app.put(
  "/api/directors/:directorId/password",
  requireRole("director"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const accountId = String(req.params.directorId);
    if (!auth || !sameId(auth.id, accountId)) {
      return res.status(403).json({ message: "You can only change your own password." });
    }
    try {
      const outcome = await changeOwnPassword("director", accountId, req.body?.current_password, req.body?.new_password);
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("UPDATE DIRECTOR PASSWORD ERROR:", error);
      return res.status(500).json({ message: "Failed to update password." });
    }
  }
);
/*
| Phase 1.7: the IT administrator's own account, notifications and password,
| the way the Director's work.
*/
app.get(
  "/api/notifications/admin/:adminId",
  requireRole("admin"),
  async (req, res) => {
    try {
      const auth = (req as AuthedRequest).auth;
      if (!auth || !sameId(auth.id, req.params.adminId)) {
        return res.status(403).json({ message: "You can only view your own notifications." });
      }
      return res.json(await notificationList(req, "admin_id", auth.id, "LIMIT 100"));
    } catch (error) {
      console.error("GET ADMIN NOTIFICATIONS ERROR:", error);
      return res.status(500).json({ message: "Failed to get notifications." });
    }
  }
);

app.get(
  "/api/admins/:adminId/profile",
  requireRole("admin"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || !sameId(auth.id, req.params.adminId)) {
      return res.status(403).json({ message: "You can only view your own profile." });
    }
    try {
      const result = await pool.query(
        `SELECT admin_id, email, name, department, is_active FROM system_admins WHERE admin_id = $1`,
        [auth.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
      return res.json({ admin: result.rows[0] });
    } catch (error) {
      console.error("GET ADMIN PROFILE ERROR:", error);
      return res.status(500).json({ message: "Failed to load profile." });
    }
  }
);

app.put(
  "/api/admins/:adminId/profile",
  requireRole("admin"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || !sameId(auth.id, req.params.adminId)) {
      return res.status(403).json({ message: "You can only change your own profile." });
    }
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (name.length < 2 || name.length > 150) return res.status(400).json({ message: "Enter your full name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    try {
      const result = await pool.query(
        `UPDATE system_admins SET name = $2, email = $3 WHERE admin_id = $1
         RETURNING admin_id, email, name, department, is_active`,
        [auth.id, name, email]
      );
      if (result.rows.length === 0) return res.status(404).json({ message: "Account not found." });
      return res.json({ message: "Profile saved.", admin: result.rows[0] });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ message: "Another administrator account already uses that email." });
      }
      console.error("UPDATE ADMIN PROFILE ERROR:", error);
      return res.status(500).json({ message: "Failed to save your profile." });
    }
  }
);

app.put(
  "/api/admins/:adminId/password",
  requireRole("admin"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    const accountId = String(req.params.adminId);
    if (!auth || !sameId(auth.id, accountId)) {
      return res.status(403).json({ message: "You can only change your own password." });
    }
    try {
      const outcome = await changeOwnPassword("admin", accountId, req.body?.current_password, req.body?.new_password);
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("UPDATE ADMIN PASSWORD ERROR:", error);
      return res.status(500).json({ message: "Failed to update password." });
    }
  }
);

/*
|--------------------------------------------------------------------------
| SUPERVISOR'S OWN INTERNS (list + quick stats)
|--------------------------------------------------------------------------
|
| The supervisor dashboard already linked to "/supervisor/interns" but the
| page — and this endpoint — never existed.
|
*/

app.get(
  "/api/supervisor/:supervisorId/interns",
  requireRole("supervisor"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { supervisorId } = req.params;
    if (!auth || !sameId(auth.id, supervisorId)) {
      return res.status(403).json({ message: "You can only view your own interns." });
    }

    const result = await pool.query(
      `
      SELECT
        s.student_id, s.name, s.email, s.program, s.company, s.required_hours,
        s.phone, s.emergency_contact_name, s.emergency_contact_phone,
        -- Where the intern is placed, when linked: for the supervisor's
        -- "Program and block" choice.
        (SELECT p.short_code FROM programs p WHERE p.id = s.program_id) AS program_code,
        -- PSU redesign (migration 071): the organisation mark beside the program line.
        (SELECT m.name FROM majors m WHERE m.id = s.major_id) AS major,
        (SELECT COALESCE(m.mark_key, p.mark_key) FROM programs p LEFT JOIN majors m ON m.id = s.major_id
          WHERE p.id = s.program_id) AS org_mark_key,
        (SELECT CASE WHEN m.mark_key IS NOT NULL THEN m.org_name ELSE p.org_name END
           FROM programs p LEFT JOIN majors m ON m.id = s.major_id WHERE p.id = s.program_id) AS org_name,
        (SELECT bp.short_code || ' ' || b.year_level || UPPER(TRIM(b.section))
           FROM blocks b JOIN programs bp ON bp.id = b.program_id
          WHERE b.id = s.block_id) AS block_name,
        -- Plan B Task 10 fix round 1: the intern's open deployment, for the
        -- supervisor's home: its status, and its department (none while it
        -- is the company's "Unassigned").
        placed.status AS deployment_status,
        placed.department,
        (
          SELECT COALESCE(SUM(a.hours), 0) FROM attendance a
          WHERE ${sqlSameId("a.student_id", "s.student_id")}
            AND a.status = 'Verified'
        ) AS hours_rendered,
        (
          SELECT COUNT(*) FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND t.status IN ('Pending', 'In Progress')
            AND ${released("t.")}
        ) AS active_tasks,
        (
          SELECT COUNT(*) FROM tasks t
          WHERE ${sqlSameId("t.student_id", "s.student_id")}
            AND t.status = 'Submitted'
        ) AS tasks_awaiting_review
      FROM students s
      LEFT JOIN LATERAL (
        SELECT d.status, CASE WHEN dep.is_unassigned THEN NULL ELSE dep.name END AS department
        FROM deployments d JOIN departments dep ON dep.id = d.department_id
        WHERE d.student_id = s.student_id AND d.end_date IS NULL
        ORDER BY d.id DESC LIMIT 1
      ) placed ON TRUE
      WHERE ${sqlSameId("s.supervisor_id", "$1")}
      AND s.is_active = TRUE
      ORDER BY s.name ASC
      `,
      [supervisorId]
    );

    const interns = result.rows.map((row) => ({
      ...row,
      hours_rendered: Number(row.hours_rendered),
      active_tasks: Number(row.active_tasks),
      tasks_awaiting_review: Number(row.tasks_awaiting_review),
      completion: row.required_hours
        ? Math.min(
            100,
            Math.round(
              (Number(row.hours_rendered) / Number(row.required_hours)) * 100
            )
          )
        : 0,
    }));

    return res.json({ interns });
  } catch (error) {
    console.error("GET SUPERVISOR INTERNS ERROR:", error);
    return res.status(500).json({
      message: "Failed to load interns.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

/*
|--------------------------------------------------------------------------
| SUPERVISOR COMPLAINT FILING & TRACKING
|--------------------------------------------------------------------------
|
| The original /api/complaints (student-facing) always wrote student_id as
| the filer, so a supervisor had no way to file one themselves even though
| the design doc lists Supervisor as one of the actors for this feature.
| filed_by_supervisor_id is nullable so the original student flow is
| untouched.
|
*/

app.post(
  "/api/complaints/supervisor",
  requireRole("supervisor"),
  upload.single("evidence"),
  uploadQuota(pool, "evidence"),
  async (req, res) => {
  let uploadedFileName: string | undefined;
  let complaintSaved = false;
  try {
    const auth = (req as AuthedRequest).auth;
    const {
      reported_student_name,
      category,
      description,
    } = req.body;

    if (!auth || auth.role !== "supervisor") {
      return res.status(401).json({ message: "Supervisor login is required." });
    }
    if (!category || !description) {
      return res.status(400).json({
        message: "category and description are required.",
      });
    }

    // When the report names one of the supervisor's interns, keep the link
    // to that student so the coordinator knows exactly who it is about.
    let reportedStudentId: string | null = null;
    let reportedStudentName: string | null = reported_student_name || null;
    const requestedStudentId =
      typeof req.body?.reported_student_id === "string" ? req.body.reported_student_id.trim() : "";
    if (requestedStudentId) {
      const intern = await pool.query<{ student_id: string; name: string }>(
        `SELECT student_id, name FROM students WHERE student_id = $1 AND supervisor_id = $2`,
        [requestedStudentId, auth.id]
      );
      if (intern.rows.length === 0) {
        return res.status(403).json({
          message: "You can only report a concern about one of your own interns.",
        });
      }
      reportedStudentId = intern.rows[0].student_id;
      reportedStudentName = intern.rows[0].name;
    }

    // "File Complaint" includes "Attach Evidence/File" for every actor.
    let evidenceUrl: string | null = null;
    if (req.file) {
      uploadedFileName = await savePrivateFile(req.file);
      evidenceUrl = `/uploads/${uploadedFileName}`;
    }

    const result = await pool.query(
      `
      INSERT INTO complaints
        (filed_by_supervisor_id, report_type, reported_student_name, category, description, evidence_url, status,
         reported_student_id)
      VALUES ($1, 'student', $2, $3, $4, $5, 'Pending', $6)
      RETURNING *
      `,
      [
        auth.id,
        reportedStudentName,
        String(category).trim(),
        String(description).trim(),
        evidenceUrl,
        reportedStudentId,
      ]
    );
    complaintSaved = true;
    // The coordinators who see it on their Concerns page: those whose grant covers
    // the intern it is about; with no intern named, those who see the supervisor
    // (Plan B final review I1: before, a system grant only).
    await notifyCoordinators(reportedStudentId ? { studentId: reportedStudentId } : { supervisorId: String(auth.id) }, {
      title: "New concern filed",
      message: `A supervisor reported a ${String(category).trim()} concern for coordinator review.`,
      type: "warning",
    });

    return res.status(201).json({
      message: "Concern sent.",
      complaint: result.rows[0],
    });
  } catch (error) {
    if (uploadedFileName && !complaintSaved) {
      await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
        console.error("FAILED TO REMOVE UNSAVED COMPLAINT EVIDENCE:", cleanupError);
      });
    }
    console.error("FILE SUPERVISOR COMPLAINT ERROR:", error);
    return res.status(500).json({
      message: "Failed to send the concern.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

app.get(
  "/api/complaints/supervisor/:supervisorId",
  requireRole("supervisor"),
  async (req, res) => {
  try {
    const auth = (req as AuthedRequest).auth;
    const { supervisorId } = req.params;
    if (!auth || !sameId(auth.id, supervisorId)) {
      return res.status(403).json({
        message: "You can only view your own concerns.",
      });
    }

    const result = await pool.query(
      `
      SELECT * FROM complaints
      WHERE filed_by_supervisor_id = $1
      ORDER BY created_at DESC
      `,
      [supervisorId]
    );

    return res.json({ complaints: result.rows });
  } catch (error) {
    console.error("GET SUPERVISOR COMPLAINTS ERROR:", error);
    return res.status(500).json({
      message: "Failed to load concerns.",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  }
);

/*
|--------------------------------------------------------------------------
| OJT REQUIREMENTS (coordinator use case "Set OJT Requirements")
|--------------------------------------------------------------------------
|
| Required documents are stored in ojt_requirements (migration 006) so the
| coordinator can add, rename, reorder, or retire them without a code change.
|
*/

/** The active requirements, or with a student's id, those asked of that student (services/deliverables.ts). */
async function getActiveRequirementNames(studentId?: string): Promise<string[]> {
  const result = studentId
    ? await pool.query<{ name: string }>(
        `SELECT r.name FROM ojt_requirements r JOIN students s ON s.student_id = $1
         WHERE r.is_active = TRUE AND ${appliesTo("r", "s")} ORDER BY r.sort_order, r.name`,
        [studentId]
      )
    : await pool.query<{ name: string }>(
        `SELECT name FROM ojt_requirements WHERE is_active = TRUE ORDER BY sort_order, name`
      );
  return result.rows.map((row) => row.name);
}

registerRequirementRoutes(app, { pool, requireRole, createNotification });

/*
|--------------------------------------------------------------------------
| OJT SCHEDULE MANAGEMENT (coordinator)
|--------------------------------------------------------------------------
|
| Students could only view a schedule; nothing in the app could create one.
| The coordinator now sets each student's weekly OJT schedule.
|
*/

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

const SCHEDULE_DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

app.get(
  "/api/coordinator/students/:studentId/schedule",
  requireCoordinator,
  async (req, res) => {
    try {
      const result = await pool.query(
        `
        SELECT id, student_id, COALESCE(week, 1)::int AS week, day,
               TO_CHAR(start_time, 'HH24:MI') AS start_time,
               TO_CHAR(end_time, 'HH24:MI') AS end_time,
               TO_CHAR(lunch_start, 'HH24:MI') AS lunch_start,
               TO_CHAR(lunch_end, 'HH24:MI') AS lunch_end,
               focus, hours, is_active
        FROM ojt_schedule
        WHERE student_id = $1 AND is_active = TRUE
        ORDER BY COALESCE(week, 1), array_position($2::text[], day::text), start_time
        `,
        [req.params.studentId, SCHEDULE_DAYS]
      );
      return res.json({ schedule: result.rows, pattern: await schedulePatternOf(String(req.params.studentId)) });
    } catch (error) {
      console.error("COORDINATOR GET SCHEDULE ERROR:", error);
      return res.status(500).json({ message: "Failed to load schedule." });
    }
  }
);

app.put(
  "/api/coordinator/students/:studentId/schedule",
  requireCoordinator,
  async (req, res) => {
    const { studentId } = req.params;
    // The same checks as a schedule set for a whole block (services/schedules.ts):
    // one week, or two taking turns from an anchor Monday.
    const read = readPattern(req.body);
    if ("problem" in read) return res.status(400).json({ message: read.problem });
    const clean = read.days;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const student = await client.query(
        `SELECT 1 FROM students WHERE student_id = $1`,
        [studentId]
      );
      if (student.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Student not found." });
      }
      await client.query(
        `UPDATE ojt_schedule SET is_active = FALSE WHERE student_id = $1 AND is_active = TRUE`,
        [studentId]
      );
      await client.query(
        `UPDATE students SET schedule_weeks = $2, schedule_anchor = $3 WHERE student_id = $1`,
        [studentId, read.weeks, read.anchor]
      );
      for (const item of clean) {
        await client.query(
          `
          INSERT INTO ojt_schedule (student_id, week, day, start_time, end_time, focus, hours, is_active, lunch_start, lunch_end)
          VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8::time, $9::time)
          `,
          [studentId, item.week, item.day, item.start, item.end, item.focus, item.hours, item.lunchStart ?? null, item.lunchEnd ?? null]
        );
      }
      await client.query("COMMIT");
      projectionsChanged(pool, [String(studentId)], "schedule");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("COORDINATOR SAVE SCHEDULE ERROR:", error);
      return res.status(500).json({ message: "Failed to save schedule." });
    } finally {
      client.release();
    }

    try {
      await createNotification({
        studentId: String(studentId),
        title: "OJT schedule updated",
        message:
          read.weeks === 2
            ? `Your coordinator updated your OJT schedule. It now repeats every two weeks (${clean.length} working days in each two).`
            : `Your coordinator updated your OJT schedule (${clean.length} day${clean.length === 1 ? "" : "s"} per week).`,
        type: "schedule",
      });
      const owner = await pool.query<{ name: string; supervisor_id: string | null }>(
        `SELECT name, supervisor_id FROM students WHERE student_id = $1`,
        [studentId]
      );
      if (owner.rows[0]?.supervisor_id) {
        await createNotification({
          supervisorId: String(owner.rows[0].supervisor_id),
          title: "Intern schedule updated",
          message: `The OJT coordinator updated ${owner.rows[0].name}'s weekly schedule (${clean.length} day${clean.length === 1 ? "" : "s"} per week).`,
          type: "schedule",
        });
      }
    } catch (error) {
      console.error("SCHEDULE NOTIFICATION ERROR:", error);
    }

    return res.json({
      message: "Schedule saved.",
      weeklyHours: clean.reduce((sum, item) => sum + item.hours, 0),
    });
  }
);

app.post(
  "/api/documents",
  requireRole("student"),
  documentUpload.single("file"),
  uploadQuota(pool, "document", { record: false }),
  async (req, res) => {
    let uploadedFileName: string | undefined;
    let documentSaved = false;
    const auth = (req as AuthedRequest).auth;
    if (!auth || auth.role !== "student") {
      return res.status(401).json({ message: "Student login is required." });
    }

    if (!req.file) {
      return res.status(400).json({ message: "Select a document to upload." });
    }

    const docType = String(req.body.doc_type || "").trim();
    let activeRequirements: string[];
    try {
      activeRequirements = await getActiveRequirementNames(auth.id);
    } catch (error) {
      console.error("LOAD OJT REQUIREMENTS ERROR:", error);
      return res.status(500).json({ message: "Failed to load OJT requirements." });
    }
    if (!activeRequirements.includes(docType)) {
      return res.status(400).json({ message: "Select a valid document type." });
    }

    try {
      const studentResult = await pool.query(
        `SELECT supervisor_id FROM students WHERE student_id = $1 AND is_active = TRUE`,
        [auth.id]
      );
      if (studentResult.rows.length === 0) {
        return res.status(403).json({ message: "Student account is unavailable." });
      }
      // Whoever reviews this requirement is told: the supervisor, unless it says the coordinator.
      const reviewer = await pool.query<{ reviewer_role: string }>(
        `SELECT reviewer_role FROM ojt_requirements WHERE name = $1`,
        [docType]
      );
      const coordinatorReviewsIt = reviewer.rows[0]?.reviewer_role === "coordinator";
      // Only a document the supervisor reviews needs one: medical results and
      // clearances come before a company is assigned (migration 078).
      if (!coordinatorReviewsIt && !studentResult.rows[0].supervisor_id) {
        return res.status(409).json({
          message: "No supervisor is assigned to this account yet. Ask your OJT coordinator to assign one, then upload it again.",
        });
      }

      uploadedFileName = await savePrivateFile(req.file);
      const result = await pool.query(
        `
        INSERT INTO documents
          (student_id, doc_type, original_filename, file_path, mime_type, size_bytes)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, student_id, doc_type, original_filename, mime_type,
                  size_bytes, status, review_notes, uploaded_at, reviewed_at
        `,
        [
          auth.id,
          docType,
          path.basename(req.file.originalname),
          uploadedFileName,
          req.file.mimetype,
          req.file.size,
        ]
      );
      documentSaved = true;

      // Uploaded for one week of a weekly deliverable: that week now points at this file.
      if (req.body.item_id !== undefined) {
        await attachItem(pool, auth.id, req.body.item_id, docType, result.rows[0].id).catch((error) =>
          console.error("ATTACH DELIVERABLE ITEM ERROR:", error)
        );
      }

      if (coordinatorReviewsIt) {
        await notifyCoordinators({ studentId: String(auth.id) }, {
          title: "Document submitted for review",
          message: `A student uploaded ${docType} (${path.basename(req.file.originalname)}), which the coordinator reviews.`,
          type: "document",
          entity: { type: "document", id: result.rows[0].id },
          link: "/coordinator/documents",
        });
      } else {
        await createNotification({
          supervisorId: studentResult.rows[0].supervisor_id,
          title: "Document submitted for review",
          message: `A student uploaded ${docType} (${path.basename(req.file.originalname)}) for review.`,
          type: "document",
          entity: { type: "document", id: result.rows[0].id },
        });
      }

      // Counted against the student's room for uploads, under its own id.
      await recordUpload(pool, "student", String(result.rows[0].student_id), "document", Number(result.rows[0].size_bytes), {
        table: "documents",
        id: Number(result.rows[0].id),
      }).catch((ledgerError) => console.error("UPLOAD LEDGER ERROR:", ledgerError));

      await markActed(pool, String(result.rows[0].student_id), { titles: ["Requirement due", "New document required"] });
      return res.status(201).json({
        message: "Document uploaded and submitted for review.",
        document: result.rows[0],
      });
    } catch (error) {
      if (uploadedFileName && !documentSaved) {
        await deletePrivateFile(uploadedFileName).catch((cleanupError) => {
        console.error("FAILED TO REMOVE DOCUMENT AFTER UPLOAD ERROR:", cleanupError);
        });
      }
      console.error("UPLOAD STUDENT DOCUMENT ERROR:", error);
      return res.status(500).json({
        message: "Failed to upload document.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/documents/student",
  requireRole("student"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || auth.role !== "student") {
      return res.status(401).json({ message: "Student login is required." });
    }

    try {
      const result = await pool.query(
        `
        SELECT id, student_id, doc_type, original_filename, mime_type,
               size_bytes, status, review_notes, uploaded_at, reviewed_at
        FROM documents
        WHERE student_id = $1
        ORDER BY uploaded_at DESC, id DESC
        `,
        [auth.id]
      );
      return res.json({ documents: result.rows });
    } catch (error) {
      console.error("GET STUDENT DOCUMENTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load documents.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// scope: own interns only: s.supervisor_id = $1, bound to the signed-in supervisor's id (homes.test.cjs).
app.get(
  "/api/documents/supervisor",
  requireRole("supervisor"),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || auth.role !== "supervisor") {
      return res.status(401).json({ message: "Supervisor login is required." });
    }

    try {
      const result = await pool.query(
        `
        SELECT d.id, d.student_id, s.name AS student_name, d.doc_type,
               d.original_filename, d.mime_type, d.size_bytes, d.status,
               d.review_notes, d.uploaded_at, d.reviewed_at, d.version
        FROM documents d
        INNER JOIN students s ON s.student_id = d.student_id
        WHERE s.supervisor_id = $1
          AND s.is_active = TRUE
          -- A deliverable the coordinator reviews is not in the supervisor's queue,
          -- and a restricted (health or clearance) document is never shown (migration 078).
          AND NOT ${coordinatorReviews("d")}
          AND NOT ${restrictedDocument("d")}
        ORDER BY CASE WHEN d.status = 'Pending' THEN 0 ELSE 1 END,
                 d.uploaded_at DESC, d.id DESC
        `,
        [auth.id]
      );
      return res.json({ documents: result.rows });
    } catch (error) {
      console.error("GET SUPERVISOR DOCUMENTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load documents for review.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// Coordinator oversight: every submitted document, plus how far each active
// student is through the active OJT requirements. Read-only; reviewing a
// document stays with the student's supervisor.
// scope: studentScope() reads the reader's scope into the filters; documents and progress take scope.ofStudent / scope.sql; the requirement names carry no trainee (homes.test.cjs).
app.get(
  "/api/coordinator/documents",
  requireCoordinator,
  async (req, res) => {
    try {
      const scope = studentScope(req.query);
      if ("problem" in scope) return res.status(400).json({ message: scope.problem });
      const listed = scope.bind(
          `
          SELECT d.id, d.student_id, s.name AS student_name, s.program,
                 s.company, sup.name AS supervisor_name, d.doc_type,
                 d.original_filename, d.mime_type, d.size_bytes, d.status,
                 d.review_notes, d.uploaded_at, d.reviewed_at, d.version,
                 CASE WHEN ${coordinatorReviews("d")} THEN 'coordinator' ELSE 'supervisor' END AS reviewer_role,
                 -- Phase 2.4: the day its hard copy came in, if it has.
                 (SELECT TO_CHAR(h.received_on, 'YYYY-MM-DD') FROM hard_copies h
                   WHERE h.record_type = 'document' AND h.record_id = d.id) AS hard_copy_received_on
          FROM documents d
          LEFT JOIN students s ON s.student_id = d.student_id
          LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
          WHERE TRUE${scope.ofStudent("d.student_id")}
          ORDER BY d.uploaded_at DESC, d.id DESC
          `
      );
      const [documents, progress, requirements] = await Promise.all([
        listQuery(req, { order: "uploaded_at DESC, id DESC", search: ["student_name", "student_id", "doc_type", "original_filename", "company"], status: "status", date: "uploaded_at" }, listed.text, listed.values),
        scope.query(
          `
          SELECT s.student_id, s.name, s.program, s.company,
                 sup.name AS supervisor_name,
                 MAX(col.name) AS college, MAX(prog.name) AS program_name,
                 MAX(CASE WHEN blk.id IS NULL THEN NULL
                          ELSE bprog.short_code || ' ' || blk.year_level || UPPER(TRIM(blk.section)) END) AS block,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Approved')::int AS approved,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Pending')::int AS pending,
                 COUNT(DISTINCT d.doc_type)
                   FILTER (WHERE d.status = 'Rejected')::int AS rejected,
                 COALESCE(
                   ARRAY_AGG(DISTINCT d.doc_type)
                     FILTER (WHERE d.status = 'Approved'),
                   '{}'
                 ) AS approved_types,
                 -- The documents asked of this student: not every requirement is everyone's.
                 ARRAY(
                   SELECT r.name FROM ojt_requirements r
                   WHERE r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")}
                   ORDER BY r.sort_order, r.name
                 ) AS asked_types
          FROM students s
          LEFT JOIN supervisors sup ON sup.supervisor_id = s.supervisor_id
          LEFT JOIN programs prog ON prog.id = s.program_id
          LEFT JOIN colleges col ON col.id = prog.college_id
          LEFT JOIN blocks blk ON blk.id = s.block_id
          LEFT JOIN programs bprog ON bprog.id = blk.program_id
          LEFT JOIN documents d
            ON d.student_id = s.student_id
           AND d.doc_type IN (
             SELECT name FROM ojt_requirements r WHERE r.is_active = TRUE AND ${oneOff("r")}
           )
          WHERE s.is_active = TRUE${scope.sql}
          GROUP BY s.student_id, s.name, s.program, s.company, sup.name, s.program_id, s.block_id, s.sex
          ORDER BY s.name
          `
        ),
        pool.query(
          `SELECT name FROM ojt_requirements r
           WHERE r.is_active = TRUE AND ${oneOff("r")} ORDER BY sort_order, name`
        ),
      ]);

      const requirementNames: string[] = requirements.rows.map(
        (row) => row.name
      );
      return res.json({
        requirements: requirementNames,
        documents: documents.rows,
        ...documents.page,
        students: progress.rows.map((row) => ({
          student_id: row.student_id,
          name: row.name,
          program: row.program,
          company: row.company,
          supervisor_name: row.supervisor_name,
          college: row.college,
          program_name: row.program_name,
          block: row.block,
          // Counted over what is asked of this student.
          approved: (row.asked_types as string[]).filter((name) => row.approved_types.includes(name)).length,
          pending: row.pending,
          rejected: row.rejected,
          required: (row.asked_types as string[]).length,
          missing: (row.asked_types as string[]).filter(
            (name) => !row.approved_types.includes(name)
          ),
        })),
      });
    } catch (error) {
      console.error("GET COORDINATOR DOCUMENTS ERROR:", error);
      return res.status(500).json({
        message: "Failed to load submitted documents.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.patch(
  "/api/documents/:documentId/review",
  // The supervisor reviews their interns' documents. The coordinator may
  // review only for a student who has no active supervisor to do it.
  requireRole(["supervisor", "coordinator"]),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth || (auth.role !== "supervisor" && auth.role !== "coordinator")) {
      return res.status(401).json({ message: "Supervisor login is required." });
    }

    const documentId = Number(req.params.documentId);
    const status = req.body.status;
    const reviewNotes = String(req.body.review_notes || "").trim();
    if (
      !Number.isSafeInteger(documentId) ||
      documentId < 1 ||
      !["Approved", "Rejected"].includes(status)
    ) {
      return res.status(400).json({ message: "Invalid document review." });
    }
    if (status === "Rejected" && !reviewNotes) {
      return res.status(400).json({
        message: "A reason is required when rejecting a document.",
      });
    }

    try {
      // Iteration 12: decided by someone else since it was opened? Say so, with how it is now.
      const stale = await staleDecision(pool, "document", documentId, req.body, auth);
      if (stale) return res.status(409).json(stale);
      const result = await pool.query(
        `
        UPDATE documents d
        SET status = $1,
            review_notes = $2,
            reviewed_by_supervisor_id = CASE WHEN $5::text = 'supervisor' THEN $3 ELSE NULL END,
            reviewed_at = NOW()
        FROM students s
        WHERE d.id = $4
          AND s.student_id = d.student_id
          AND d.status = 'Pending'
          AND (
            ($5::text = 'supervisor' AND s.supervisor_id = $3 AND NOT ${coordinatorReviews("d")})
            OR (
              $5::text = 'coordinator'
              AND (
                -- A deliverable the coordinator reviews, or a student with nobody else to review theirs.
                ${coordinatorReviews("d")}
                OR NOT EXISTS (
                  SELECT 1 FROM supervisors sup
                  WHERE sup.supervisor_id = s.supervisor_id AND sup.is_active = TRUE
                )
              )
            )
          )
        RETURNING d.id, d.student_id, d.doc_type, d.status, d.review_notes,
                  d.reviewed_at
        `,
        [
          status,
          reviewNotes || null,
          auth.id,
          documentId,
          auth.role,
        ]
      );

      if (result.rows.length === 0) {
        const current = await pool.query<{ status: string; coordinators: boolean }>(
          `SELECT d.status, ${coordinatorReviews("d")} AS coordinators
           FROM documents d JOIN students s ON s.student_id = d.student_id
           WHERE d.id = $1 AND ($3::text = 'coordinator' OR s.supervisor_id = $2)`,
          [documentId, auth.id, auth.role]
        );
        if (current.rows.length > 0) {
          return res.status(409).json({
            message:
              current.rows[0].status !== "Pending"
                ? "This document is no longer waiting for review. It was already reviewed."
                : current.rows[0].coordinators
                  ? "The OJT coordinator reviews this requirement."
                  : "This student has an active supervisor, who reviews their documents.",
          });
        }
        return res.status(404).json({
          message: "Pending document not found for your assigned interns.",
        });
      }

      const document = result.rows[0];
      // One week of a weekly deliverable says what its file says.
      await syncItemWithDocument(pool, document.id).catch((error) =>
        console.error("SYNC DELIVERABLE ITEM ERROR:", error)
      );
      await createNotification({
        studentId: document.student_id,
        entity: { type: "document", id: document?.id },
        title: `Document ${status.toLowerCase()}`,
        message: reviewNotes
          ? `${document.doc_type}: ${reviewNotes}`
          : `${document.doc_type} was approved.`,
        type: "document",
      });

      return res.json({ message: "Document review saved.", document });
    } catch (error) {
      console.error("REVIEW STUDENT DOCUMENT ERROR:", error);
      return res.status(500).json({
        message: "Failed to save document review.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/documents/:documentId/file",
  requireRole(["student", "supervisor", "coordinator", "director"]),
  async (req, res) => {
    const auth = (req as AuthedRequest).auth;
    if (!auth) {
      return res.status(401).json({ message: "Login is required." });
    }

    const documentId = Number(req.params.documentId);
    if (!Number.isSafeInteger(documentId) || documentId < 1) {
      return res.status(400).json({ message: "Invalid document ID." });
    }

    try {
      const result = await pool.query(
        `
        SELECT d.file_path, d.original_filename, d.mime_type, d.student_id, d.doc_type,
               ${restrictedDocument("d")} AS restricted
        FROM documents d
        LEFT JOIN students s ON s.student_id = d.student_id
        WHERE d.id = $1
          AND (
            ($2 = 'student' AND d.student_id = $3)
            -- A supervisor never opens a restricted (health or clearance) document.
            OR ($2 = 'supervisor' AND s.supervisor_id = $3 AND NOT ${restrictedDocument("d")})
            OR $2 = 'coordinator'
            -- Phase 1.6: the OJT Director reads every record (and every restricted opening is audited).
            OR $2 = 'director'
          )
        `,
        [documentId, auth.role, auth.id]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Document not found." });
      }

      const fileName = path.basename(result.rows[0].file_path);
      const downloadName = String(result.rows[0].original_filename)
        .replace(/[\r\n"]/g, "_")
        .trim();
      const file = await readPrivateFile(fileName);
      // For the audit log: a coordinator opening any document, and anyone
      // opening a restricted one, every time (services/audit.ts).
      res.locals.auditNote = {
        student_id: result.rows[0].student_id,
        doc_type: result.rows[0].doc_type,
        restricted: result.rows[0].restricted === true,
      };
      return res
        .type(file.contentType || result.rows[0].mime_type)
        .attachment(downloadName)
        .send(file.buffer);
    } catch (error) {
      console.error("GET STUDENT DOCUMENT FILE ERROR:", error);
      const statusCode =
        typeof error === "object" && error !== null && "statusCode" in error
          ? Number(error.statusCode)
          : 0;
      return res.status(statusCode === 404 ? 404 : 500).json({
        message:
          statusCode === 404
            ? "Document file is unavailable."
            : "Failed to retrieve document.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

app.get(
  "/api/uploads/:filename",
  requireRole(["coordinator", "supervisor", "student"]),
  async (request, res) => {
    const req = request as AuthedRequest;
    const auth = req.auth;
    const filename = req.params.filename;

    if (
      !auth ||
      typeof filename !== "string" ||
      filename !== path.basename(filename) ||
      !/^(?:\d+-[a-f0-9]{12}|\d+-\d+|[a-f0-9-]{36})\.[a-z0-9]{1,10}$/i.test(filename) ||
      filename.includes("\0")
    ) {
      return res.status(400).json({ message: "Invalid uploaded file name." });
    }

    const storedPath = `/uploads/${filename}`;

    try {
      // Phase 1.6: a scoped coordinator opens only their own students' files (values $4, $5).
      const scopeForUploads = scopeCondition("concerning.student_id", 3);
      const uploadScopeValues = scopeForUploads.values;
      const uploadScope = (studentColumn: string) =>
        scopeForUploads.sql
          ? ` AND EXISTS (SELECT 1 FROM (SELECT ${studentColumn} AS student_id) concerning WHERE TRUE${scopeForUploads.sql})`
          : "";
      // A concern's evidence: the concern inside the scope (concernScopeSql), the same values.
      const concernUploadScope = concernScopeCondition("c", 3).sql;
      const result = await pool.query(
        `
        SELECT
          (
            EXISTS (
              SELECT 1
              FROM attendance a
              WHERE a.image_url = $2
                AND (
                  ($1 = 'coordinator'${uploadScope("a.student_id")})
                  OR
                  ($1 = 'student' AND a.student_id = $3)
                  OR (
                    $1 = 'supervisor'
                    AND EXISTS (
                      SELECT 1
                      FROM students s
                      WHERE s.student_id = a.student_id
                        AND s.supervisor_id = $3
                    )
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM tasks t
              WHERE (t.submission_file = $2 OR t.attachment_file = $2)
                AND (
                  ($1 = 'coordinator'${uploadScope("t.student_id")})
                  OR
                  ($1 = 'student' AND t.student_id = $3 AND ${released("t.")})
                  OR (
                    $1 = 'supervisor'
                    AND EXISTS (
                      SELECT 1 FROM students s
                      WHERE s.student_id = t.student_id AND s.supervisor_id = $3
                    )
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM complaints c
              WHERE c.evidence_url = $2
                AND (
                  ($1 = 'coordinator'${concernUploadScope})
                  OR
                  ($1 = 'student' AND c.student_id = $3)
                  OR ($1 = 'supervisor' AND c.filed_by_supervisor_id = $3)
                )
            )
          ) AS authorized
        `,
        [auth.role, storedPath, auth.id, ...uploadScopeValues]
      );

      if (!result.rows[0]?.authorized) {
        return res.status(404).json({ message: "Uploaded file not found." });
      }

      // Plan D Task 10: opening a restricted document writes an access log row.
      const restricted = await pool.query<{ id: number; doc_type: string; student_id: string }>(
        `SELECT d.id::int AS id, d.doc_type, d.student_id
         FROM documents d
         WHERE (d.file_path = $1 OR d.file_path = $2) AND ${restrictedDocument("d")}
         LIMIT 1`,
        [filename, storedPath]
      );
      if (restricted.rows.length > 0) {
        const doc = restricted.rows[0];
        void recordRestrictedDocumentAccess(pool, {
          actorRole: auth.role,
          actorId: String(auth.id),
          documentId: doc.id,
          docType: doc.doc_type,
          studentId: doc.student_id,
        }).catch(() => undefined);
      }

      const file = await readPrivateFile(filename);
      return res
        .type(file.contentType || "application/octet-stream")
        .attachment(filename)
        .send(file.buffer);
    } catch (error) {
      console.error("GET AUTHORIZED UPLOAD ERROR:", error);
      const statusCode =
        typeof error === "object" && error !== null && "statusCode" in error
          ? Number(error.statusCode)
          : 0;
      return res.status(statusCode === 404 ? 404 : 500).json({
        message:
          statusCode === 404
            ? "Uploaded file is unavailable."
            : "Failed to retrieve uploaded file.",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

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
registerMessageRoutes(app, { pool, requireRole, createNotification });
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
