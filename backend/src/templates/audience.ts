import type { Pool, PoolClient } from "pg";
import { resolveScope, type Scope } from "../auth/scope";

/*
|--------------------------------------------------------------------------
| WHO A FORM TEMPLATE IS FOR (Plan A, Task 6; design A §8, §9)
|--------------------------------------------------------------------------
|
|   visibleCampuses   the campuses whose templates an account sees: everything
|                     for the administrator and the Director; a trainee's own
|                     campus; a supervisor's trainees' campuses; for faculty,
|                     the campuses their scope (auth/scope.ts resolveScope)
|                     reaches. A template with no campus is for everyone.
|   facultyAudience   the faculty a template's new version is told to: every
|                     active coordinator account acting as a coordinator or an
|                     instructor whose scope, so resolved, sees the template's
|                     campus. The same rule the library list uses, so whoever
|                     is told can open the form, and nobody else is told.
|
| No imports from lifecycle.ts, which uses this file.
|
*/

type Query = Pick<Pool | PoolClient, "query">;
type Who = { role: string; id: string };

/** The campuses whose templates the actor sees: "all", or a list (templates with no campus are for everyone). */
export async function visibleCampuses(db: Query, actor: Who, scope?: Scope): Promise<"all" | number[]> {
  // The administrator keeps the library; the Director approves every campus's forms.
  if (actor.role === "admin" || actor.role === "director") return "all";
  if (actor.role === "student") {
    return (await db.query<{ campus_id: number }>(`SELECT campus_id FROM students WHERE student_id = $1`, [actor.id])).rows.map((r) => r.campus_id);
  }
  if (actor.role === "supervisor") {
    return (
      await db.query<{ campus_id: number }>(`SELECT DISTINCT campus_id FROM students WHERE supervisor_id = $1 AND campus_id IS NOT NULL`, [actor.id])
    ).rows.map((r) => r.campus_id);
  }
  if (!scope || scope.kind !== "grants") return [];
  if (scope.system) return "all";
  const rows = await db.query<{ campus_id: number }>(
    `SELECT unnest($1::int[]) AS campus_id
     UNION SELECT campus_id FROM colleges WHERE id = ANY($2::int[]) AND campus_id IS NOT NULL
     UNION SELECT campus_id FROM programs WHERE id = ANY($3::int[]) AND campus_id IS NOT NULL
     UNION SELECT p.campus_id FROM blocks b JOIN programs p ON p.id = b.program_id WHERE b.id = ANY($4::int[]) AND p.campus_id IS NOT NULL`,
    [scope.campuses, scope.colleges, scope.programs, scope.sections]
  );
  return rows.rows.map((r) => Number(r.campus_id));
}

/** Whether a template of `campusId` (null: every campus) is in `campuses`. */
export const sees = (campuses: "all" | number[], campusId: number | null) => campusId === null || campuses === "all" || campuses.includes(campusId);

export type FacultyMember = { id: string; roles: ("coordinator" | "instructor")[] };

/** A faculty account sees a template of `campusId` acting in `role`: its scope in that role, resolved as a request's would be. */
export async function facultySees(db: Query, id: string, role: "coordinator" | "instructor", campusId: number | null): Promise<boolean> {
  const scope = await resolveScope(db, { role: "coordinator", id, activeRole: role, accountKind: "faculty" });
  if (scope.kind !== "grants") return false;
  return sees(await visibleCampuses(db, { role: "coordinator", id }, scope), campusId);
}

/**
 * The active faculty whose live coordinator or instructor grants, resolved into a scope,
 * see a template of `campusId` (null: every campus); each account once, with the roles
 * in which it sees it.
 */
export async function facultyAudience(db: Query, campusId: number | null): Promise<FacultyMember[]> {
  const candidates = (
    await db.query<{ id: string; roles: string[] }>(
      `SELECT c.coordinator_id AS id, ARRAY_AGG(DISTINCT g.role ORDER BY g.role) AS roles
       FROM coordinators c
       JOIN role_grants g ON g.account_kind = 'faculty' AND TRIM(g.account_id) = TRIM(c.coordinator_id) AND g.revoked_at IS NULL
       WHERE c.is_active AND g.role IN ('coordinator', 'instructor')
       GROUP BY c.coordinator_id
       ORDER BY c.coordinator_id`
    )
  ).rows;
  const audience: FacultyMember[] = [];
  for (const candidate of candidates) {
    const roles: FacultyMember["roles"] = [];
    for (const role of candidate.roles as FacultyMember["roles"]) {
      if (await facultySees(db, candidate.id, role, campusId)) roles.push(role);
    }
    if (roles.length) audience.push({ id: candidate.id, roles });
  }
  return audience;
}
