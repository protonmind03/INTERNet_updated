import type express from "express";
import type { Pool } from "pg";
import { appliesTo, dueOn, oneOff } from "../services/deliverables";
import { currentScope, sharedRecordsScope } from "../auth/scope";
import { defaultTargets, requirementAccess, requirementAudience } from "../services/requirementScope";

/*
|--------------------------------------------------------------------------
| OJT REQUIREMENTS: THE ROUTES (coordinator use case "Set OJT Requirements")
|--------------------------------------------------------------------------
|
| Required documents are stored in ojt_requirements (migration 006), so they
| are added, renamed, reordered or retired without a code change. Who may
| change which requirement is services/requirementScope.ts; a requirement's
| due date, reviewer and reach are saved by routes/deliverables.ts.
|
| Who: a coordinator, inside their grant; and the OJT Director, whose system
| grant covers every program. A requirement asked of every program is a
| shared record: once a Director (or a system-scope coordinator) is active,
| only staff covering every campus change it, so the Director must be able
| to (auth/scope.ts sharedRecordsScope). The IT administrator never does.
|
*/

type Role = "student" | "supervisor" | "coordinator" | "director";
type Authed = express.Request & { auth?: { role: Role; id: string } };

type Notification = {
  studentId?: string | null;
  supervisorId?: string | null;
  title: string;
  message: string;
  type?: string;
};

type Dependencies = {
  pool: Pool;
  requireRole: (roles: Role | Role[]) => express.RequestHandler;
  createNotification: (notification: Notification) => Promise<unknown>;
};

function readRequirementInput(body: Record<string, unknown>) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description =
    typeof body.description === "string" && body.description.trim()
      ? body.description.trim()
      : null;
  const sortOrder = Number.isInteger(Number(body.sort_order))
    ? Number(body.sort_order)
    : 0;
  const isActive = body.is_active === undefined ? true : Boolean(body.is_active);
  return { name, description, sortOrder, isActive };
}

