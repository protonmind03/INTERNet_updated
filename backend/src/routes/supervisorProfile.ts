import type express from "express";
import type { Pool } from "pg";
import { PRIVACY_NOTICE } from "../services/privacy";
import { FACT_COLUMNS, completeness, type SupervisorFacts } from "../services/profileCompleteness";
import { readSignature } from "./timeRecord";

/*
|--------------------------------------------------------------------------
| SUPERVISOR PROFILE (Plan B Task 9, design B section 8)
|--------------------------------------------------------------------------
|
| The supervisor's own profile (GET and PUT /api/supervisors/:id/profile, in
| server.ts) reads and writes through the helpers here; the routes below are
| the new ones:
|
| PUT   /api/supervisors/:supervisorId/signature
|   The supervisor's e-signature specimen, drawn on the same pad as a
|   trainee's. It is kept as a private file; the profile says only whether
|   one is on file. FM-13 cannot be signed without it.
| PATCH /api/coordinator/supervisors/:supervisorId/verification
|   The coordinator's side: the Coordinator-Verified fields (signing
|   authority with the designation letter's reference, valid ID seen,
|   orientation date, MOA reference) and the status: verify, suspend or
|   restore (back to unverified). A supervisor outside the coordinator's
|   scope is "not found", the same as one that does not exist, before the
|   body is read (auth/scope.ts SUPERVISOR_ROUTES). A suspended supervisor
|   approves nothing (requireRole in server.ts).
|
*/

type Authed = express.Request & { auth?: { role: string; id: string } };

