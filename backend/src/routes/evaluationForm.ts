import type express from "express";
import type { Pool } from "pg";
import { currentScope, seesEveryone, sharedRecordsScope } from "../auth/scope";
import { isWeighted, readGrading, type GradedCriterion } from "../services/evaluationGrade";

/*
|--------------------------------------------------------------------------
| THE FINAL EVALUATION FORM (FM-13): THE ROUTES
|--------------------------------------------------------------------------
|
| The one form supervisors fill in at the end of the OJT, shared by every
| campus. The form in use is the active row of evaluation_forms; saving a
| changed form adds a row, so an evaluation already submitted keeps the
| criteria it was written on (migration 031). Filling it in and reading a
| trainee's are in routes/extensions.ts.
|
*/

// Since November 2026 (migration 074) a criterion may carry a weight and a
// sentence for each rating, as PSU's FM-AA-INT-13 does; a weighted form
// gives an OJT grade (services/evaluationGrade.ts).
type FormCriterion = GradedCriterion;

type Role = "student" | "supervisor" | "coordinator" | "director";
type Authed = express.Request & { auth?: { role: Role; id: string } };

type Dependencies = {
  pool: Pool;
  requireRole: (roles: Role | Role[]) => express.RequestHandler;
  requireStaff: express.RequestHandler;
};

const FORM_COLUMNS = `f.id, f.name, f.scale_max, f.criteria, f.is_sample, f.created_at`;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The form in use, or null. */
export function activeEvaluationForm(pool: Pick<Pool, "query">) {
  return pool
    .query<{ id: number; name: string; scale_max: number; criteria: FormCriterion[]; is_sample: boolean }>(
      `SELECT ${FORM_COLUMNS} FROM evaluation_forms f WHERE f.is_active = TRUE ORDER BY f.id DESC LIMIT 1`
    )
    .then((result) => result.rows[0] ?? null);
}

export function registerEvaluationFormRoutes(app: express.Express, deps: Dependencies): void {
  const { pool, requireRole, requireStaff } = deps;

  app.get(
    "/api/evaluation-form",
    requireRole(["student", "supervisor", "coordinator", "director"]),
    async (_req, res) => {
      try {
        // can_edit: whether this account may revise the shared form (staff covering every campus; an
        // office coordinator while no system-scope account is active: auth/scope.ts sharedRecordsScope).
        return res.json({ form: await activeEvaluationForm(pool), can_edit: seesEveryone(await sharedRecordsScope(pool, currentScope())) });
      } catch (error) {
        console.error("GET EVALUATION FORM ERROR:", error);
        return res.status(500).json({ message: "Failed to load the evaluation form." });
      }
    }
  );

  // The one FM-13 form is shared by every campus, so only staff whose scope covers every campus
  // (the Director, or a system grant) may revise it: a campus coordinator is refused before the body is read.
  // While no system-scope account is active, the office coordinator may (sharedRecordsScope; final review I2).
  app.put("/api/coordinator/evaluation-form", requireStaff, async (req, res) => {
    try {
      if (!seesEveryone(await sharedRecordsScope(pool, currentScope()))) {
        // A Director who lands here has lost their system grant: the OJT Director cannot be the one to ask.
        const ask = (req as Authed).auth?.role === "director" ? "Ask the IT administrator to check your access." : "Ask the OJT Director to change it.";
        return res.status(403).json({
          code: "FORM_IS_SHARED",
          message: `The final evaluation form is shared by every campus. ${ask}`,
        });
      }
      const input = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const name = text(input.name);
      const scale = Number(input.scale_max);
      if (name.length < 3 || name.length > 100) {
        return res.status(400).json({ message: "Give the form a name (3 to 100 characters)." });
      }
      if (!Number.isInteger(scale) || scale < 3 || scale > 10) {
        return res.status(400).json({ message: "The top of the rating scale must be a whole number from 3 to 10." });
      }
      if (!Array.isArray(input.criteria) || input.criteria.length < 2 || input.criteria.length > 20) {
        return res.status(400).json({ message: "A form needs 2 to 20 criteria." });
      }
      const criteria: FormCriterion[] = [];
      for (const [index, raw] of input.criteria.entries()) {
        const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const label = text(item.label);
        const description = text(item.description);
        if (label.length < 3 || label.length > 80) {
          return res.status(400).json({ message: `Criterion ${index + 1} needs a name (3 to 80 characters).` });
        }
        if (description.length > 300) {
          return res.status(400).json({ message: `Keep the description of "${label}" to 300 characters.` });
        }
        if (criteria.some((other) => other.label.toLowerCase() === label.toLowerCase())) {
          return res.status(400).json({ message: `"${label}" is on the form twice.` });
        }
        const grading = readGrading(item, label, scale);
        if ("problem" in grading) return res.status(400).json({ message: grading.problem });
        criteria.push({ key: `c${index + 1}`, label, description, ...grading });
      }
      // Weights are all or nothing, and add up to 100.
      const weighted = criteria.filter((criterion) => criterion.weight !== undefined).length;
      if (weighted > 0 && (weighted < criteria.length || !isWeighted(criteria))) {
        return res.status(400).json({ message: "Give every criterion a weight, adding up to 100%, or give none." });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`UPDATE evaluation_forms SET is_active = FALSE WHERE is_active = TRUE`);
        const saved = await client.query(
          `INSERT INTO evaluation_forms AS f (name, scale_max, criteria, is_active, is_sample, created_by)
           VALUES ($1, $2, $3::jsonb, TRUE, FALSE, $4)
           RETURNING ${FORM_COLUMNS}`,
          [name, scale, JSON.stringify(criteria), (req as Authed).auth!.id]
        );
        await client.query("COMMIT");
        return res.json({ message: "Evaluation form saved.", form: saved.rows[0] });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error("SAVE EVALUATION FORM ERROR:", error);
      return res.status(500).json({ message: "Failed to save the evaluation form." });
    }
  });
}