export function registerRequirementRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole, createNotification } = deps;

  // scope: a student reads their own row (s.student_id = $1, their id); everyone else reads the requirement definitions, which carry no trainee (homes.test.cjs).
  app.get(
    "/api/ojt-requirements",
    requireRole(["student", "supervisor", "coordinator", "director"]),
    async (req, res) => {
      try {
        const auth = (req as Authed).auth;
        const includeInactive =
          (auth?.role === "coordinator" || auth?.role === "director") && req.query.all === "1";
        if (auth?.role === "student") {
          // A student is shown the documents asked of them. A weekly
          // deliverable is not one document; its weeks are listed by
          // GET /api/students/:studentId/deliverables.
          const own = await pool.query(
            `
            SELECT r.id, r.name, r.description, r.is_active, r.sort_order, r.reviewer_role, r.due_rule,
                   TO_CHAR(${dueOn("r", "t")}, 'YYYY-MM-DD') AS due_on,
                   r.category, r.restricted, r.pre_deployment
            FROM students s
            JOIN ojt_requirements r ON r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")}
            LEFT JOIN terms t ON t.id = s.term_id
            WHERE s.student_id = $1
            ORDER BY r.sort_order, r.name
            `,
            [auth.id]
          );
          return res.json({ requirements: own.rows });
        }
        const result = await pool.query(
          `
          SELECT id, name, description, is_active, sort_order,
                 TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, due_rule, reviewer_role, applies_to,
                 category, restricted, pre_deployment
          FROM ojt_requirements
          WHERE ($1::boolean OR is_active = TRUE)
            -- Migration 078: a supervisor is not told of the restricted (health and clearance) items.
            AND ($2::text <> 'supervisor' OR restricted = FALSE)
          ORDER BY sort_order, name
          `,
          [includeInactive, auth?.role ?? ""]
        );
        return res.json({ requirements: result.rows });
      } catch (error) {
        console.error("GET OJT REQUIREMENTS ERROR:", error);
        return res.status(500).json({ message: "Failed to load OJT requirements." });
      }
    }
  );

  // scope: a requirement is asked of the programs inside the reader's grant (services/requirementScope.ts defaultTargets; a system grant: every program); only the trainees it is asked of are told, and no trainee is returned.
  app.post(
    "/api/coordinator/requirements",
    // The coordinators, and the Director (judged by their scope, a system grant, as a system-scope coordinator is).
    requireRole(["coordinator", "director"]),
    async (req, res) => {
      const { name, description, sortOrder, isActive } = readRequirementInput(
        req.body || {}
      );
      if (!name || name.length > 100) {
        return res
          .status(400)
          .json({ message: "Requirement name is required (max 100 characters)." });
      }
      try {
        // Plan B Task 10 fix round 1: staff who do not cover every campus ask
        // a new requirement of their own programs only, never of everyone.
        const targets = await defaultTargets(pool, currentScope());
        if (targets && targets.program_ids.length + targets.block_ids.length === 0) {
          return res.status(403).json({ message: "You have no programs to set a requirement for." });
        }
        const result = await pool.query(
          `
          INSERT INTO ojt_requirements (name, description, sort_order, is_active, applies_to)
          VALUES ($1, $2, $3, $4, COALESCE($5::jsonb, '{}'::jsonb))
          RETURNING id, name, description, is_active, sort_order
          `,
          [name, description, sortOrder, isActive, targets ? JSON.stringify(targets) : null]
        );
        if (isActive) {
          try {
            // Only the trainees it is asked of, and their supervisors.
            const audience = await requirementAudience(pool, result.rows[0].id);
            await Promise.all([
              ...audience.students.map((studentId) =>
                createNotification({
                  studentId,
                  title: "New document required",
                  message: `"${name}" was added to your OJT requirements. Upload it from your Documents page.`,
                  type: "document",
                })
              ),
              ...audience.supervisors.map((supervisorId) =>
                createNotification({
                  supervisorId,
                  title: "New document required",
                  message: `"${name}" was added to the OJT requirements. Your interns will upload it for you to review.`,
                  type: "document",
                })
              ),
            ]);
          } catch (notifyError) {
            console.error("NEW REQUIREMENT NOTIFICATION ERROR:", notifyError);
          }
        }

        return res.status(201).json({
          message: "Requirement added.",
          requirement: result.rows[0],
        });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({ message: "That requirement already exists." });
        }
        console.error("CREATE OJT REQUIREMENT ERROR:", error);
        return res.status(500).json({ message: "Failed to add requirement." });
      }
    }
  );

  // scope: requirementAccess: a requirement aimed only outside the reader's grant is 404, one asked of every program or beyond the grant 403 unless a system grant, checked before the body; only the trainees it is asked of are told.
  app.put(
    "/api/coordinator/requirements/:id",
    // The coordinators, and the Director (judged by their scope, a system grant, as a system-scope coordinator is).
    requireRole(["coordinator", "director"]),
    async (req, res) => {
      // An office coordinator may change one asked of every program while no system-scope account is active (final review I2).
      const access = await sharedRecordsScope(pool, currentScope())
        .then((scope) => requirementAccess(pool, scope, req.params.id))
        .catch(() => null);
      if (!access) return res.status(500).json({ message: "Failed to update requirement." });
      if (!access.ok) return res.status(access.status).json({ message: access.message });
      const { name, description, sortOrder, isActive } = readRequirementInput(
        req.body || {}
      );
      if (!name || name.length > 100) {
        return res
          .status(400)
          .json({ message: "Requirement name is required (max 100 characters)." });
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const previous = await client.query<{ name: string; is_active: boolean }>(
          `SELECT name, is_active FROM ojt_requirements WHERE id = $1 FOR UPDATE`,
          [req.params.id]
        );
        if (previous.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(404).json({ message: "Requirement not found." });
        }
        const result = await client.query(
          `
          UPDATE ojt_requirements
          SET name = $1, description = $2, sort_order = $3, is_active = $4,
              updated_at = NOW()
          WHERE id = $5
          RETURNING id, name, description, is_active, sort_order
          `,
          [name, description, sortOrder, isActive, req.params.id]
        );
        // Keep already-uploaded documents attached to a renamed requirement.
        if (previous.rows[0].name !== name) {
          await client.query(
            `UPDATE documents SET doc_type = $1 WHERE doc_type = $2`,
            [name, previous.rows[0].name]
          );
        }
        await client.query("COMMIT");

        // A renamed, retired or restored requirement changes what everyone
        // sees on their Documents pages, so say what happened.
        const old = previous.rows[0];
        const change =
          old.is_active && !isActive
            ? {
                title: "Document requirement removed",
                message: `"${old.name}" is no longer an OJT requirement.`,
              }
            : !old.is_active && isActive
              ? {
                  title: "New document required",
                  message: `"${name}" is an OJT requirement again.`,
                }
              : old.name !== name && isActive
                ? {
                    title: "Document requirement renamed",
                    message: `The requirement "${old.name}" is now called "${name}". Files already uploaded were kept.`,
                  }
                : null;
        if (change) {
          // Only the trainees it is asked of, and their supervisors.
          await requirementAudience(pool, String(req.params.id))
            .then((audience) =>
              Promise.all([
                ...audience.students.map((studentId) => createNotification({ studentId, ...change, type: "document" })),
                ...audience.supervisors.map((supervisorId) => createNotification({ supervisorId, ...change, type: "document" })),
              ])
            )
            .catch((error) => console.error("REQUIREMENT CHANGE NOTIFICATION ERROR:", error));
        }

        return res.json({
          message: "Requirement updated.",
          requirement: result.rows[0],
        });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        if ((error as { code?: string }).code === "23505") {
          return res.status(409).json({ message: "That requirement already exists." });
        }
        console.error("UPDATE OJT REQUIREMENT ERROR:", error);
        return res.status(500).json({ message: "Failed to update requirement." });
      } finally {
        client.release();
      }
    }
  );
}
