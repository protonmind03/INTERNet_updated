import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import type express from "express";
import type { Pool } from "pg";
import { changeOjtSetting, isOjtSettingKey, OJT_SETTINGS, readOjtSettings } from "../services/ojtSettings";
import { BCRYPT_ROUNDS } from "../services/passwordHash";
import { generateOneTimePassword, markOtpIssued } from "../ops/otp";
import {
  createDataRequest,
  exportSubjectZip,
  isDataRequestKind,
  isSubjectKind,
  listDataRequests,
  processDeletionRequest,
} from "../ops/privacy";
import { referenceCache } from "../ops/refCache";

/*
|--------------------------------------------------------------------------
| OPS CENTER ROUTES: SETTINGS, CAMPUS WIZARD, PRIVACY, FEEDBACK, WHATS-NEW
| (Plan D Task 10)
|--------------------------------------------------------------------------
*/

type AuthedReq = express.Request & { auth?: { role: string; id: string } };
const ALLOWED_ROLES = new Set(["student", "supervisor", "coordinator", "instructor", "director", "admin", "guest", "unknown"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readWhatsNew(): { version: string; title: string; items: string[] } {
  const candidates = [
    path.resolve(__dirname, "..", "..", "..", "CHANGES.md"),
    path.resolve(process.cwd(), "..", "CHANGES.md"),
    path.resolve(process.cwd(), "CHANGES.md"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/);
    let title = "What's new in INTERNet";
    const items: string[] = [];
    let inFirstSection = false;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        if (inFirstSection) break;
        inFirstSection = true;
        title = line.replace(/^##\s+/, "").trim();
        continue;
      }
      if (inFirstSection) {
        const bullet = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)/);
        if (bullet && items.length < 6) {
          items.push(bullet[1].trim().slice(0, 220));
        }
      }
    }
    return {
      version: title.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48) || "latest",
      title,
      items,
    };
  }
  return { version: "latest", title: "What's new in INTERNet", items: [] };
}

