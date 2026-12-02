import type { Pool, PoolClient } from "pg";
import type { Scope } from "../auth/scope";
import { Forbidden, httpError } from "./httpError";

type Db = Pick<Pool | PoolClient, "query">;

export type CampusRow = { id: number; code: string; name: string; is_active: boolean; onboarded_at: string | null };

/** Every campus, the active ones first (migration 094). */
export async function listCampuses(db: Db): Promise<CampusRow[]> {
  const found = await db.query<CampusRow>(
    `SELECT id, code, name, is_active, onboarded_at FROM campuses ORDER BY is_active DESC, name`
  );
  return found.rows;
}

/**
 * The campus a new student or college goes on: one the acting account's
 * grants cover (auth/scope.ts). A campus grant covers its campus; a college,
 * program or section grant, the campus that row is on; a system grant,
 * every active campus. One campus: that one. Several: the request must name
 * one of them (campus_id), else 400. None, or a named campus outside them: 403.
 */
export async function campusForCreate(db: Db, scope: Scope, requested: unknown): Promise<number> {
  if (scope.kind !== "grants") throw new Forbidden("Your account cannot add records on any campus.");
  const found = await db.query<{ id: number }>(
    `SELECT DISTINCT id FROM (
       SELECT id FROM campuses WHERE id = ANY($1::int[])
       UNION SELECT campus_id FROM colleges WHERE id = ANY($2::int[])
       UNION SELECT campus_id FROM programs WHERE id = ANY($3::int[])
       UNION SELECT p.campus_id FROM blocks b JOIN programs p ON p.id = b.program_id WHERE b.id = ANY($4::int[])
       UNION SELECT id FROM campuses WHERE $5::boolean AND is_active
     ) mine (id) ORDER BY id`,
    [scope.campuses, scope.colleges, scope.programs, scope.sections, scope.system]
  );
  const mine = found.rows.map((row) => Number(row.id));
  const named = requested === undefined || requested === null || requested === "" ? null : Number(requested);
  if (named !== null) {
    if (!Number.isInteger(named) || !mine.includes(named)) throw new Forbidden("That campus is not one of yours.");
    return named;
  }
  if (mine.length === 1) return mine[0];
  if (mine.length === 0) throw new Forbidden("Your account cannot add records on any campus.");
  throw httpError(400, "Say which campus (campus_id): your account covers more than one.");
}
