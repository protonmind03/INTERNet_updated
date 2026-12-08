import type { Express, Request, RequestHandler } from "express";
import type { Pool } from "pg";

/*
|--------------------------------------------------------------------------
| OFFLINE DAILY & WEEKLY REPORT ENDPOINTS (Plan E Task 1)
|--------------------------------------------------------------------------
|
| Accepts queued submissions from a trainee's device with an idempotencyKey:
|   POST /api/offline/daily-report   -> accepted | duplicate | 409 conflict
|   POST /api/offline/weekly-report  -> accepted | duplicate | 409 conflict
|
| - Same (student, idempotencyKey) always replays as 200 { status: "duplicate" }
| - Different key for an already-submitted date/week returns 409 { status: "conflict",
|   reason: "already_submitted" | "already_noted", server } so the UI can show both
|   versions without losing typed work.
| - Preserves the trainee's chosen date/weekStart verbatim (never overwritten with
|   the server's "today", protecting against skewed phone clocks).
|
*/

type AuthedRequest = Request & {
  auth?: { id: string; role: string };
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function cleanKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 128) return null;
  return trimmed;
}

export function registerOfflineReportRoutes(
  app: Express,
  {
    pool,
    requireRole,
  }: {
    pool: Pool;
    requireRole: (role: string | string[]) => RequestHandler;
  }
) {
  app.post("/api/offline/daily-report", requireRole("student"), async (req, res) => {
    const auth = (req as AuthedRequest).auth!;
    const idempotencyKey = cleanKey(req.body?.idempotencyKey);
    const date = typeof req.body?.date === "string" ? req.body.date.trim() : "";
    const bodyText = String(req.body?.body ?? req.body?.summary ?? "").trim();

    if (!idempotencyKey) {
      return res.status(400).json({ error: "A valid idempotencyKey (8–128 characters) is required." });
    }
    if (!isValidIsoDate(date)) {
      return res.status(400).json({ error: "Provide a valid date (YYYY-MM-DD)." });
    }
    if (!bodyText || bodyText.length > 10000) {
      return res.status(400).json({ error: "Write the daily report body (1 to 10,000 characters)." });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Idempotency replay check
      const ledger = await client.query<{ response: { id: number; report: unknown } }>(
        `SELECT response FROM offline_action_ledger
         WHERE client_request_id = $1 AND student_id = $2 AND action = 'daily_report'`,
        [idempotencyKey, auth.id]
      );
      if (ledger.rows.length > 0) {
        await client.query("COMMIT");
        const cached = ledger.rows[0].response;
        return res.status(200).json({ status: "duplicate", id: cached.id, report: cached.report });
      }

      // 2. Conflict check (same student + date already submitted under another key)
      const existing = await client.query<{
        id: number;
        student_id: string;
        report_date: string;
        summary: string | null;
        updated_at: string;
      }>(
        `SELECT id, student_id, TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date, summary, updated_at
         FROM daily_reports
         WHERE student_id = $1 AND report_date = $2::date`,
        [auth.id, date]
      );
      if (existing.rows.length > 0) {
        await client.query("COMMIT");
        return res.status(409).json({
          status: "conflict",
          reason: "already_submitted",
          server: existing.rows[0],
        });
      }

      // 3. Accept and preserve the trainee's exact chosen date
      const inserted = await client.query<{
        id: number;
        student_id: string;
        report_date: string;
        summary: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `INSERT INTO daily_reports (student_id, report_date, summary)
         VALUES ($1, $2::date, $3)
         RETURNING id, student_id, TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date, summary, created_at, updated_at`,
        [auth.id, date, bodyText]
      );
      const report = inserted.rows[0];

      await client.query(
        `INSERT INTO offline_action_ledger (client_request_id, student_id, attendance_id, action, occurred_at, response)
         VALUES ($1, $2, NULL, 'daily_report', NOW(), $3::jsonb)`,
        [idempotencyKey, auth.id, JSON.stringify({ id: report.id, report })]
      );

      await client.query("COMMIT");
      return res.status(200).json({ status: "accepted", id: report.id, report });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("OFFLINE DAILY REPORT ERROR:", error);
      return res.status(500).json({ error: "Failed to save offline daily report." });
    } finally {
      client.release();
    }
  });

  app.post("/api/offline/weekly-report", requireRole("student"), async (req, res) => {
    const auth = (req as AuthedRequest).auth!;
    const idempotencyKey = cleanKey(req.body?.idempotencyKey);
    const weekStart = typeof req.body?.weekStart === "string" ? req.body.weekStart.trim() : "";

    let activities = typeof req.body?.activities === "string" ? req.body.activities.trim() : "";
    let learnings = typeof req.body?.learnings === "string" ? req.body.learnings.trim() : "";
    const challenges = typeof req.body?.challenges === "string" ? req.body.challenges.trim() : null;

    if (!activities && Array.isArray(req.body?.entries)) {
      activities = req.body.entries.map((e: unknown) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n");
    }
    if (!learnings && activities) {
      learnings = "Submitted via offline queue.";
    }

    if (!idempotencyKey) {
      return res.status(400).json({ error: "A valid idempotencyKey (8–128 characters) is required." });
    }
    if (!isValidIsoDate(weekStart)) {
      return res.status(400).json({ error: "Provide a valid weekStart date (YYYY-MM-DD)." });
    }
    if (!activities || activities.length > 20000) {
      return res.status(400).json({ error: "Write the weekly activities (1 to 20,000 characters)." });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Idempotency replay check
      const ledger = await client.query<{ response: { id: number; journal: unknown } }>(
        `SELECT response FROM offline_action_ledger
         WHERE client_request_id = $1 AND student_id = $2 AND action = 'weekly_report'`,
        [idempotencyKey, auth.id]
      );
      if (ledger.rows.length > 0) {
        await client.query("COMMIT");
        const cached = ledger.rows[0].response;
        return res.status(200).json({ status: "duplicate", id: cached.id, journal: cached.journal });
      }

      // 2. Conflict check (same student + weekStart)
      const existing = await client.query<{
        id: number;
        student_id: string;
        week_start: string;
        activities: string;
        learnings: string;
        challenges: string | null;
        status: string;
        reviewed_by_supervisor_id: string | null;
        reviewed_at: string | null;
        updated_at: string;
      }>(
        `SELECT id, student_id, TO_CHAR(week_start, 'YYYY-MM-DD') AS week_start,
                activities, learnings, challenges, status, reviewed_by_supervisor_id, reviewed_at, updated_at
         FROM journals
         WHERE student_id = $1 AND week_start = $2::date`,
        [auth.id, weekStart]
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        const noted =
          Boolean(row.reviewed_at) ||
          Boolean(row.reviewed_by_supervisor_id) ||
          ["noted", "approved", "reviewed"].includes(String(row.status || "").toLowerCase());
        await client.query("COMMIT");
        return res.status(409).json({
          status: "conflict",
          reason: noted ? "already_noted" : "already_submitted",
          server: row,
        });
      }

      // 3. Accept and preserve the exact chosen weekStart
      const inserted = await client.query<{
        id: number;
        student_id: string;
        week_start: string;
        activities: string;
        learnings: string;
        challenges: string | null;
        status: string;
        submitted_at: string;
        updated_at: string;
      }>(
        `INSERT INTO journals (student_id, week_start, activities, learnings, challenges, status)
         VALUES ($1, $2::date, $3, $4, $5, 'Submitted')
         RETURNING id, student_id, TO_CHAR(week_start, 'YYYY-MM-DD') AS week_start,
                   activities, learnings, challenges, status, submitted_at, updated_at`,
        [auth.id, weekStart, activities, learnings, challenges]
      );
      const journal = inserted.rows[0];

      await client.query(
        `INSERT INTO offline_action_ledger (client_request_id, student_id, attendance_id, action, occurred_at, response)
         VALUES ($1, $2, NULL, 'weekly_report', NOW(), $3::jsonb)`,
        [idempotencyKey, auth.id, JSON.stringify({ id: journal.id, journal })]
      );

      await client.query("COMMIT");
      return res.status(200).json({ status: "accepted", id: journal.id, journal });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("OFFLINE WEEKLY REPORT ERROR:", error);
      return res.status(500).json({ error: "Failed to save offline weekly report." });
    } finally {
      client.release();
    }
  });
}
