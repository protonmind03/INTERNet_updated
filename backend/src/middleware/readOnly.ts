import type express from "express";
import type { Pool } from "pg";
import { FLAG_META, flagEnabled, type FlagKey, type KillModule } from "../ops/flags";

/*
|--------------------------------------------------------------------------
| READ-ONLY MODE & MODULE KILL SWITCHES (Plan D, Task 2)
|--------------------------------------------------------------------------
|
| - When `read_only` is on, reads (GET/HEAD/OPTIONS), sign-in/auth routes,
|   and the admin's own flags/notice controls stay open so the administrator
|   can always sign in and turn read-only mode back off. All other writes
|   receive 503 { message, code: "READ_ONLY", retryAfter: 300 }.
| - When a module kill switch (`kill.<module>`) is on, writes to that module
|   receive 503 { message, code: "MODULE_PAUSED", module, retryAfter: 300 }.
|   The PWA offline queue treats 503 as a temporary pause and keeps the step.
|
*/

const RETRY_AFTER_SECONDS = 300;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Routes that remain writable even when read_only mode is enabled. */
function isReadOnlyExempt(pathname: string): boolean {
  return (
    pathname.startsWith("/api/login/") ||
    pathname === "/api/logout" ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/api/passkeys/") ||
    pathname === "/api/admin/flags" ||
    pathname.startsWith("/api/admin/flags/") ||
    pathname === "/api/admin/security" ||
    pathname === "/api/admin/notice"
  );
}

/** Maps a write request path to its kill-switch module, if any. */
function moduleForWritePath(pathname: string): KillModule | null {
  if (pathname === "/api/attendance" || pathname.startsWith("/api/attendance/")) return "timein";
  if (pathname === "/api/journals" || pathname.startsWith("/api/journals/") || pathname.startsWith("/api/instructor/journals/")) {
    return "journals";
  }
  if (
    pathname === "/api/documents" ||
    pathname.startsWith("/api/documents/") ||
    pathname === "/api/attachments" ||
    pathname.startsWith("/api/attachments/") ||
    pathname === "/api/uploads" ||
    pathname.startsWith("/api/uploads/")
  ) {
    return "uploads";
  }
  if (
    pathname === "/api/announcements" ||
    pathname.startsWith("/api/announcements/") ||
    pathname === "/api/coordinator/announcements" ||
    pathname.startsWith("/api/coordinator/announcements/") ||
    pathname === "/api/instructor/announcements" ||
    pathname.startsWith("/api/instructor/announcements/") ||
    pathname === "/api/director/announcements" ||
    pathname.startsWith("/api/director/announcements/")
  ) {
    return "announcements";
  }
  if (pathname === "/api/templates" || pathname.startsWith("/api/templates/")) return "templates";
  if (
    pathname === "/api/imports" ||
    pathname.startsWith("/api/imports/") ||
    pathname === "/api/coordinator/students/import" ||
    pathname === "/api/coordinator/supervisors/import"
  ) {
    return "imports";
  }
  return null;
}

/** Route-level guard for a specific module kill switch. */
export function assertModuleOn(pool: Pool, moduleKey: KillModule): express.RequestHandler {
  const flagKey = `kill.${moduleKey}` as FlagKey;
  return async (_req, res, next) => {
    if (await flagEnabled(pool, flagKey)) {
      res.setHeader("Retry-After", String(RETRY_AFTER_SECONDS));
      return res.status(503).json({
        message: FLAG_META[flagKey].pauseMessage,
        code: "MODULE_PAUSED",
        module: moduleKey,
        retryAfter: RETRY_AFTER_SECONDS,
      });
    }
    return next();
  };
}

/** Global `/api` guard for read-only maintenance mode and module kill switches. */
export function readOnlyMiddleware(pool: Pool): express.RequestHandler {
  return async (req, res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) return next();
    const pathname = req.path || req.originalUrl.split("?")[0];

    if (!isReadOnlyExempt(pathname) && (await flagEnabled(pool, "read_only"))) {
      res.setHeader("Retry-After", String(RETRY_AFTER_SECONDS));
      return res.status(503).json({
        message: FLAG_META.read_only.pauseMessage,
        code: "READ_ONLY",
        retryAfter: RETRY_AFTER_SECONDS,
      });
    }

    const mod = moduleForWritePath(pathname);
    if (mod) {
      const flagKey = `kill.${mod}` as FlagKey;
      if (await flagEnabled(pool, flagKey)) {
        res.setHeader("Retry-After", String(RETRY_AFTER_SECONDS));
        return res.status(503).json({
          message: FLAG_META[flagKey].pauseMessage,
          code: "MODULE_PAUSED",
          module: mod,
          retryAfter: RETRY_AFTER_SECONDS,
        });
      }
    }

    return next();
  };
}
