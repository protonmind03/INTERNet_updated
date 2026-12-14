import crypto from "crypto";
import type express from "express";
import type { Pool } from "pg";
import { liveCoordinatorSql } from "../auth/grants";
import { currentScope, supervisorInScope, traineeInScope } from "../auth/scope";
import { buildQuery, describeSpec } from "../filters/build";
import { BadFilter, parseFilter } from "../filters/parse";
import { getRegistry } from "../filters/registries";
import type { FilterSpec } from "../filters/registry";
import { savedViewVisible } from "../filters/views";
import { EmailLimitError } from "../services/emailBudget";
import { isEmailConfigured, sendEmail } from "../services/mailer";
import { sameId } from "../services/ids";
import { markActed } from "../services/notificationKinds";
import { forEachLimited, insertNotificationRows, type BatchNotificationRow } from "../services/notificationBatch";

/*
|--------------------------------------------------------------------------
| MESSAGES
|--------------------------------------------------------------------------
|
| Supports 1-to-1 threads AND role-aware filtered group messages (private
| individual fan-out linked by `message_batches.id`).
|
| Who may write to whom:
|   student      their own supervisor; any active coordinator; their own
|                subject instructor(s) via instructor_sections
|   supervisor   their own active interns (1-to-1 or filtered/team group);
|                any active coordinator
|   instructor   students in their taught sections (1-to-1 or section/filter
|                group); any active coordinator or director
|   coordinator  any active student or supervisor inside their scope
|                (auth/scope.ts), any other coordinator, or any director
|                (1-to-1 or filtered group via trainees/supervisors/coordinators)
|   director     any active student, supervisor, coordinator, or director
|                across system scope (1-to-1 or filtered group)
|
*/

export const MESSAGES_PER_DAY = 10;
export const MESSAGE_BATCHES_PER_DAY = 10;
export const MESSAGE_MAX_LENGTH = 4000;
const SUBJECT_MAX_LENGTH = 150;
const CONTEXT_TYPES = ["attendance", "student", "supervisor", "appeal"] as const;

type Role = "student" | "supervisor" | "coordinator" | "director";
type GroupRegistry = "trainees" | "supervisors" | "coordinators";
type Authed = express.Request & { auth?: { role: Role; id: string; activeRole?: string } };
type Person = {
  role: Role;
  id: string;
  name: string;
  email: string | null;
  active: boolean;
  supervisor_id?: string | null;
  block_id?: number | null;
  term_id?: number | null;
};

type Dependencies = {
  pool: Pool;
  requireRole: (roles: Role[]) => express.RequestHandler;
  createNotification: (notification: {
    studentId?: string;
    supervisorId?: string;
    coordinatorId?: string;
    directorId?: string;
    title: string;
    message: string;
    type: string;
    link?: string;
    entity?: { type: string; id: string | number };
  }) => Promise<void>;
  /** Sends a stored notification to the person's devices, if they want it (group sends). */
  pushNotification?: (recipient: { role: Role; id: string }, notification: BatchNotificationRow) => Promise<unknown> | void;
};

const ALL_MESSAGING_ROLES: Role[] = ["student", "supervisor", "coordinator", "director"];
const GROUP_MESSAGING_ROLES: Role[] = ["supervisor", "coordinator", "director"];

const TABLE: Record<Role, { table: string; id: string }> = {
  student: { table: "students", id: "student_id" },
  supervisor: { table: "supervisors", id: "supervisor_id" },
  coordinator: { table: "coordinators", id: "coordinator_id" },
  director: { table: "directors", id: "director_id" },
};

/** Where a "New message" notification sends each kind of reader. */
const HOME: Record<Role, string> = {
  student: "/student/dashboard",
  supervisor: "/supervisor/dashboard",
  coordinator: "/coordinator/dashboard",
  director: "/director/messages",
};

const ROLE_NAME: Record<Role, string> = {
  student: "student",
  supervisor: "supervisor",
  coordinator: "OJT coordinator",
  director: "OJT director",
};

/** What a sender is told about delivery, by email outcome. */
export const DELIVERY: Record<string, string> = {
  sent: "Sent. A copy went to their email.",
  off: "Delivered in INTERNet. Email is not switched on.",
  no_address: "Delivered in INTERNet. They have no email address on record.",
  limit: "Delivered in INTERNet. Today's email allowance is used up, so no email was sent.",
  failed: "Delivered in INTERNet. The email could not be sent.",
};

const isRole = (value: unknown): value is Role =>
  value === "student" || value === "supervisor" || value === "coordinator" || value === "director";

type GroupPreviewPayload = {
  actorId: string;
  actorRole: Role;
  registry: GroupRegistry;
  spec: FilterSpec;
  teamId?: number | null;
  blockId?: number | null;
  excludeIds?: string[];
  total: number;
  description: string;
  exp: number;
};

const PREVIEW_TTL_MS = 15 * 60 * 1000;

/** A key only for preview tokens, derived from the server's signing secret (never a fixed fallback). */
function previewSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error("JWT_SECRET must be set to sign group message previews.");
  return crypto.createHmac("sha256", secret).update("internet:message-group-preview:v1").digest("hex");
}