type Dependencies = {
  pool: Pool;
  requireRole: (roles: string | string[]) => express.RequestHandler;
  requireCoordinator: express.RequestHandler;
  savePrivateFile: (file: Express.Multer.File) => Promise<string>;
  deletePrivateFile: (fileName: string) => Promise<void>;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const given = (input: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(input, key);

/** What the supervisor's own profile page shows beyond name, email and department. */
const PROFILE_COLUMNS = `job_title AS position, employee_id, years_in_company, employment_status, prc_license, expertise,
  max_trainees, schedule, site_visit_availability, work_arrangement, (esignature_path IS NOT NULL) AS has_esignature,
  can_sign, authority_ref, TO_CHAR(valid_id_checked_on, 'YYYY-MM-DD') AS valid_id_checked_on,
  TO_CHAR(orientation_on, 'YYYY-MM-DD') AS orientation_on, moa_reference, verification_status,
  TO_CHAR(verified_at, 'YYYY-MM-DD') AS verified_on, (privacy_consent_version = $2) AS privacy_consent_current`;

/** The profile fields and the completeness of one supervisor, or null when there is no such supervisor. */
export async function profileView(pool: Pool, supervisorId: string) {
  const row = await pool.query<SupervisorFacts & Record<string, unknown>>(
    `SELECT ${FACT_COLUMNS}, ${PROFILE_COLUMNS} FROM supervisors WHERE supervisor_id = $1`,
    [supervisorId, PRIVACY_NOTICE.version]
  );
  const found = row.rows[0];
  if (!found) return null;
  const { percent, missing } = completeness(found);
  const profile = {
    position: found.position,
    employee_id: found.employee_id,
    years_in_company: found.years_in_company,
    employment_status: found.employment_status,
    prc_license: found.prc_license,
    expertise: found.expertise,
    max_trainees: found.max_trainees,
    schedule: found.schedule,
    site_visit_availability: found.site_visit_availability,
    work_arrangement: found.work_arrangement,
    has_esignature: found.has_esignature,
    can_sign: found.can_sign,
    authority_ref: found.authority_ref,
    valid_id_checked_on: found.valid_id_checked_on,
    orientation_on: found.orientation_on,
    moa_reference: found.moa_reference,
    verification_status: found.verification_status,
    verified_on: found.verified_on,
    privacy_consent_current: found.privacy_consent_current === true,
    privacy_notice_version: PRIVACY_NOTICE.version,
  };
  return { profile, completeness: { percent, missing } };
}

type Change = { column: string; value: unknown };

const WORK_ARRANGEMENTS = ["onsite", "hybrid", "remote"];

/**
 * The Optional-Deferred fields (and the privacy agreement) of a supervisor's
 * own profile PUT: what is sent is saved as sent (so it can be cleared), what
 * is left out is kept. Returns the reason a value is refused, if one is.
 */
export function readOwnProfile(body: unknown): { changes: Change[] } | { problem: string } {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const changes: Change[] = [];
  const short = (key: string, column: string, label: string, max: number) => {
    if (!given(input, key)) return null;
    const value = input[key];
    if (value !== null && typeof value !== "string") return `${label} must be text.`;
    const trimmed = text(value);
    if (trimmed.length > max) return `${label} is at most ${max} characters.`;
    changes.push({ column, value: trimmed || null });
    return null;
  };
  const problems = [
    short("position", "job_title", "Position", 120),
    short("employee_id", "employee_id", "Employee ID", 40),
    short("employment_status", "employment_status", "Employment status", 40),
    short("prc_license", "prc_license", "Licence", 120),
    short("schedule", "schedule", "Schedule", 200),
    short("site_visit_availability", "site_visit_availability", "Site-visit availability", 200),
  ];
  const problem = problems.find((one) => one !== null);
  if (problem) return { problem };

  const whole = (key: string, column: string, label: string, min: number, max: number, empty: boolean) => {
    if (!given(input, key)) return null;
    const value = input[key];
    if (empty && (value === null || value === "")) {
      changes.push({ column, value: null });
      return null;
    }
    const number = Number(value);
    if (value === null || value === "" || !Number.isInteger(number) || number < min || number > max) {
      return `${label} is a whole number from ${min} to ${max}.`;
    }
    changes.push({ column, value: number });
    return null;
  };
  const numeric = [
    whole("years_in_company", "years_in_company", "Years in the company", 0, 80, true),
    whole("max_trainees", "max_trainees", "Most trainees you can take", 1, 50, false),
  ].find((one) => one !== null);
  if (numeric) return { problem: numeric };

  if (given(input, "work_arrangement")) {
    const value = input.work_arrangement;
    if (value !== null && value !== "" && !WORK_ARRANGEMENTS.includes(String(value))) {
      return { problem: "Work arrangement is onsite, hybrid or remote." };
    }
    changes.push({ column: "work_arrangement", value: value || null });
  }
  if (given(input, "expertise")) {
    const tags = input.expertise;
    if (!Array.isArray(tags) || tags.length > 10 || tags.some((tag) => typeof tag !== "string" || text(tag).length < 1 || text(tag).length > 40)) {
      return { problem: "Areas of expertise are up to 10 short tags." };
    }
    changes.push({ column: "expertise", value: [...new Set(tags.map((tag) => text(tag)))] });
  }
  if (given(input, "privacy_consent_version")) {
    // The version read is sent back, so nobody agrees to wording they were not shown.
    if (input.privacy_consent_version !== PRIVACY_NOTICE.version) {
      return { problem: "The privacy notice has changed. Read it again before agreeing." };
    }
    changes.push({ column: "privacy_consent_version", value: PRIVACY_NOTICE.version });
  }
  return { changes };
}

/** Saves what readOwnProfile read. The first agreement to a version keeps its time. */
export async function saveOwnProfile(pool: Pool, supervisorId: string, changes: Change[]): Promise<void> {
  if (changes.length === 0) return;
  const sets: string[] = [];
  const values: unknown[] = [supervisorId];
  for (const change of changes) {
    values.push(change.value);
    const slot = `$${values.length}`;
    if (change.column === "privacy_consent_version") {
      sets.push(`privacy_consent_at = CASE WHEN privacy_consent_version IS NOT DISTINCT FROM ${slot} AND privacy_consent_at IS NOT NULL THEN privacy_consent_at ELSE NOW() END`);
    }
    sets.push(`${change.column} = ${slot}`);
  }
  await pool.query(`UPDATE supervisors SET ${sets.join(", ")} WHERE supervisor_id = $1`, values);
}

const ACTIONS: Record<string, "verified" | "suspended" | "unverified"> = {
  verify: "verified",
  suspend: "suspended",
  restore: "unverified",
};

export function registerSupervisorProfileRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole, requireCoordinator, savePrivateFile, deletePrivateFile } = deps;

  app.put("/api/supervisors/:supervisorId/signature", requireRole("supervisor"), async (req, res) => {
    const auth = (req as Authed).auth!;
    if (auth.id !== String(req.params.supervisorId)) {
      return res.status(403).json({ message: "You can only save your own signature." });
    }
    const read = readSignature(req.body);
    if ("problem" in read) return res.status(400).json({ message: read.problem });
    let saved: string | undefined;
    try {
      saved = await savePrivateFile({ buffer: read.png, originalname: "signature.png", mimetype: "image/png", size: read.png.length } as Express.Multer.File);
      const before = await pool.query<{ esignature_path: string | null }>(`SELECT esignature_path FROM supervisors WHERE supervisor_id = $1`, [auth.id]);
      await pool.query(`UPDATE supervisors SET esignature_path = $2 WHERE supervisor_id = $1`, [auth.id, saved]);
      // The old specimen is no longer referenced by anything.
      const old = before.rows[0]?.esignature_path;
      if (old) await deletePrivateFile(old).catch(() => undefined);
      return res.json({ message: "Signature saved.", has_esignature: true });
    } catch (error) {
      if (saved) await deletePrivateFile(saved).catch(() => undefined);
      console.error("SAVE SUPERVISOR SIGNATURE ERROR:", error);
      return res.status(500).json({ message: "Failed to save your signature." });
    }
  });

  app.patch("/api/coordinator/supervisors/:supervisorId/verification", requireCoordinator, async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const supervisorId = String(req.params.supervisorId);
      const input = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const sets: string[] = [];
      const values: unknown[] = [supervisorId];
      const set = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      };
      const date = (key: string, label: string) => {
        if (!given(input, key)) return null;
        const value = input[key];
        if (value === null || value === "") {
          set(key, null);
          return null;
        }
        if (typeof value !== "string" || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
          return `${label} must be written as YYYY-MM-DD.`;
        }
        set(key, value);
        return null;
      };
      const words = (key: string, label: string, max: number) => {
        if (!given(input, key)) return null;
        const value = input[key];
        if (value !== null && typeof value !== "string") return `${label} must be text.`;
        if (text(value).length > max) return `${label} is at most ${max} characters.`;
        set(key, text(value) || null);
        return null;
      };
      if (given(input, "can_sign")) {
        if (typeof input.can_sign !== "boolean") return res.status(400).json({ message: "Signing authority is yes or no." });
        set("can_sign", input.can_sign);
      }
      const problem = [
        words("authority_ref", "The designation letter's reference", 200),
        words("moa_reference", "The MOA reference", 120),
        date("valid_id_checked_on", "The date the valid ID was seen"),
        date("orientation_on", "The orientation date"),
      ].find((one) => one !== null);
      if (problem) return res.status(400).json({ message: problem });

      let action: "verified" | "suspended" | "unverified" | null = null;
      if (given(input, "action")) {
        action = typeof input.action === "string" ? (ACTIONS[input.action] ?? null) : null;
        if (!action) return res.status(400).json({ message: "The action is verify, suspend or restore." });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const current = await client.query<SupervisorFacts>(`SELECT ${FACT_COLUMNS} FROM supervisors WHERE supervisor_id = $1 FOR UPDATE`, [supervisorId]);
        if (current.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ message: "Supervisor not found." });
        }
        if (action === "verified") {
          // What verification rests on: a valid ID seen, now or before.
          const idSeen = given(input, "valid_id_checked_on") ? Boolean(input.valid_id_checked_on) : Boolean(current.rows[0].valid_id_checked_on);
          if (!idSeen) {
            await client.query("ROLLBACK");
            return res.status(409).json({ message: "Record that you have seen a valid ID before verifying this supervisor." });
          }
        }
        if (action) {
          set("verification_status", action);
          set("verified_by", action === "verified" ? auth.id : null);
          sets.push(action === "verified" ? "verified_at = NOW()" : "verified_at = NULL");
        }
        if (sets.length === 0) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: "Say what to change." });
        }
        await client.query(`UPDATE supervisors SET ${sets.join(", ")} WHERE supervisor_id = $1`, values);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      const view = await profileView(pool, supervisorId);
      const messages: Record<string, string> = { verified: "Supervisor verified.", suspended: "Supervisor suspended.", unverified: "Supervisor restored." };
      return res.json({ message: action ? messages[action] : "Verification details saved.", ...view });
    } catch (error) {
      console.error("VERIFY SUPERVISOR ERROR:", error);
      return res.status(500).json({ message: "Failed to save the verification." });
    }
  });
}
