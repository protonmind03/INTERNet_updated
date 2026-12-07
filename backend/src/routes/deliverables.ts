import type express from "express";
import type { Pool } from "pg";
import { appliesTo, dueOn, dueText, oneOff, readDeliverable } from "../services/deliverables";
import { sameId } from "../services/ids";
import { currentScope, sharedRecordsScope } from "../auth/scope";
import { defaultTargets, requirementAccess, targetsInScope } from "../services/requirementScope";

/*
|--------------------------------------------------------------------------
| PROGRAMME DELIVERABLES: THE ROUTES
|--------------------------------------------------------------------------
|
| What the rules mean is in services/deliverables.ts. Here:
|
|   the coordinator (or the Director) sets a requirement's due date or rule, its reviewer
|   and who it applies to (the name, description and order are still
|   saved by the older requirement routes, untouched);
|
|   a student reads what is due of them, with dates: the one-off
|   deliverables that have a day, and each week of the weekly ones.
|
*/

type Role = "student" | "supervisor" | "coordinator" | "director";
type Authed = express.Request & { auth?: { role: Role; id: string } };

type Dependencies = {
  pool: Pool;
  requireRole: (roles: Role | Role[]) => express.RequestHandler;
};

export function registerDeliverableRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole } = deps;

  // The coordinators, and the Director (a system grant: every program; the shared records' editor).
  // scope: requirementAccess (services/requirementScope.ts) before the body: aimed only outside the grant 404, every program or beyond it 403 unless a system grant; the targets named must be inside the grant.
  app.put("/api/coordinator/requirements/:id/deliverable", requireRole(["coordinator", "director"]), async (req, res) => {
    try {
      // A requirement asked of every program is a shared record: an office coordinator may change it
      // while no system-scope account is active (auth/scope.ts sharedRecordsScope; final review I2).
      const scope = await sharedRecordsScope(pool, currentScope());
      const access = await requirementAccess(pool, scope, req.params.id);
      if (!access.ok) return res.status(access.status).json({ message: access.message });
      const found = await pool.query<{ name: string; restricted: boolean }>(
        `SELECT name, restricted FROM ojt_requirements WHERE id = $1`,
        [req.params.id]
      );
      if (found.rows.length === 0) return res.status(404).json({ message: "Requirement not found." });
      const settings = readDeliverable(req.body, found.rows[0].name);
      if ("problem" in settings) return res.status(400).json({ message: settings.problem });
      // Migration 078: a supervisor never sees a restricted (health or clearance) document.
      if ((settings.restricted ?? found.rows[0].restricted) && settings.reviewer_role === "supervisor") {
        return res.status(400).json({
          message: "A restricted requirement is reviewed by the coordinator: supervisors never see those files. Choose the coordinator, or make it not restricted.",
        });
      }

      // Only programs and blocks that exist can be named.
      const known = await pool.query<{ programs: number; blocks: number }>(
        `SELECT (SELECT COUNT(*)::int FROM programs WHERE id = ANY($1::int[])) AS programs,
                (SELECT COUNT(*)::int FROM blocks WHERE id = ANY($2::int[])) AS blocks`,
        [settings.applies_to.program_ids, settings.applies_to.block_ids]
      );
      if (
        known.rows[0].programs !== settings.applies_to.program_ids.length ||
        known.rows[0].blocks !== settings.applies_to.block_ids.length
      ) {
        return res.status(400).json({ message: "One of those programs or blocks does not exist." });
      }
      // Plan B Task 10 fix round 1: staff who do not cover every campus name
      // only programs and blocks inside their grant (one outside answers as one
      // that does not exist), and "every program" means every one of theirs.
      if (settings.applies_to.program_ids.length + settings.applies_to.block_ids.length === 0) {
        const own = await defaultTargets(pool, scope);
        if (own && own.program_ids.length + own.block_ids.length === 0) {
          return res.status(403).json({ message: "You have no programs to set a requirement for." });
        }
        if (own) settings.applies_to = { ...settings.applies_to, ...own };
      } else if (!(await targetsInScope(pool, scope, settings.applies_to))) {
        return res.status(400).json({ message: "One of those programs or blocks does not exist." });
      }

      const saved = await pool.query(
        `UPDATE ojt_requirements
         SET due_date = $2::date, due_rule = $3, reviewer_role = $4, applies_to = $5::jsonb,
             category = COALESCE($6, category), restricted = COALESCE($7, restricted),
             pre_deployment = COALESCE($8, pre_deployment), updated_at = NOW()
         WHERE id = $1
         RETURNING id, name, description, is_active, sort_order,
                   TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, due_rule, reviewer_role, applies_to,
                   category, restricted, pre_deployment`,
        [req.params.id, settings.due_date, settings.due_rule, settings.reviewer_role, JSON.stringify(settings.applies_to),
          settings.category ?? null, settings.restricted ?? null, settings.pre_deployment ?? null]
      );
      const everyone = settings.applies_to.program_ids.length + settings.applies_to.block_ids.length === 0;
      const kept = saved.rows[0] as { category: string; restricted: boolean; pre_deployment: boolean };
      return res.json({
        message: "Due date and reviewer saved.",
        requirement: saved.rows[0],
        // In words, for the audit log.
        summary: [
          dueText(settings) || "No due date",
          `reviewed by the ${settings.reviewer_role}`,
          everyone
            ? "for everyone"
            : `for ${settings.applies_to.program_ids.length} program(s) and ${settings.applies_to.block_ids.length} block(s)`,
          ...(settings.applies_to.sex ? [`${settings.applies_to.sex.join(" and ")} students only`] : []),
          ...(kept.category !== "general" ? [kept.category] : []),
          ...(kept.restricted ? ["restricted"] : []),
          ...(kept.pre_deployment ? ["needed before deployment"] : []),
        ].join("; "),
      });
    } catch (error) {
      console.error("SAVE DELIVERABLE ERROR:", error);
      return res.status(500).json({ message: "Failed to save the due date and reviewer." });
    }
  });

  // What is due of one student, with dates, soonest first. Their own only.
  app.get("/api/students/:studentId/deliverables", requireRole("student"), async (req, res) => {
    try {
      const auth = (req as Authed).auth!;
      if (!sameId(auth.id, req.params.studentId)) {
        return res.status(403).json({ message: "You can only view your own requirements." });
      }
      const [once, weekly] = await Promise.all([
        pool.query(
          `SELECT r.id AS requirement_id, r.name, r.description, r.reviewer_role,
                  TO_CHAR(${dueOn("r", "t")}, 'YYYY-MM-DD') AS due_date,
                  COALESCE((
                    SELECT CASE d.status WHEN 'Pending' THEN 'Submitted' ELSE d.status END
                    FROM documents d
                    WHERE d.student_id = s.student_id AND d.doc_type = r.name
                    ORDER BY (d.status = 'Approved') DESC, d.uploaded_at DESC LIMIT 1
                  ), 'Not submitted') AS status
           FROM students s
           JOIN ojt_requirements r ON r.is_active = TRUE AND ${oneOff("r")} AND ${appliesTo("r", "s")}
           LEFT JOIN terms t ON t.id = s.term_id
           WHERE s.student_id = $1 AND ${dueOn("r", "t")} IS NOT NULL
           ORDER BY ${dueOn("r", "t")}, r.sort_order, r.name`,
          [auth.id]
        ),
        pool.query(
          `SELECT i.id AS item_id, r.id AS requirement_id, r.name, r.description, r.reviewer_role,
                  TO_CHAR(i.period_start, 'YYYY-MM-DD') AS period_start,
                  TO_CHAR(i.due_date, 'YYYY-MM-DD') AS due_date,
                  CASE i.status WHEN 'Pending' THEN 'Not submitted' ELSE i.status END AS status,
                  d.original_filename, d.review_notes
           FROM deliverable_items i
           JOIN ojt_requirements r ON r.id = i.requirement_id AND r.is_active = TRUE AND r.due_rule = 'weekly'
           LEFT JOIN documents d ON d.id = i.document_id
           WHERE i.student_id = $1
           ORDER BY i.due_date DESC, r.sort_order, r.name`,
          [auth.id]
        ),
      ]);
      return res.json({ deliverables: once.rows, weekly: weekly.rows });
    } catch (error) {
      console.error("GET DELIVERABLES ERROR:", error);
      return res.status(500).json({ message: "Failed to load your requirements." });
    }
  });
}
