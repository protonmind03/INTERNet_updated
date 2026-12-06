/*
|--------------------------------------------------------------------------
| REQUIREMENTS INSIDE THE COORDINATOR'S GRANT
|--------------------------------------------------------------------------
|
| A requirement has no campus of its own: it is asked of everyone, or of the
| programs and blocks its applies_to lists (services/deliverables.ts). So
| who may change one is read from those targets (Plan B Task 10, fix round 1):
|
|   staff who cover every campus (a system grant) change any requirement,
|   and may ask one of every program;
|
|   anyone else changes a requirement only when everything it is asked of is
|   inside their grant. One aimed only outside it is not found (404), the
|   same answer as a requirement that does not exist. One asked of every
|   program, or of programs outside the grant as well, is refused (403):
|   changing it would change other campuses' clearance;
|
|   their new requirement, or one they save with no program named, is asked
|   of the programs (and granted sections) inside their grant; they may name
|   only those. A program or block outside is refused as one that does not
|   exist.
|
| Who is told of a change: the active trainees it is asked of, and their
| supervisors. Nobody else.
|
*/

import type { Pool, PoolClient } from "pg";
import { seesEveryone, type Scope } from "../auth/scope";
import { appliesTo } from "./deliverables";

type Db = Pick<Pool | PoolClient, "query">;

export type Targets = { program_ids: number[]; block_ids: number[] };
export type RequirementAccess = { ok: true } | { ok: false; status: 403 | 404; message: string };

const NOT_FOUND: RequirementAccess = { ok: false, status: 404, message: "Requirement not found." };
const EVERY_PROGRAM: RequirementAccess = {
  ok: false,
  status: 403,
  message: "This requirement is asked of every program. Only staff who cover every campus can change it.",
};
const BEYOND_GRANT: RequirementAccess = {
  ok: false,
  status: 403,
  message: "This requirement is also asked of programs outside your access. Only staff who cover every campus can change it.",
};

const idsOf = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((item): item is number => Number.isSafeInteger(item)) : [];

/** The program and block ids a saved applies_to lists. */
export function targetsOf(appliesToValue: unknown): Targets {
  const applies = (appliesToValue ?? {}) as Record<string, unknown>;
  return { program_ids: idsOf(applies.program_ids), block_ids: idsOf(applies.block_ids) };
}

type GrantScope = Extract<Scope, { kind: "grants" }>;
const grantValues = (scope: GrantScope) => [scope.campuses, scope.colleges, scope.programs, scope.sections];

/*
| How many of the targets the grant holds whole (a program on a granted
| campus or college, or granted itself; a block of such a program, or
| granted itself), and how many it touches at all (also a program with a
| granted section). Values: $1 programs, $2 blocks, $3..$6 the grant's.
*/
async function countTargets(db: Db, scope: GrantScope, targets: Targets) {
  const whole = `(p.campus_id = ANY($3::int[]) OR p.college_id = ANY($4::int[]) OR p.id = ANY($5::int[]))`;
  const found = await db.query<{ programs_whole: number; programs_touched: number; blocks_in: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM programs p WHERE p.id = ANY($1::int[]) AND ${whole}) AS programs_whole,
       (SELECT COUNT(*)::int FROM programs p WHERE p.id = ANY($1::int[])
          AND (${whole} OR p.id IN (SELECT b.program_id FROM blocks b WHERE b.id = ANY($6::int[])))) AS programs_touched,
       (SELECT COUNT(*)::int FROM blocks b JOIN programs p ON p.id = b.program_id
          WHERE b.id = ANY($2::int[]) AND (${whole} OR b.id = ANY($6::int[]))) AS blocks_in`,
    [targets.program_ids, targets.block_ids, ...grantValues(scope)]
  );
  return found.rows[0];
}

/**
 * May this scope change requirement `id`? Read before the request's body,
 * so a requirement outside the grant answers 404 whatever was sent.
 */
export async function requirementAccess(db: Db, scope: Scope, id: unknown): Promise<RequirementAccess> {
  if (!/^[0-9]{1,9}$/.test(String(id))) return NOT_FOUND;
  const found = await db.query<{ applies_to: unknown }>(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [String(id)]);
  if (found.rows.length === 0) return NOT_FOUND;
  if (seesEveryone(scope)) return { ok: true };
  if (scope.kind !== "grants") return NOT_FOUND;
  const targets = targetsOf(found.rows[0].applies_to);
  const named = targets.program_ids.length + targets.block_ids.length;
  if (named === 0) return EVERY_PROGRAM;
  const counts = await countTargets(db, scope, targets);
  if (counts.programs_touched + counts.blocks_in === 0) return NOT_FOUND;
  if (counts.programs_whole + counts.blocks_in < named) return BEYOND_GRANT;
  return { ok: true };
}

/** True when this scope may ask a requirement of every one of these programs and blocks (all exist, all inside). */
export async function targetsInScope(db: Db, scope: Scope, targets: Targets): Promise<boolean> {
  if (seesEveryone(scope)) return true;
  if (scope.kind !== "grants") return false;
  const counts = await countTargets(db, scope, targets);
  return counts.programs_whole === targets.program_ids.length && counts.blocks_in === targets.block_ids.length;
}

/**
 * What a requirement with no program named is asked of, for this scope:
 * null for staff who cover every campus (everyone); otherwise the programs
 * the grant holds whole and the granted sections of any other program.
 */
export async function defaultTargets(db: Db, scope: Scope): Promise<Targets | null> {
  if (seesEveryone(scope)) return null;
  if (scope.kind !== "grants") return { program_ids: [], block_ids: [] };
  const found = await db.query<{ program_ids: number[]; block_ids: number[] }>(
    `WITH whole AS (
       SELECT p.id FROM programs p
       WHERE p.campus_id = ANY($1::int[]) OR p.college_id = ANY($2::int[]) OR p.id = ANY($3::int[])
     )
     SELECT COALESCE((SELECT ARRAY_AGG(id ORDER BY id) FROM whole), '{}') AS program_ids,
            COALESCE((SELECT ARRAY_AGG(b.id ORDER BY b.id) FROM blocks b
                      WHERE b.id = ANY($4::int[]) AND b.program_id NOT IN (SELECT id FROM whole)), '{}') AS block_ids`,
    grantValues(scope)
  );
  return { program_ids: found.rows[0].program_ids.map(Number), block_ids: found.rows[0].block_ids.map(Number) };
}

/** Who is told about requirement `id`: the active trainees it is asked of, and their active supervisors. */
export async function requirementAudience(db: Db, id: number | string): Promise<{ students: string[]; supervisors: string[] }> {
  const found = await db.query<{ student_id: string | null; supervisor_id: string | null }>(
    `WITH asked AS (
       SELECT s.student_id, s.supervisor_id FROM ojt_requirements r
       JOIN students s ON s.is_active = TRUE AND ${appliesTo("r", "s")}
       WHERE r.id = $1
     )
     SELECT student_id::text, NULL AS supervisor_id FROM asked
     UNION
     SELECT NULL, sup.supervisor_id::text FROM supervisors sup
     WHERE sup.is_active = TRUE
       AND TRIM(sup.supervisor_id::text) IN (SELECT TRIM(supervisor_id::text) FROM asked WHERE supervisor_id IS NOT NULL)`,
    [String(id)]
  );
  return {
    students: found.rows.flatMap((row) => (row.student_id ? [row.student_id] : [])),
    supervisors: found.rows.flatMap((row) => (row.supervisor_id ? [row.supervisor_id] : [])),
  };
}