export function registerOpsCenterRoutes(
  app: express.Express,
  deps: {
    pool: Pool;
    requireAdmin: express.RequestHandler;
    createRateLimiter: (max: number, windowMs: number) => (key: string) => boolean;
  }
): void {
  const { pool, requireAdmin } = deps;

  /* 1. Settings center (TTL-cached 60 s, validated, audited) */
  app.get("/api/admin/settings", requireAdmin, async (_req, res) => {
    try {
      const settings = await referenceCache.getOrLoad("settings", () => readOjtSettings(pool));
      const metadata = Object.fromEntries(
        Object.entries(OJT_SETTINGS).map(([key, def]) => [key, { label: def.label, fallback: def.fallback }])
      );
      return res.json({ settings, metadata });
    } catch (error) {
      console.error("ADMIN READ SETTINGS ERROR:", error);
      return res.status(500).json({ message: "Failed to load system settings." });
    }
  });

  app.put("/api/admin/settings/:key", requireAdmin, async (req, res) => {
    const key = String(req.params.key || "");
    if (!isOjtSettingKey(key)) {
      return res.status(404).json({ message: `Unknown setting '${key}'.` });
    }
    const auth = (req as AuthedReq).auth!;
    try {
      const result = await changeOjtSetting(pool, key, req.body?.value, String(auth.id));
      if ("problem" in result) {
        return res.status(400).json({ message: result.problem });
      }
      referenceCache.invalidate("settings");
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('admin', $1, 'admin_setting_updated', 'ojt_setting', $2, $3::jsonb)`,
        [String(auth.id), key, JSON.stringify({ old: result.old, value: result.value })]
      );
      return res.json({ key, value: result.value, old: result.old, label: result.label });
    } catch (error) {
      console.error("ADMIN UPDATE SETTING ERROR:", error);
      return res.status(500).json({ message: "Failed to save setting." });
    }
  });

  /* 2. Campus onboarding wizard */
  app.post("/api/admin/campuses/onboard", requireAdmin, async (req, res) => {
    const auth = (req as AuthedReq).auth!;
    const body = (req.body || {}) as Record<string, unknown>;
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const colleges = Array.isArray(body.colleges) ? body.colleges : [];
    const coord = (body.coordinator || {}) as Record<string, unknown>;
    const coordId = typeof coord.id === "string" ? coord.id.trim() : "";
    const coordName = typeof coord.name === "string" ? coord.name.trim() : "";
    const coordEmail = typeof coord.email === "string" ? coord.email.trim().toLowerCase() : "";

    if (!/^[A-Z]{2,4}$/.test(code) || name.length < 2 || name.length > 120) {
      return res.status(400).json({ message: "Campus code (2-4 uppercase letters) and name (2-120 chars) are required." });
    }
    if (!coordId || !coordName || !EMAIL_RE.test(coordEmail)) {
      return res.status(400).json({ message: "First coordinator ID, name, and valid email are required." });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const campusRow = (
        await client.query<{ id: number; code: string; name: string }>(
          `INSERT INTO campuses (code, name) VALUES ($1, $2) RETURNING id, code, name`,
          [code, name]
        )
      ).rows[0];

      let collegesCreated = 0;
      let programsCreated = 0;
      for (const rawCol of colleges) {
        const col = (rawCol || {}) as Record<string, unknown>;
        const colName = typeof col.name === "string" ? col.name.trim() : "";
        const colCode = typeof col.code === "string" ? col.code.trim().slice(0, 20) : null;
        if (colName.length < 2) continue;
        const colRow = (
          await client.query<{ id: number }>(
            `INSERT INTO colleges (name, short_name, campus_id) VALUES ($1, $2, $3) RETURNING id`,
            [colName, colCode, campusRow.id]
          )
        ).rows[0];
        collegesCreated++;

        const programs = Array.isArray(col.programs) ? col.programs : [];
        for (const rawProg of programs) {
          const prog = (rawProg || {}) as Record<string, unknown>;
          const progName = typeof prog.name === "string" ? prog.name.trim() : "";
          const progCode = typeof prog.code === "string" ? prog.code.trim().slice(0, 20) : "";
          const reqHours = Number.isInteger(Number(prog.requiredHours)) ? Number(prog.requiredHours) : 180;
          if (progName.length < 2 || progCode.length < 2) continue;
          await client.query(
            `INSERT INTO programs (college_id, name, short_code, required_hours, campus_id)
             VALUES ($1, $2, $3, $4, $5)`,
            [colRow.id, progName, progCode, reqHours, campusRow.id]
          );
          programsCreated++;
        }
      }

      const otp = generateOneTimePassword();
      const otpHash = await bcrypt.hash(otp, BCRYPT_ROUNDS);
      await client.query(
        `INSERT INTO coordinators (coordinator_id, email, password, name, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, TRUE, TRUE)`,
        [coordId, coordEmail, otpHash, coordName]
      );
      await client.query(
        `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
         VALUES ('faculty', $1, 'coordinator', 'campus', $2)
         ON CONFLICT DO NOTHING`,
        [coordId, campusRow.id]
      );
      await client.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('admin', $1, 'campus_onboarded', 'campus', $2, $3::jsonb)`,
        [
          String(auth.id),
          String(campusRow.id),
          JSON.stringify({ code, name, colleges: collegesCreated, programs: programsCreated, coordinator_id: coordId }),
        ]
      );
      await client.query("COMMIT");

      markOtpIssued("coordinator", coordId);
      referenceCache.invalidate();
      return res.status(201).json({
        campus: campusRow,
        collegesCreated,
        programsCreated,
        coordinator: { id: coordId, email: coordEmail, oneTimePassword: otp },
      });
    } catch (error) {
      await client.query("ROLLBACK");
      const pgCode = (error as { code?: string }).code;
      if (pgCode === "23505") {
        return res.status(409).json({ message: "Campus code, college, program, or coordinator already exists." });
      }
      console.error("CAMPUS ONBOARD ERROR:", error);
      return res.status(500).json({ message: "Failed to onboard campus." });
    } finally {
      client.release();
    }
  });

  /* 3. Privacy data-subject requests (RA 10173) */
  app.get("/api/admin/privacy/requests", requireAdmin, async (_req, res) => {
    try {
      return res.json({ requests: await listDataRequests(pool) });
    } catch (error) {
      console.error("LIST PRIVACY REQUESTS ERROR:", error);
      return res.status(500).json({ message: "Failed to load privacy requests." });
    }
  });

  app.post("/api/admin/privacy/requests", requireAdmin, async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isSubjectKind(body.subjectKind) || !isDataRequestKind(body.kind)) {
      return res.status(400).json({ message: "Valid subjectKind and kind (export|delete) are required." });
    }
    const subjectId = typeof body.subjectId === "string" ? body.subjectId.trim() : "";
    if (!subjectId) return res.status(400).json({ message: "subjectId is required." });
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    try {
      const created = await createDataRequest(pool, {
        subjectKind: body.subjectKind,
        subjectId,
        kind: body.kind,
        reason,
      });
      return res.status(201).json({ request: created });
    } catch (error) {
      console.error("CREATE PRIVACY REQUEST ERROR:", error);
      return res.status(500).json({ message: "Failed to create privacy request." });
    }
  });

  app.post("/api/admin/privacy/requests/:id/export", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: "Privacy request not found." });
    const auth = (req as AuthedReq).auth!;
    try {
      const found = await pool.query<{ subject_kind: string; subject_id: string }>(
        `SELECT subject_kind, subject_id FROM data_requests WHERE id = $1`,
        [id]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Privacy request not found." });
      const row = found.rows[0];
      if (!isSubjectKind(row.subject_kind)) return res.status(400).json({ message: "Unsupported subject kind." });
      const zip = await exportSubjectZip(pool, { subjectKind: row.subject_kind, subjectId: row.subject_id });
      await pool.query(
        `UPDATE data_requests SET status = 'completed', handled_by = $2, completed_at = NOW() WHERE id = $1`,
        [id, String(auth.id)]
      );
      await pool.query(
        `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
         VALUES ('admin', $1, 'data_export_completed', 'data_request', $2, $3::jsonb)`,
        [String(auth.id), String(id), JSON.stringify({ subject_kind: row.subject_kind, subject_id: row.subject_id })]
      );
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="data-export-${id}.zip"`);
      return res.status(200).send(zip);
    } catch (error) {
      console.error("EXPORT PRIVACY ZIP ERROR:", error);
      return res.status(500).json({ message: "Failed to export subject data." });
    }
  });

  app.post("/api/admin/privacy/requests/:id/delete", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: "Privacy request not found." });
    const auth = (req as AuthedReq).auth!;
    try {
      const result = await processDeletionRequest(pool, id, { role: "admin", id: String(auth.id) });
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message });
      }
      return res.json({ status: "completed", message: "Data deletion completed." });
    } catch (error) {
      console.error("DELETE PRIVACY SUBJECT ERROR:", error);
      return res.status(500).json({ message: "Failed to process deletion request." });
    }
  });

  /* 4. Anonymous beta feedback board + What's-new banner */
  const feedbackAllowed = deps.createRateLimiter(10, 10 * 60_000);
  app.post("/api/feedback", async (req, res) => {
    if (!feedbackAllowed(req.ip || "unknown")) {
      return res.status(429).json({ message: "Too many feedback submissions. Try again later." });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (message.length < 5 || message.length > 1000) {
      return res.status(400).json({ message: "Feedback must be 5 to 1,000 characters." });
    }
    const rawRole = typeof body.role === "string" ? body.role.trim().toLowerCase() : "unknown";
    const role = ALLOWED_ROLES.has(rawRole) ? rawRole : "unknown";
    const route = typeof body.route === "string" ? body.route.split("?")[0].trim().slice(0, 200) : "";
    const appVersion = typeof body.appVersion === "string" ? body.appVersion.trim().slice(0, 40) : "";
    const category = typeof body.category === "string" ? body.category.trim().slice(0, 40) || "general" : "general";

    try {
      const inserted = await pool.query<{ id: number; created_at: string }>(
        `INSERT INTO feedback_items (role, route, app_version, category, message)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::int AS id, created_at`,
        [role, route, appVersion, category, message]
      );
      return res.status(201).json({
        id: inserted.rows[0].id,
        created_at: inserted.rows[0].created_at,
        message: "Thank you for your feedback.",
      });
    } catch (error) {
      console.error("CREATE FEEDBACK ERROR:", error);
      return res.status(500).json({ message: "Failed to save feedback." });
    }
  });

  app.get("/api/admin/feedback", requireAdmin, async (_req, res) => {
    try {
      const found = await pool.query(
        `SELECT id::int AS id, role, route, app_version, category, message, status, created_at
         FROM feedback_items
         ORDER BY created_at DESC, id DESC
         LIMIT 200`
      );
      return res.json({ items: found.rows });
    } catch (error) {
      console.error("LIST FEEDBACK ERROR:", error);
      return res.status(500).json({ message: "Failed to load feedback." });
    }
  });

  app.patch("/api/admin/feedback/:id", requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const status = typeof req.body?.status === "string" ? req.body.status.trim() : "";
    if (!Number.isInteger(id) || id <= 0 || !["open", "reviewed", "closed"].includes(status)) {
      return res.status(400).json({ message: "Valid feedback id and status (open|reviewed|closed) are required." });
    }
    try {
      const updated = await pool.query(
        `UPDATE feedback_items SET status = $2 WHERE id = $1 RETURNING id::int AS id, status`,
        [id, status]
      );
      if (updated.rows.length === 0) return res.status(404).json({ message: "Feedback item not found." });
      return res.json(updated.rows[0]);
    } catch (error) {
      console.error("UPDATE FEEDBACK ERROR:", error);
      return res.status(500).json({ message: "Failed to update feedback." });
    }
  });

  app.get("/api/whats-new", async (_req, res) => {
    try {
      const notes = await referenceCache.getOrLoad("whats_new", async () => readWhatsNew());
      return res.json(notes);
    } catch {
      return res.json({ version: "latest", title: "What's new in INTERNet", items: [] });
    }
  });
}