function signGroupPreviewToken(payload: GroupPreviewPayload): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", previewSecret()).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyGroupPreviewToken(token: string): GroupPreviewPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac("sha256", previewSecret()).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as GroupPreviewPayload;
    if (!parsed || typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    if (parsed.registry !== "trainees" && parsed.registry !== "supervisors" && parsed.registry !== "coordinators") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export const MESSAGE_GROUP_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  registry: GroupRegistry;
  roles: Array<"supervisor" | "instructor" | "coordinator" | "director">;
  spec: FilterSpec;
}> = Object.freeze([
  {
    id: "deployed",
    label: "Currently on OJT",
    registry: "trainees",
    roles: ["supervisor", "instructor", "coordinator", "director"],
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["deployed", "active"] }], any: [], not: [] },
  },
  {
    id: "needs_support",
    label: "Needs support",
    registry: "trainees",
    roles: ["supervisor", "instructor", "coordinator", "director"],
    spec: { all: [{ dim: "needs_support", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "pending_requirements",
    label: "Missing requirements",
    registry: "trainees",
    roles: ["instructor", "coordinator", "director"],
    spec: { all: [{ dim: "docs_missing", op: "between", from: 1 }], any: [], not: [] },
  },
  {
    id: "not_deployed",
    label: "Not yet deployed / seeking",
    registry: "trainees",
    roles: ["instructor", "coordinator", "director"],
    spec: { all: [{ dim: "deployment_status", op: "in", values: ["unassigned", "pending", "seeking"] }], any: [], not: [] },
  },
  {
    id: "near_completion",
    label: "Near completion (75–99%)",
    registry: "trainees",
    roles: ["supervisor", "instructor", "coordinator", "director"],
    spec: { all: [{ dim: "hours_band", op: "in", values: ["75-99"] }], any: [], not: [] },
  },
  {
    id: "supervisors_owing_eval",
    label: "Supervisors owing evaluations",
    registry: "supervisors",
    roles: ["coordinator", "director"],
    spec: { all: [{ dim: "owes_evaluation", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "supervisors_incomplete_profile",
    label: "Supervisors with incomplete profiles",
    registry: "supervisors",
    roles: ["coordinator", "director"],
    spec: { all: [{ dim: "profile_incomplete", op: "eq", values: [true] }], any: [], not: [] },
  },
  {
    id: "all_coordinators",
    label: "All active OJT coordinators",
    registry: "coordinators",
    roles: ["coordinator", "director"],
    spec: { all: [], any: [], not: [] },
  },
]);

/**
 * Reads a group message's filter. Trainee and supervisor filters are checked against their
 * registry, like every other filtered list. (Until 2026-12-14 the arguments were swapped, so
 * every filter came back empty and a filtered group message went to everyone in scope.)
 * Coordinators have no registry: only a name search is taken.
 */
export function parseGroupSpec(registryName: GroupRegistry, raw: unknown): FilterSpec {
  if (registryName === "coordinators") {
    const all = raw && typeof raw === "object" && Array.isArray((raw as FilterSpec).all) ? (raw as FilterSpec).all : [];
    const q = all.find((clause) => clause?.dim === "q");
    const text = q && typeof q.values?.[0] === "string" ? q.values[0].trim().slice(0, 100) : "";
    return { all: text ? [{ dim: "q", op: "text", values: [text] }] : [], any: [], not: [] };
  }
  const registry = getRegistry(registryName);
  if (!registry) throw new BadFilter("Unsupported recipient group.");
  return parseFilter(registry, (raw ?? null) as FilterSpec | null);
}

export function registerMessageRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole, createNotification, pushNotification } = deps;

  async function person(role: Role, id: string): Promise<Person | null> {
    const { table, id: column } = TABLE[role];
    const extra = role === "student" ? ", supervisor_id, block_id, term_id" : "";
    const result = await pool.query(
      `SELECT ${column} AS id, name, email, COALESCE(is_active, TRUE) AS active${extra} FROM ${table} WHERE ${column} = $1`,
      [id]
    );
    const row = result.rows[0];
    return row
      ? {
          role,
          id: String(row.id),
          name: row.name,
          email: row.email,
          active: row.active,
          supervisor_id: row.supervisor_id ?? null,
          block_id: row.block_id ?? null,
          term_id: row.term_id ?? null,
        }
      : null;
  }

  const NOT_FOUND = { status: 404, message: "That person was not found." };
  const NOT_YOURS = { status: 403, message: "You can write to your own supervisor, instructor, interns, or the OJT coordinator." };

  /** Whether a coordinator or director may see this student or supervisor: inside their scope. */
  async function inStaffScope(to: Person): Promise<boolean> {
    if (to.role === "student") return traineeInScope(pool, currentScope(), to.id);
    if (to.role === "supervisor") return supervisorInScope(pool, currentScope(), to.id);
    return true;
  }

  async function refusal(from: Person, to: Person | null): Promise<{ status: number; message: string } | null> {
    if (to && from.role === to.role && sameId(from.id, to.id)) {
      return { status: 403, message: "You cannot write to yourself." };
    }
    if (from.role === "coordinator" || from.role === "director") {
      if (!to || !(await inStaffScope(to))) return NOT_FOUND;
    } else {
      const coordinator =
        to !== null &&
        to.role === "coordinator" &&
        (
          await pool.query(
            `SELECT 1 FROM coordinators c WHERE c.coordinator_id = $1 AND ${liveCoordinatorSql("c.coordinator_id")}`,
            [to.id]
          )
        ).rows.length > 0;
      const myInstructor =
        from.role === "student" &&
        to !== null &&
        to.role === "coordinator" &&
        from.block_id != null &&
        (
          await pool.query(
            `SELECT 1 FROM instructor_sections isec
             WHERE isec.account_id = $1 AND isec.block_id = $2
               AND ($3::int IS NULL OR isec.term_id = $3::int)
             LIMIT 1`,
            [to.id, from.block_id, from.term_id ?? null]
          )
        ).rows.length > 0;
      const mine =
        to !== null &&
        (coordinator ||
          myInstructor ||
          (from.role === "student" && to.role === "supervisor" && sameId(from.supervisor_id, to.id)) ||
          (from.role === "supervisor" && to.role === "student" && sameId(to.supervisor_id, from.id)));
      if (!mine) return NOT_YOURS;
    }
    if (!to.active) return { status: 403, message: "That account is not active." };
    return null;
  }

  /** Stores one message, notifies and optionally emails the recipient. */
  async function deliver(
    threadId: number,
    subject: string,
    contextLabel: string | null,
    from: Person,
    to: Person,
    body: string,
    opts?: { skipEmail?: boolean }
  ): Promise<{ id: number; email_status: string; delivery: string }> {
    const stored = await pool.query<{ id: number }>(
      `INSERT INTO messages (thread_id, sender_role, sender_id, sender_name, recipient_role, recipient_id, body)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [threadId, from.role, from.id, from.name, to.role, to.id, body]
    );
    await pool.query(`UPDATE message_threads SET last_message_at = NOW() WHERE id = $1`, [threadId]);
    const messageId = stored.rows[0].id;

    const link = `${HOME[to.role]}?thread=${threadId}`;
    try {
      await createNotification({
        ...(to.role === "student"
          ? { studentId: to.id }
          : to.role === "supervisor"
            ? { supervisorId: to.id }
            : to.role === "director"
              ? { directorId: to.id }
              : { coordinatorId: to.id }),
        title: "New message",
        message: `${from.name} (${ROLE_NAME[from.role]}) wrote to you: "${subject}". Open it to read and reply.`,
        type: "message",
        link,
        entity: { type: "message", id: threadId },
      });
    } catch (error) {
      console.error("MESSAGE NOTIFICATION ERROR:", error);
    }

    const status = opts?.skipEmail ? "off" : await emailMessage(threadId, subject, contextLabel, from, to, body);
    await pool.query(`UPDATE messages SET email_status = $2 WHERE id = $1`, [messageId, status]);
    return { id: messageId, email_status: status, delivery: DELIVERY[status] };
  }

  /** Emails one stored message to its recipient when email is set up; returns its email_status. */
  async function emailMessage(
    threadId: number,
    subject: string,
    contextLabel: string | null,
    from: Person,
    to: Pick<Person, "role" | "email">,
    body: string
  ): Promise<string> {
    const link = `${HOME[to.role]}?thread=${threadId}`;
    let status = "off";
    if (isEmailConfigured()) {
      if (!to.email) {
        status = "no_address";
      } else {
        const site = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
        try {
          await sendEmail({
            to: to.email,
            subject: `[INTERNet] ${subject}`,
            text: [
              `${from.name} (${ROLE_NAME[from.role]}) wrote to you in INTERNet:`,
              "",
              body,
              "",
              ...(contextLabel ? [`About: ${contextLabel}`, ""] : []),
              site ? `Reply in INTERNet: ${site}${link}` : "Reply in INTERNet.",
              from.email ? `Or reply to this email: it goes to ${from.email}.` : "",
            ].join("\n"),
            replyTo: from.email ?? undefined,
            kind: "routine",
          });
          status = "sent";
        } catch (error) {
          status = error instanceof EmailLimitError ? "limit" : "failed";
          if (status === "failed") console.error("MESSAGE EMAIL ERROR:", error instanceof Error ? error.message : error);
        }
      }
    }
    return status;
  }

  /** Refuses when the sender has used the day's 1-to-1 messages (excludes batch fan-outs). */
  async function overLimit(sender: { role: Role; id: string }): Promise<boolean> {
    const sent = await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n
       FROM messages m
       JOIN message_threads t ON t.id = m.thread_id
       WHERE m.sender_role = $1 AND m.sender_id = $2
         AND m.created_at >= CURRENT_DATE
         AND t.batch_id IS NULL`,
      [sender.role, sender.id]
    );
    return sent.rows[0].n >= MESSAGES_PER_DAY;
  }

  async function overBatchLimit(sender: { role: Role; id: string }): Promise<boolean> {
    const sent = await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n
       FROM message_batches
       WHERE sender_role = $1 AND sender_id = $2 AND created_at >= CURRENT_DATE`,
      [sender.role, sender.id]
    );
    return sent.rows[0].n >= MESSAGE_BATCHES_PER_DAY;
  }

  const readBody = (raw: unknown): { body: string } | { problem: string } => {
    const body = typeof raw === "string" ? raw.trim() : "";
    if (body.length < 2) return { problem: "Write your message." };
    if (body.length > MESSAGE_MAX_LENGTH) return { problem: `A message is at most ${MESSAGE_MAX_LENGTH} characters.` };
    return { body };
  };

  /** Resolve group recipients using the unified filter engine + role-specific guards. */
  async function resolveGroupRecipients(
    auth: { role: Role; id: string; activeRole?: string },
    registryName: GroupRegistry,
    spec: FilterSpec,
    opts: { teamId?: number | null; blockId?: number | null; excludeIds?: string[] }
  ): Promise<{ recipients: Array<{ role: Role; id: string; name: string; subtitle?: string }>; description: string }> {
    const isInstructor = auth.role === "coordinator" && auth.activeRole === "instructor";

    if (auth.role === "supervisor" && registryName !== "trainees") {
      throw new BadFilter("Supervisors can only send group messages to their own interns.");
    }
    if (isInstructor && registryName !== "trainees") {
      throw new BadFilter("Instructors can only send group messages to students in their sections.");
    }

    const excludeSet = new Set((opts.excludeIds ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean));
    const descriptionParts: string[] = [];

    if (registryName === "coordinators") {
      const qClause = spec.all.find((c) => c.dim === "q");
      const qVal = qClause && typeof qClause.values?.[0] === "string" ? qClause.values[0].trim() : "";
      const params: unknown[] = [auth.id];
      let where = `COALESCE(c.is_active, TRUE) = TRUE AND LOWER(TRIM(c.coordinator_id)) <> LOWER(TRIM($1))`;
      if (qVal) {
        params.push(`%${qVal.replace(/[%_\\]/g, "\\$&")}%`);
        where += ` AND (c.name ILIKE $${params.length} OR c.email ILIKE $${params.length} OR COALESCE(c.department, '') ILIKE $${params.length})`;
        descriptionParts.push(`matching "${qVal}"`);
      }
      const rows = await pool.query(
        `SELECT c.coordinator_id AS id, c.name, COALESCE(c.department, c.position, 'OJT Coordinator') AS subtitle
         FROM coordinators c
         WHERE ${where}
         ORDER BY c.name ASC`,
        params
      );
      const recipients = rows.rows
        .filter((r) => !excludeSet.has(String(r.id).trim().toLowerCase()))
        .map((r) => ({ role: "coordinator" as Role, id: String(r.id), name: String(r.name), subtitle: String(r.subtitle ?? "") }));
      return {
        recipients,
        description: descriptionParts.length ? `Coordinators (${descriptionParts.join(", ")})` : "All active OJT coordinators",
      };
    }

    const registry = getRegistry(registryName);
    if (!registry) throw new BadFilter("Unsupported recipient group.");

    // Apply optional teamId (supervisor) or blockId (instructor/staff)
    const effectiveSpec: FilterSpec = {
      all: [...spec.all],
      any: [...spec.any],
      not: [...spec.not],
    };

    if (opts.blockId && registryName === "trainees") {
      effectiveSpec.all.push({ dim: "block_id", op: "in", values: [String(opts.blockId)] });
    }

    let teamMemberIds: Set<string> | null = null;
    if (opts.teamId && auth.role === "supervisor" && registryName === "trainees") {
      const teamRes = await pool.query(
        `SELECT tg.name, tgm.student_id
         FROM task_groups tg
         LEFT JOIN task_group_members tgm ON tgm.group_id = tg.id
         WHERE tg.id = $1 AND tg.supervisor_id = $2`,
        [opts.teamId, auth.id]
      );
      if (teamRes.rows.length === 0) throw new BadFilter("Team not found.");
      descriptionParts.push(`Team: ${teamRes.rows[0].name}`);
      teamMemberIds = new Set(
        teamRes.rows.map((r) => String(r.student_id ?? "").trim().toLowerCase()).filter(Boolean)
      );
    }

    const scope = currentScope();
    const built = buildQuery(registry, effectiveSpec, scope, { unpaged: true });
    const result = await pool.query<Record<string, unknown>>(built.sql, built.values);
    const idKey = registryName === "trainees" ? "student_id" : "supervisor_id";
    const targetRole: Role = registryName === "trainees" ? "student" : "supervisor";

    const seen = new Set<string>();
    const recipients: Array<{ role: Role; id: string; name: string; subtitle?: string }> = [];
    for (const row of result.rows) {
      const id = String(row[idKey] ?? "").trim();
      if (!id) continue;
      const key = id.toLowerCase();
      if (seen.has(key) || excludeSet.has(key)) continue;
      if (teamMemberIds && !teamMemberIds.has(key)) continue;
      seen.add(key);
      const subtitle =
        registryName === "trainees"
          ? [row.program_code || row.program, row.company].filter(Boolean).join(" · ")
          : String(row.company_name ?? row.company ?? "");
      recipients.push({ role: targetRole, id, name: String(row.name ?? id), subtitle });
    }

    const specDesc = describeSpec(registry, effectiveSpec);
    if (specDesc) descriptionParts.push(specDesc);
    const baseLabel = registryName === "trainees" ? "Trainees" : "Supervisors";
    return {
      recipients,
      description: descriptionParts.length ? `${baseLabel}: ${descriptionParts.join(" · ")}` : `All ${baseLabel.toLowerCase()} in scope`,
    };
  }

  /**
   * Role-aware recipient directory & group options for the Messaging FAB.
   * Supports optional ?q= search across permitted individual recipients.
   */
  app.get("/api/messages/recipients/options", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      const effectiveRole: "student" | "supervisor" | "instructor" | "coordinator" | "director" =
        auth.role === "coordinator" && auth.activeRole === "instructor" ? "instructor" : auth.role;

      const quickContacts: Array<{ role: Role; id: string; name: string; subtitle: string; badge: string }> = [];
      let teams: Array<{ id: number; name: string; member_count: number }> = [];
      let sections: Array<{ block_id: number; label: string; subject_code: string | null; student_count: number }> = [];
      let savedViews: Array<{ id: number; name: string; registry: string; spec: FilterSpec }> = [];

      if (effectiveRole === "student") {
        const me = await person("student", auth.id);
        if (!me) return res.status(401).json({ message: "Sign in again." });
        if (me.supervisor_id) {
          const sup = await person("supervisor", me.supervisor_id);
          if (sup && sup.active) {
            quickContacts.push({ role: "supervisor", id: sup.id, name: sup.name, subtitle: sup.email ?? "Your OJT supervisor", badge: "Supervisor" });
          }
        }
        if (me.block_id != null) {
          const instRows = await pool.query(
            `SELECT DISTINCT c.coordinator_id AS id, c.name, c.email, isec.subject_code
             FROM instructor_sections isec
             JOIN coordinators c ON c.coordinator_id = isec.account_id
             WHERE isec.block_id = $1 AND ($2::int IS NULL OR isec.term_id = $2::int)
               AND COALESCE(c.is_active, TRUE) = TRUE
             ORDER BY c.name ASC`,
            [me.block_id, me.term_id ?? null]
          );
          for (const r of instRows.rows) {
            quickContacts.push({
              role: "coordinator",
              id: String(r.id),
              name: String(r.name),
              subtitle: r.subject_code ? `Subject Instructor (${r.subject_code})` : "Subject Instructor",
              badge: "Instructor",
            });
          }
        }
        const coordRows = await pool.query(
          `SELECT c.coordinator_id AS id, c.name, c.department, c.position
           FROM coordinators c
           WHERE COALESCE(c.is_active, TRUE) = TRUE AND ${liveCoordinatorSql("c.coordinator_id")}
           ORDER BY c.name ASC LIMIT 20`
        );
        for (const r of coordRows.rows) {
          if (quickContacts.some((c) => c.role === "coordinator" && sameId(c.id, r.id))) continue;
          quickContacts.push({
            role: "coordinator",
            id: String(r.id),
            name: String(r.name),
            subtitle: r.department || r.position || "OJT Coordinator",
            badge: "Coordinator",
          });
        }
      } else if (effectiveRole === "supervisor") {
        const [coordRows, teamRows, internRows] = await Promise.all([
          pool.query(
            `SELECT c.coordinator_id AS id, c.name, c.department
             FROM coordinators c
             WHERE COALESCE(c.is_active, TRUE) = TRUE AND ${liveCoordinatorSql("c.coordinator_id")}
             ORDER BY c.name ASC LIMIT 20`
          ),
          pool.query(
            `SELECT tg.id, tg.name, COUNT(tgm.student_id)::int AS member_count
             FROM task_groups tg
             LEFT JOIN task_group_members tgm ON tgm.group_id = tg.id
             WHERE tg.supervisor_id = $1
             GROUP BY tg.id, tg.name
             ORDER BY tg.name ASC`,
            [auth.id]
          ),
          pool.query(
            `SELECT student_id AS id, name, program
             FROM students
             WHERE LOWER(TRIM(supervisor_id)) = LOWER(TRIM($1))
               AND COALESCE(is_active, TRUE) = TRUE
               ${q ? "AND (name ILIKE $2 OR student_id ILIKE $2)" : ""}
             ORDER BY name ASC LIMIT 40`,
            q ? [auth.id, `%${q.replace(/[%_\\]/g, "\\$&")}%`] : [auth.id]
          ),
        ]);
        for (const r of coordRows.rows) {
          quickContacts.push({ role: "coordinator", id: String(r.id), name: String(r.name), subtitle: r.department || "OJT Coordinator", badge: "Coordinator" });
        }
        for (const r of internRows.rows) {
          quickContacts.push({ role: "student", id: String(r.id), name: String(r.name), subtitle: r.program || "Intern", badge: "Intern" });
        }
        teams = teamRows.rows;
      } else {
        // instructor, coordinator, director
        if (effectiveRole === "instructor") {
          const secRows = await pool.query(
            `SELECT isec.block_id,
                    CONCAT_WS(' ', p.short_code, CONCAT(b.year_level, b.section)) AS label,
                    isec.subject_code,
                    COUNT(DISTINCT s.student_id)::int AS student_count
             FROM instructor_sections isec
             JOIN blocks b ON b.id = isec.block_id
             LEFT JOIN programs p ON p.id = b.program_id
             LEFT JOIN students s ON s.block_id = b.id AND COALESCE(s.is_active, TRUE) = TRUE
             WHERE isec.account_id = $1
             GROUP BY isec.block_id, p.short_code, b.year_level, b.section, isec.subject_code
             ORDER BY label ASC`,
            [auth.id]
          );
          sections = secRows.rows;
        }

        // Individual search across scoped trainees, supervisors, coordinators, directors
        const traineesReg = getRegistry("trainees");
        const scope = currentScope();
        if (traineesReg) {
          const spec: FilterSpec = q
            ? { all: [{ dim: "q", op: "text", values: [q] }], any: [], not: [] }
            : { all: [], any: [], not: [] };
          const built = buildQuery(traineesReg, spec, scope, { page: 1, size: 15 });
          const resT = await pool.query<Record<string, unknown>>(built.sql, built.values);
          for (const r of resT.rows) {
            quickContacts.push({
              role: "student",
              id: String(r.student_id),
              name: String(r.name ?? r.student_id),
              subtitle: [r.program_code || r.program, r.company].filter(Boolean).join(" · ") || "Trainee",
              badge: "Trainee",
            });
          }
        }

        if (effectiveRole === "coordinator" || effectiveRole === "director") {
          const supReg = getRegistry("supervisors");
          if (supReg) {
            const spec: FilterSpec = q
              ? { all: [{ dim: "q", op: "text", values: [q] }], any: [], not: [] }
              : { all: [], any: [], not: [] };
            const built = buildQuery(supReg, spec, scope, { page: 1, size: 10 });
            const resS = await pool.query<Record<string, unknown>>(built.sql, built.values);
            for (const r of resS.rows) {
              quickContacts.push({
                role: "supervisor",
                id: String(r.supervisor_id),
                name: String(r.name ?? r.supervisor_id),
                subtitle: String(r.company_name ?? r.company ?? "Supervisor"),
                badge: "Supervisor",
              });
            }
          }

          const [coordRows, dirRows, viewRows] = await Promise.all([
            pool.query(
              `SELECT coordinator_id AS id, name, department
               FROM coordinators
               WHERE COALESCE(is_active, TRUE) = TRUE
                 AND LOWER(TRIM(coordinator_id)) <> LOWER(TRIM($1))
                 ${q ? "AND (name ILIKE $2 OR email ILIKE $2)" : ""}
               ORDER BY name ASC LIMIT 10`,
              q ? [auth.id, `%${q.replace(/[%_\\]/g, "\\$&")}%`] : [auth.id]
            ),
            pool.query(
              `SELECT director_id AS id, name, position
               FROM directors
               WHERE COALESCE(is_active, TRUE) = TRUE
                 AND LOWER(TRIM(director_id)) <> LOWER(TRIM($1))
                 ${q ? "AND (name ILIKE $2 OR email ILIKE $2)" : ""}
               ORDER BY name ASC LIMIT 5`,
              q ? [auth.id, `%${q.replace(/[%_\\]/g, "\\$&")}%`] : [auth.id]
            ),
            pool.query(
              `SELECT id::int AS id, name, registry, spec, coordinator_id, owner_role, shared_with,
                      scope_campus_id, scope_college_id
               FROM filter_views
               WHERE registry IN ('trainees', 'supervisors')
               ORDER BY LOWER(name) ASC`
            ),
          ]);
          for (const r of coordRows.rows) {
            quickContacts.push({ role: "coordinator", id: String(r.id), name: String(r.name), subtitle: r.department || "OJT Coordinator", badge: "Coordinator" });
          }
          for (const r of dirRows.rows) {
            quickContacts.push({ role: "director", id: String(r.id), name: String(r.name), subtitle: r.position || "OJT Director", badge: "Director" });
          }
          // The same rule as /api/filter-views: own views, or shared ones inside the reader's scope.
          savedViews = viewRows.rows
            .filter((r) => savedViewVisible(r, auth, scope))
            .slice(0, 25)
            .map((r) => ({ id: r.id, name: r.name, registry: r.registry, spec: r.spec }));
        }
      }

      const canGroup = effectiveRole !== "student";
      const registries: GroupRegistry[] =
        effectiveRole === "coordinator" || effectiveRole === "director"
          ? ["trainees", "supervisors", "coordinators"]
          : effectiveRole === "supervisor" || effectiveRole === "instructor"
            ? ["trainees"]
            : [];
      const presets = canGroup
        ? MESSAGE_GROUP_PRESETS.filter((p) => p.roles.includes(effectiveRole))
        : [];

      const filteredQuick = q && effectiveRole === "student"
        ? quickContacts.filter((c) => `${c.name} ${c.subtitle} ${c.badge}`.toLowerCase().includes(q.toLowerCase()))
        : quickContacts;

      return res.json({
        role: effectiveRole,
        can_group: canGroup,
        registries,
        quick_contacts: filteredQuick,
        teams,
        sections,
        presets,
        saved_views: savedViews,
      });
    } catch (error) {
      console.error("MESSAGE RECIPIENT OPTIONS ERROR:", error);
      return res.status(500).json({ message: "Failed to load message recipients." });
    }
  });

  /** Preview filtered group message audience & issue a 15-minute signed previewToken. */
  app.post("/api/messages/group/preview", requireRole(GROUP_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const registryName = req.body?.registry as GroupRegistry;
      if (registryName !== "trainees" && registryName !== "supervisors" && registryName !== "coordinators") {
        return res.status(400).json({ message: "Choose a valid recipient group." });
      }
      const spec = parseGroupSpec(registryName, req.body?.spec);
      const teamId = req.body?.teamId != null ? Number(req.body.teamId) : null;
      const blockId = req.body?.blockId != null ? Number(req.body.blockId) : null;
      const excludeIds = Array.isArray(req.body?.excludeIds)
        ? req.body.excludeIds.filter((x: unknown): x is string => typeof x === "string")
        : [];

      const { recipients, description } = await resolveGroupRecipients(auth, registryName, spec, {
        teamId: Number.isFinite(teamId) ? teamId : null,
        blockId: Number.isFinite(blockId) ? blockId : null,
        excludeIds,
      });

      const total = recipients.length;
      const previewToken = signGroupPreviewToken({
        actorId: auth.id,
        actorRole: auth.role,
        registry: registryName,
        spec,
        teamId: Number.isFinite(teamId) ? teamId : null,
        blockId: Number.isFinite(blockId) ? blockId : null,
        excludeIds,
        total,
        description,
        exp: Date.now() + PREVIEW_TTL_MS,
      });

      return res.json({
        registry: registryName,
        total,
        tier: total <= 15 ? "small" : total <= 50 ? "medium" : "large",
        requiresConfirmCount: total > 50,
        description,
        sample: recipients.slice(0, 50),
        previewToken,
      });
    } catch (error) {
      if (error instanceof BadFilter) {
        return res.status(400).json({ message: error.message });
      }
      console.error("GROUP MESSAGE PREVIEW ERROR:", error);
      return res.status(500).json({ message: "Failed to preview recipients." });
    }
  });

  /** Send a group message (private 1-to-1 fan-out linked by message_batches.id). */
  app.post("/api/messages/group/send", requireRole(GROUP_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const previewToken = typeof req.body?.previewToken === "string" ? req.body.previewToken : "";
      const verified = verifyGroupPreviewToken(previewToken);
      if (!verified || verified.actorRole !== auth.role || !sameId(verified.actorId, auth.id)) {
        return res.status(400).json({ message: "Recipient preview expired. Preview the group again before sending." });
      }
      if (verified.total === 0) {
        return res.status(400).json({ message: "No recipients match this filter." });
      }
      if (verified.total > 50 && Number(req.body?.confirmCount) !== verified.total) {
        return res.status(400).json({
          message: `Type ${verified.total} to confirm sending to this large group.`,
        });
      }

      const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
      if (subject.length < 2 || subject.length > SUBJECT_MAX_LENGTH) {
        return res.status(400).json({ message: `Give the message a subject (up to ${SUBJECT_MAX_LENGTH} characters).` });
      }
      const read = readBody(req.body?.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });

      const from = await person(auth.role, auth.id);
      if (!from) return res.status(401).json({ message: "Sign in again." });
      if (await overBatchLimit(from)) {
        return res.status(429).json({
          code: "MESSAGE_BATCH_LIMIT",
          message: `You have sent ${MESSAGE_BATCHES_PER_DAY} group messages today. Try again tomorrow.`,
        });
      }

      const { recipients, description } = await resolveGroupRecipients(auth, verified.registry, verified.spec, {
        teamId: verified.teamId,
        blockId: verified.blockId,
        excludeIds: verified.excludeIds,
      });
      if (recipients.length === 0) {
        return res.status(400).json({ message: "No active recipients match this filter." });
      }

      // One transaction and a few set-based statements, whatever the group's size: the batch, one
      // private thread and one message per active recipient, and their notifications. Device pushes
      // and emails go out after COMMIT, a few at a time.
      const toRole = recipients[0].role;
      if (recipients.some((r) => r.role !== toRole)) throw new Error("A group message goes to one kind of account.");
      const { table, id: idColumn } = TABLE[toRole];
      const contextLabel = description.slice(0, 120);
      const skipEmail = recipients.length > 25 || !isEmailConfigured();

      const client = await pool.connect();
      let batchId: number;
      let delivered: Array<{ thread_id: number; message_id: number; recipient_id: string; email: string | null }>;
      let notified: Awaited<ReturnType<typeof insertNotificationRows>> = [];
      try {
        await client.query("BEGIN");
        const batchInsert = await client.query<{ id: number }>(
          `INSERT INTO message_batches
             (sender_role, sender_id, sender_name, registry, filter_spec, audience_description, subject, body, recipient_count, status)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, 'sending')
           RETURNING id`,
          [
            from.role,
            from.id,
            from.name,
            verified.registry,
            JSON.stringify(verified.spec),
            description,
            subject,
            read.body,
            recipients.length,
          ]
        );
        batchId = batchInsert.rows[0].id;

        // Table and column names come from the fixed TABLE map, never from input. An account
        // switched off since the preview is left out here, as the old per-person check did.
        const sent = await client.query<{ thread_id: number; message_id: number; recipient_id: string; email: string | null }>(
          `WITH people AS (
             SELECT p.${idColumn} AS id, p.email, u.ord
             FROM UNNEST($1::text[]) WITH ORDINALITY AS u(id, ord)
             JOIN ${table} p ON p.${idColumn} = u.id
             WHERE COALESCE(p.is_active, TRUE) = TRUE
           ),
           threads AS (
             INSERT INTO message_threads
               (subject, context_label, party_a_role, party_a_id, party_b_role, party_b_id,
                created_by_role, created_by_id, batch_id, last_message_at)
             SELECT $2::text, $3::text, $4::text, $5::text, $6::text, people.id, $4::text, $5::text, $7::int, NOW()
             FROM people ORDER BY people.ord
             RETURNING id, party_b_id
           ),
           stored AS (
             INSERT INTO messages (thread_id, sender_role, sender_id, sender_name, recipient_role, recipient_id, body, email_status)
             SELECT threads.id, $4::text, $5::text, $8::text, $6::text, threads.party_b_id, $9::text, 'off'
             FROM threads
             RETURNING id, thread_id, recipient_id
           )
           SELECT stored.thread_id, stored.id AS message_id, stored.recipient_id, people.email
           FROM stored JOIN people ON people.id = stored.recipient_id
           ORDER BY people.ord`,
          [
            recipients.map((r) => r.id),
            subject,
            contextLabel,
            from.role,
            from.id,
            toRole,
            batchId,
            from.name,
            read.body,
          ]
        );
        delivered = sent.rows;

        try {
          await client.query("SAVEPOINT notify");
          notified = await insertNotificationRows(
            client,
            toRole,
            delivered.map((row) => ({
              id: row.recipient_id,
              link: `${HOME[toRole]}?thread=${row.thread_id}`,
              entity: { type: "message", id: row.thread_id },
            })),
            {
              title: "New message",
              message: `${from.name} (${ROLE_NAME[from.role]}) wrote to you: "${subject}". Open it to read and reply.`,
              type: "message",
            }
          );
          await client.query("RELEASE SAVEPOINT notify");
        } catch (error) {
          // As before: a message is still delivered when its notification cannot be written.
          await client.query("ROLLBACK TO SAVEPOINT notify");
          notified = [];
          console.error("MESSAGE NOTIFICATION ERROR:", error);
        }

        await client.query(
          `UPDATE message_batches SET delivered_count = $2, status = 'sent', sent_at = NOW() WHERE id = $1`,
          [batchId, delivered.length]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      const deliveredCount = delivered.length;

      if (pushNotification && notified.length > 0) {
        void forEachLimited(notified, 4, ({ recipient, notification }) =>
          Promise.resolve(pushNotification({ role: recipient.role as Role, id: recipient.id }, notification))
        );
      }
      if (!skipEmail) {
        await forEachLimited(delivered, 4, async (row) => {
          const status = await emailMessage(row.thread_id, subject, contextLabel, from, { role: toRole, email: row.email }, read.body);
          if (status !== "off") {
            await pool.query(`UPDATE messages SET email_status = $2 WHERE id = $1`, [row.message_id, status]);
          }
        });
      }

      return res.status(201).json({
        batch_id: batchId,
        recipient_count: recipients.length,
        delivered_count: deliveredCount,
        message: `Sent to ${deliveredCount} ${deliveredCount === 1 ? "person" : "people"}. Replies will appear privately in your inbox.`,
      });
    } catch (error) {
      if (error instanceof BadFilter) return res.status(400).json({ message: error.message });
      console.error("GROUP MESSAGE SEND ERROR:", error);
      return res.status(500).json({ message: "Failed to send the group message." });
    }
  });

  /** List recent group message batches sent by the signed-in user. */
  app.get("/api/messages/batches", requireRole(GROUP_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const rows = await pool.query(
        `SELECT id, registry, audience_description, subject, LEFT(body, 90) AS preview,
                recipient_count, delivered_count, status, created_at, sent_at
         FROM message_batches
         WHERE sender_role = $1 AND LOWER(TRIM(sender_id)) = LOWER(TRIM($2))
         ORDER BY created_at DESC, id DESC
         LIMIT 30`,
        [auth.role, auth.id]
      );
      return res.json({ batches: rows.rows });
    } catch (error) {
      console.error("LIST MESSAGE BATCHES ERROR:", error);
      return res.status(500).json({ message: "Failed to load group messages." });
    }
  });

  /** The To line of the composer: who someone is, if the signed-in person may write to them. */
  app.get("/api/messages/recipient/:role/:id", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      if (!isRole(req.params.role)) return res.status(404).json({ message: "That person was not found." });
      const [from, to] = await Promise.all([person(auth.role, auth.id), person(req.params.role, String(req.params.id))]);
      if (!from) return res.status(401).json({ message: "Sign in again." });
      const refused = await refusal(from, to);
      if (refused || !to) return res.status(refused?.status ?? 404).json({ message: refused?.message ?? NOT_FOUND.message });
      return res.json({ recipient: { role: to.role, id: to.id, name: to.name, email: to.email } });
    } catch (error) {
      console.error("MESSAGE RECIPIENT ERROR:", error);
      return res.status(500).json({ message: "Failed to look up who the message is for." });
    }
  });

  app.post("/api/messages", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      if (!isRole(req.body?.to_role) || typeof req.body?.to_id !== "string" || !req.body.to_id.trim()) {
        return res.status(400).json({ message: "Choose who the message is for." });
      }
      const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
      if (subject.length < 2 || subject.length > SUBJECT_MAX_LENGTH) {
        return res.status(400).json({ message: `Give the message a subject (up to ${SUBJECT_MAX_LENGTH} characters).` });
      }
      const read = readBody(req.body?.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const contextType = req.body?.context_type ?? null;
      const contextId = req.body?.context_id ?? null;
      const contextLabel = typeof req.body?.context_label === "string" ? req.body.context_label.trim().slice(0, 120) : null;
      if (contextType !== null && (!CONTEXT_TYPES.includes(contextType) || typeof contextId !== "string" || !/^[\w-]{1,80}$/.test(contextId))) {
        return res.status(400).json({ message: "What the message is about could not be read." });
      }

      const [from, to] = await Promise.all([person(auth.role, auth.id), person(req.body.to_role, req.body.to_id.trim())]);
      if (!from) return res.status(401).json({ message: "Sign in again." });
      const refused = await refusal(from, to);
      if (refused || !to) return res.status(refused?.status ?? 404).json({ message: refused?.message ?? NOT_FOUND.message });
      if (await overLimit(from)) {
        return res.status(429).json({ code: "MESSAGE_LIMIT", message: `You have sent ${MESSAGES_PER_DAY} messages today, the most for one day. Try again tomorrow.` });
      }

      const thread = await pool.query<{ id: number }>(
        `INSERT INTO message_threads (subject, context_type, context_id, context_label, party_a_role, party_a_id, party_b_role, party_b_id, created_by_role, created_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $5, $6) RETURNING id`,
        [subject, contextType, contextId, contextType ? contextLabel : null, from.role, from.id, to.role, to.id]
      );
      const sent = await deliver(thread.rows[0].id, subject, contextLabel, from, to, read.body);
      return res.status(201).json({ message: sent.delivery, thread_id: thread.rows[0].id, email_status: sent.email_status });
    } catch (error) {
      console.error("SEND MESSAGE ERROR:", error);
      return res.status(500).json({ message: "Failed to send the message." });
    }
  });

  /** The thread if the signed-in person is in it, with the other person. */
  async function threadFor(id: string, me: { role: Role; id: string }) {
    if (!/^\d{1,9}$/.test(id)) return null;
    const result = await pool.query(
      `SELECT id, subject, context_type, context_id, context_label, party_a_role, party_a_id, party_b_role, party_b_id,
              created_by_role, created_by_id
       FROM message_threads WHERE id = $1`,
      [id]
    );
    const thread = result.rows[0];
    if (!thread) return null;
    const isA = thread.party_a_role === me.role && sameId(thread.party_a_id, me.id);
    const isB = thread.party_b_role === me.role && sameId(thread.party_b_id, me.id);
    if (!isA && !isB) return null;
    const other = isA ? { role: thread.party_b_role as Role, id: thread.party_b_id } : { role: thread.party_a_role as Role, id: thread.party_a_id };
    return { thread, other };
  }

  app.get("/api/messages/threads", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const threads = await pool.query(
        `SELECT t.id, t.subject, t.context_label, t.last_message_at, t.batch_id,
                t.party_a_role, t.party_a_id, t.party_b_role, t.party_b_id,
                (SELECT LEFT(m.body, 90) FROM messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body,
                (SELECT COUNT(*)::int FROM messages m
                  WHERE m.thread_id = t.id AND m.read_at IS NULL
                    AND m.recipient_role = $1 AND LOWER(TRIM(m.recipient_id)) = LOWER(TRIM($2))) AS unread
         FROM message_threads t
         WHERE (t.party_a_role = $1 AND LOWER(TRIM(t.party_a_id)) = LOWER(TRIM($2)))
            OR (t.party_b_role = $1 AND LOWER(TRIM(t.party_b_id)) = LOWER(TRIM($2)))
         ORDER BY t.last_message_at DESC, t.id DESC
         LIMIT 50`,
        [auth.role, String(auth.id)]
      );
      const list = await Promise.all(
        threads.rows.map(async (row) => {
          const isA = row.party_a_role === auth.role && sameId(row.party_a_id, auth.id);
          const other = isA ? { role: row.party_b_role as Role, id: row.party_b_id } : { role: row.party_a_role as Role, id: row.party_a_id };
          const found = await person(other.role, other.id);
          return {
            id: row.id,
            subject: row.subject,
            context_label: row.context_label,
            batch_id: row.batch_id ?? null,
            last_message_at: row.last_message_at,
            last_body: row.last_body,
            unread: row.unread,
            with: { role: other.role, name: found?.name ?? "Account removed" },
          };
        })
      );
      return res.json({ threads: list });
    } catch (error) {
      console.error("LIST THREADS ERROR:", error);
      return res.status(500).json({ message: "Failed to load your messages." });
    }
  });

  app.get("/api/messages/threads/:id", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const found = await threadFor(String(req.params.id), auth);
      if (!found) return res.status(404).json({ message: "Message not found." });
      const other = await person(found.other.role, found.other.id);
      const messages = await pool.query(
        `SELECT id, sender_role, sender_id, sender_name, body, created_at, email_status, read_at
         FROM messages WHERE thread_id = $1 ORDER BY created_at, id`,
        [found.thread.id]
      );
      await pool.query(
        `UPDATE messages SET read_at = NOW() WHERE thread_id = $1 AND recipient_role = $2 AND recipient_id = $3 AND read_at IS NULL`,
        [found.thread.id, auth.role, auth.id]
      );
      return res.json({
        thread: {
          id: found.thread.id,
          subject: found.thread.subject,
          context_type: found.thread.context_type,
          context_id: found.thread.context_id,
          context_label: found.thread.context_label,
        },
        with: other
          ? { role: other.role, id: other.id, name: other.name, email: other.email }
          : { role: found.other.role, id: found.other.id, name: "Account removed", email: null },
        messages: messages.rows.map((row) => {
          const mine = row.sender_role === auth.role && sameId(row.sender_id, auth.id);
          return {
            id: row.id,
            mine,
            sender_name: row.sender_name,
            body: row.body,
            created_at: row.created_at,
            ...(mine ? { delivery: DELIVERY[row.email_status] } : {}),
          };
        }),
      });
    } catch (error) {
      console.error("READ THREAD ERROR:", error);
      return res.status(500).json({ message: "Failed to load the message." });
    }
  });

  app.post("/api/messages/threads/:id", requireRole(ALL_MESSAGING_ROLES), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      const found = await threadFor(String(req.params.id), auth);
      if (!found) return res.status(404).json({ message: "Message not found." });
      const read = readBody(req.body?.body);
      if ("problem" in read) return res.status(400).json({ message: read.problem });
      const [from, to] = await Promise.all([person(auth.role, auth.id), person(found.other.role, found.other.id)]);
      if (!from) return res.status(401).json({ message: "Sign in again." });
      if (!to || !to.active) return res.status(409).json({ message: "That account is no longer active, so the reply was not sent." });
      // Students and supervisors cannot start a message to the OJT Director, but may answer one the
      // Director started (e.g. a group message). Every other reply follows the usual rule, so a
      // supervisor whose intern moved on still cannot reply (see the messages test in the api*.test.cjs files).
      const directorStartedIt =
        to.role === "director" && found.thread.created_by_role === "director" && sameId(found.thread.created_by_id, to.id);
      const refused = directorStartedIt ? null : await refusal(from, to);
      if (refused) return res.status(refused.status).json({ message: refused.message });
      if (await overLimit(from)) {
        return res.status(429).json({ code: "MESSAGE_LIMIT", message: `You have sent ${MESSAGES_PER_DAY} messages today, the most for one day. Try again tomorrow.` });
      }
      const sent = await deliver(found.thread.id, `Re: ${found.thread.subject}`.slice(0, SUBJECT_MAX_LENGTH + 4), found.thread.context_label, from, to, read.body);
      if (from.role === "student") await markActed(pool, String(from.id), { entity: { type: "message", id: found.thread.id } });
      return res.status(201).json({ message: sent.delivery, thread_id: found.thread.id, email_status: sent.email_status });
    } catch (error) {
      console.error("REPLY MESSAGE ERROR:", error);
      return res.status(500).json({ message: "Failed to send the reply." });
    }
  });
}
