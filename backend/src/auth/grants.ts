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

/** A column name ("c.coordinator_id") and a parameter ("$1"), the only things written into the SQL below. */
const COLUMN = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
const PARAM = /^\$\d{1,3}$/;

/**
 * SQL: the coordinators row named by `column` (its coordinator_id) holds a
 * LIVE coordinator grant. "Is a coordinator" means this everywhere: an
 * instructor is a coordinators row too, and holds none (Plan B Task 6 fix
 * round 1). A column name only; never user input.
 */
export function liveCoordinatorSql(column: string): string {
  if (!COLUMN.test(column)) throw new Error(`Not a column name: ${column}`);
  return (
    `EXISTS (SELECT 1 FROM role_grants live_g WHERE live_g.account_kind = 'faculty' AND live_g.account_id = ${column}` +
    ` AND live_g.role = 'coordinator' AND live_g.revoked_at IS NULL)`
  );
}

/** SQL: the grant row `g` reaches the students row `s` (its program row `p`, LEFT JOINed): the reach of auth/scope.ts traineeScopeSql for one grant. */
function grantReachesStudentSql(g: string, s: string, p: string): string {
  return (
    `((${g}.scope_kind = 'campus' AND ${g}.scope_id = ${s}.campus_id)` +
    ` OR (${g}.scope_kind = 'college' AND ${g}.scope_id = ${p}.college_id)` +
    ` OR (${g}.scope_kind = 'program' AND ${g}.scope_id = ${s}.program_id)` +
    ` OR (${g}.scope_kind = 'section' AND ${g}.scope_id = ${s}.block_id))`
  );
}

/** SQL: the campus the grant row `g` is on (a campus grant's own; a college's, program's or section's campus). */
function grantCampusSql(g: string): string {
  return (
    `(CASE ${g}.scope_kind WHEN 'campus' THEN ${g}.scope_id` +
    ` WHEN 'college' THEN (SELECT campus_id FROM colleges WHERE id = ${g}.scope_id)` +
    ` WHEN 'program' THEN (SELECT campus_id FROM programs WHERE id = ${g}.scope_id)` +
    ` WHEN 'section' THEN (SELECT gp.campus_id FROM blocks gb JOIN programs gp ON gp.id = gb.program_id WHERE gb.id = ${g}.scope_id) END)`
  );
}

/**
 * SQL: the coordinators row named by `column` holds a live coordinator grant
 * that reaches the student whose id is the parameter `studentParam` ("$1"):
 * a system grant, or the student's campus, the college or the program of
 * their program, or their section (the reach of auth/scope.ts
 * traineeScopeSql). A NULL student is reached by a system grant only. For
 * who is told of something about one trainee (Plan B Task 10: a concern used
 * to reach every coordinator on every campus). Never user input.
 */
export function coordinatorCoversStudentSql(column: string, studentParam: string): string {
  if (!COLUMN.test(column)) throw new Error(`Not a column name: ${column}`);
  if (!PARAM.test(studentParam)) throw new Error(`Not a parameter: ${studentParam}`);
  return (
    `EXISTS (SELECT 1 FROM role_grants cov_g WHERE cov_g.account_kind = 'faculty' AND cov_g.account_id = ${column}` +
    ` AND cov_g.role = 'coordinator' AND cov_g.revoked_at IS NULL AND (cov_g.scope_kind = 'system'` +
    ` OR EXISTS (SELECT 1 FROM students cov_s LEFT JOIN programs cov_p ON cov_p.id = cov_s.program_id` +
    ` WHERE TRIM(cov_s.student_id::text) = TRIM(${studentParam}::text)` +
    ` AND ${grantReachesStudentSql("cov_g", "cov_s", "cov_p")})))`
  );
}

/**
 * SQL: the coordinators row named by `column` holds a live coordinator grant
 * that sees the supervisor whose id is the parameter `supervisorParam`: a
 * system grant; or the supervisor's company is linked to the grant's campus
 * (a supervisor with no company record is on Lingayen); or a trainee the
 * grant reaches is supervised by them or placed at their company. The reach
 * of auth/scope.ts supervisorScopeSql, for one coordinator. For who is told
 * of something about a supervisor and no trainee (a supervisor's concern that
 * names no intern), and whose card a supervisor is shown. Never user input.
 */
export function coordinatorCoversSupervisorSql(column: string, supervisorParam: string): string {
  if (!COLUMN.test(column)) throw new Error(`Not a column name: ${column}`);
  if (!PARAM.test(supervisorParam)) throw new Error(`Not a parameter: ${supervisorParam}`);
  return (
    `EXISTS (SELECT 1 FROM role_grants csup_g WHERE csup_g.account_kind = 'faculty' AND csup_g.account_id = ${column}` +
    ` AND csup_g.role = 'coordinator' AND csup_g.revoked_at IS NULL AND (csup_g.scope_kind = 'system'` +
    ` OR EXISTS (SELECT 1 FROM supervisors csup_p WHERE TRIM(csup_p.supervisor_id::text) = TRIM(${supervisorParam}::text) AND (` +
    `${grantCampusSql("csup_g")} IN (SELECT csup_cc.campus_id FROM company_campuses csup_cc WHERE csup_cc.company_id = csup_p.company_id)` +
    ` OR (csup_p.company_id IS NULL AND ${grantCampusSql("csup_g")} = (SELECT id FROM campuses WHERE code = 'LN'))` +
    ` OR EXISTS (SELECT 1 FROM students csup_s LEFT JOIN programs csup_sp ON csup_sp.id = csup_s.program_id` +
    ` WHERE (TRIM(csup_s.supervisor_id::text) = TRIM(csup_p.supervisor_id::text) OR csup_s.company_id = csup_p.company_id)` +
    ` AND ${grantReachesStudentSql("csup_g", "csup_s", "csup_sp")})))))`
  );
}

