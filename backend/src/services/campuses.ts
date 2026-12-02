import type { Pool, PoolClient } from "pg";
import { campusOf, HOME_CAMPUS } from "./staffIds";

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
 * The campus (its id) a staff account acts for.
 *
 * INTERIM, until Plan B Task 2 gives accounts role grants with a campus:
 * the campus is the one in a staff ID of the form YY-CODE-NNN
 * (services/staffIds.ts), and Lingayen for any other ID (COORD-0001, a
 * test's made-up ID) or none. Task 2 replaces this with the grant's campus.
 */
export async function campusIdForStaff(db: Db, staffId: string | null | undefined): Promise<number> {
  const code = /^\d{2}-([A-Za-z]+)-\d{3}$/.exec(String(staffId ?? "").trim())?.[1];
  const wanted = (code && campusOf(code)?.code) || HOME_CAMPUS.code;
  const found = await db.query<{ id: number }>(`SELECT id FROM campuses WHERE code = $1`, [wanted]);
  if (found.rows[0]) return found.rows[0].id;
  const home = await db.query<{ id: number }>(`SELECT id FROM campuses WHERE code = $1`, [HOME_CAMPUS.code]);
  return home.rows[0].id;
}
