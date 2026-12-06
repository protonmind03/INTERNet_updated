import type { Pool, PoolClient } from "pg";

/*
| Where a supervisor sits in a company (migration 097).
|
| A department is a row of one company. Every write of a supervisor's
| department goes through placeSupervisor, which answers the department_id to
| store or throws a 400: a department of another company is refused, free
| text (an old client, an import) is matched to a department of the
| supervisor's own company by name without regard to case, and anything that
| matches none is "Unassigned". It never makes a department: only a
| coordinator does, on the company's record.
*/

type Db = Pool | PoolClient;

/** The name every company's unplaced supervisors are under. */
export const UNASSIGNED = "Unassigned";

/** Reads a supervisor's department as the name (NULL when unplaced): what `department` used to be. */
export const departmentName = (supervisorAlias: string) => `supervisor_department_name(${supervisorAlias})`;

/**
 * The typed department to keep as holding text in legacy_department: only when
 * the supervisor has no company, so there is no department to place it in.
 * Otherwise null (the legacy text is left alone).
 */
export const holdingText = (companyId: number | null, name: unknown): string | null =>
  companyId === null ? tidyName(name) || null : null;

export class DepartmentError extends Error {
  constructor(public status: number, public reply: string) {
    super(reply);
  }
}

/** One name, as typed: trimmed, inner runs of spaces made one. */
export const tidyName = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ");

/** The company the supervisors' trigger would link a company name to (migration 020). */
export async function companyIdByName(db: Db, name: unknown): Promise<number | null> {
  const typed = tidyName(name);
  if (!typed) return null;
  const found = await db.query<{ id: number }>(`SELECT id FROM companies WHERE LOWER(TRIM(name)) = LOWER($1)`, [typed]);
  return found.rows[0]?.id ?? null;
}

/**
 * The department_id to store for a supervisor of `companyId`: `id` if one is
 * given (must be this company's), else the department of that name, else
 * "Unassigned". Null when the supervisor has no company: a department needs one.
 */
export async function placeSupervisor(
  db: Db,
  companyId: number | null,
  want: { id?: unknown; name?: unknown; currentId?: number | null }
): Promise<number | null> {
  if (companyId === null) return null;
  const given = want.id === undefined || want.id === null || want.id === "" ? null : want.id;
  if (given !== null) {
    if (!/^\d{1,9}$/.test(String(given))) throw new DepartmentError(400, "Choose a department from the list.");
    const own = await db.query(`SELECT 1 FROM departments WHERE id = $1 AND company_id = $2`, [Number(given), companyId]);
    if (own.rows.length === 0) throw new DepartmentError(400, "That department belongs to another company. Choose one of this company's departments.");
    return Number(given);
  }
  const typed = tidyName(want.name);
  if (typed) {
    // Plan B Task 8: the supervisor's own department, when it already has the
    // name, is kept: two of a company's sites can share a department name, and
    // the lookup below would move a branch supervisor to the main office's.
    if (want.currentId !== undefined && want.currentId !== null) {
      const same = await db.query<{ id: number }>(
        `SELECT id FROM departments WHERE id = $1 AND company_id = $2 AND LOWER(name) = LOWER($3)`,
        [want.currentId, companyId, typed]
      );
      if (same.rows[0]) return same.rows[0].id;
    }
    const byName = await db.query<{ id: number }>(
      `SELECT id FROM departments WHERE company_id = $1 AND LOWER(name) = LOWER($2) ORDER BY branch_id NULLS FIRST, id LIMIT 1`,
      [companyId, typed]
    );
    if (byName.rows[0]) return byName.rows[0].id;
  }
  const unassigned = await db.query<{ id: number }>(`SELECT ensure_unassigned_department($1) AS id`, [companyId]);
  return unassigned.rows[0].id;
}