/**
 * Who a coordinator notification is about. It reaches only the coordinators
 * whose grant covers that trainee (coordinatorCoversStudentSql) or, for one
 * about a supervisor and no trainee, that supervisor
 * (coordinatorCoversSupervisorSql). There is no "every coordinator".
 */
export type CoordinatorAudience = { studentId: string } | { supervisorId: string };

/** The recipients' condition and its one value, for `about`, on the coordinators row under `column`. */
export function coordinatorAudienceSql(column: string, about: CoordinatorAudience): { sql: string; value: string } {
  return "studentId" in about
    ? { sql: coordinatorCoversStudentSql(column, "$1"), value: about.studentId }
    : { sql: coordinatorCoversSupervisorSql(column, "$1"), value: about.supervisorId };
}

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

/*
| Writing grants. No trigger grants anything (migration 095): the code that
| creates an account or changes what it may see calls these, inside its own
| transaction, naming who granted. Each grant made or revoked is written to
| the audit log as grant.create / grant.revoke (entity role_grant).
*/

export type GrantActor = { role: "coordinator" | "director" | "admin"; id: string };
export type GrantAccount = { kind: AccountKind; id: string };
export type GrantScope = { scopeKind: ScopeKind; scopeId: number | null };

async function auditGrant(db: Db, action: "grant.create" | "grant.revoke", grantId: number, account: GrantAccount, role: GrantRole, scope: GrantScope, actor: GrantActor) {
  await db.query(
    `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, 'role_grant', $4, $5)`,
    [
      actor.role,
      actor.id,
      action,
      String(grantId),
      JSON.stringify({ account_kind: account.kind, account_id: account.id, role, scope_kind: scope.scopeKind, scope_id: scope.scopeId }),
    ]
  );
}

/** Gives the account one grant, unless it already holds it live. The new grant's id, or null. */
export async function grantRole(db: Db, account: GrantAccount, role: GrantRole, scope: GrantScope, actor: GrantActor, reason: string): Promise<number | null> {
  const made = await db.query<{ id: string }>(
    `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id, granted_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [account.kind, account.id, role, scope.scopeKind, scope.scopeId, actor.id, reason]
  );
  if (made.rows.length === 0) return null;
  const id = Number(made.rows[0].id);
  await auditGrant(db, "grant.create", id, account, role, scope, actor);
  return id;
}

/**
 * The account's live grants of one role become exactly `wanted`: the others
 * are revoked, the missing ones given. An empty list leaves no grant (the
 * account then sees no trainee).
 */
export async function setGrants(
  db: Db,
  account: GrantAccount,
  role: GrantRole,
  wanted: GrantScope[],
  actor: GrantActor,
  reason: string
): Promise<{ granted: number; revoked: number }> {
  const key = (scope: GrantScope) => `${scope.scopeKind}:${scope.scopeId ?? 0}`;
  const keep = new Set(wanted.map(key));
  const live = await db.query<{ id: string; scope_kind: ScopeKind; scope_id: number | null }>(
    `SELECT id, scope_kind, scope_id FROM role_grants
     WHERE account_kind = $1 AND account_id = $2 AND role = $3 AND revoked_at IS NULL
     FOR UPDATE`,
    [account.kind, account.id, role]
  );
  let revoked = 0;
  for (const row of live.rows) {
    const scope = { scopeKind: row.scope_kind, scopeId: row.scope_id === null ? null : Number(row.scope_id) };
    if (keep.has(key(scope))) continue;
    await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`, [row.id, actor.id]);
    await auditGrant(db, "grant.revoke", Number(row.id), account, role, scope, actor);
    revoked += 1;
  }
  const held = new Set(live.rows.map((row) => key({ scopeKind: row.scope_kind, scopeId: row.scope_id === null ? null : Number(row.scope_id) })));
  let granted = 0;
  for (const scope of wanted) {
    if (held.has(key(scope))) continue;
    if ((await grantRole(db, account, role, scope, actor, reason)) !== null) granted += 1;
    held.add(key(scope));
  }
  return { granted, revoked };
}

/**
 * Ends one live grant by its id (the Director's revoke). The revoked grant,
 * or null when there is none live with that id. Audited as grant.revoke.
 */
export async function revokeGrant(
  db: Db,
  grantId: number,
  actor: GrantActor
): Promise<{ account: GrantAccount; role: GrantRole; scope: GrantScope } | null> {
  const made = await db.query<{ account_kind: AccountKind; account_id: string; role: GrantRole; scope_kind: ScopeKind; scope_id: number | null }>(
    `UPDATE role_grants SET revoked_at = NOW(), revoked_by = $2
     WHERE id = $1 AND revoked_at IS NULL
     RETURNING account_kind, account_id, role, scope_kind, scope_id`,
    [grantId, actor.id]
  );
  if (made.rows.length === 0) return null;
  const row = made.rows[0];
  const account = { kind: row.account_kind, id: row.account_id };
  const scope = { scopeKind: row.scope_kind, scopeId: row.scope_id === null ? null : Number(row.scope_id) };
  await auditGrant(db, "grant.revoke", grantId, account, row.role, scope, actor);
  return { account, role: row.role, scope };
}
