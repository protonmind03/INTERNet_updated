import type { Pool, PoolClient } from "pg";

/*
| A staff account's role grants (migration 095): which role it may act in,
| over which part of the university. Only live grants (revoked_at IS NULL)
| count, read fresh on every request, so a revoked grant stops at the next
| request. The account tables stay as they are: 'faculty' is a row of
| coordinators, 'director' of directors, 'admin' of system_admins.
*/

export type GrantRole = "instructor" | "coordinator" | "director" | "admin";
export type ScopeKind = "system" | "campus" | "college" | "program" | "section";
export type AccountKind = "faculty" | "director" | "admin";

export type Grant = { role: GrantRole; scopeKind: ScopeKind; scopeId: number | null };

type Db = Pick<Pool | PoolClient, "query">;

/** The account's live grants. */
export async function loadGrants(pool: Db, accountKind: AccountKind, accountId: string): Promise<Grant[]> {
  const found = await pool.query<{ role: GrantRole; scope_kind: ScopeKind; scope_id: number | null }>(
    `SELECT role, scope_kind, scope_id FROM role_grants
     WHERE account_kind = $1 AND account_id = $2 AND revoked_at IS NULL
     ORDER BY id`,
    [accountKind, accountId]
  );
  return found.rows.map((row) => ({
    role: row.role,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id === null ? null : Number(row.scope_id),
  }));
}
