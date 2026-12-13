import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";
import { NotFound } from "../services/httpError";
import { logger } from "../services/logger";
import { loadGrants, type AccountKind, type Grant } from "./grants";

/*
|--------------------------------------------------------------------------
| WHICH TRAINEES THE SIGNED-IN PERSON MAY SEE (Plan B Task 2, migration 095)
|--------------------------------------------------------------------------
|
| One answer, worked out once per request from who is signed in:
|
|   student      their own record
|   supervisor   the trainees they supervise
|   faculty /    the union of their live role grants for the role they act
|   director     in (role_grants): campuses, colleges, programs, sections,
|                or the whole system
|   admin        none: the administrator runs accounts, never trainee data
|                (routes/admin.ts), whatever grant they hold
|
| Fail closed. No grant is {kind:'none'}, and traineeScopeSql turns 'none'
| into FALSE: nothing. There is no "null means everyone" any more; seeing
| everyone takes a 'system' grant, written down in role_grants.
|
| The middleware (server.ts: requireCoordinator, requireRole) resolves the
| scope after the token check and runs the rest of the request inside it
| (withScope). A query helper that finds no scope is a bug: in the test
| environment it throws ScopeMissingError; in production it logs and sees
| nothing.
|
| Records. A route that names a student (:studentId, a person route, or a
| record in SCOPED_RECORDS below) is checked for staff before the handler
| runs: a student outside the scope answers the same 404 as one that does
| not exist, so the check tells nothing about who is there.
|
*/

export type Scope =
  | { kind: "student"; studentId: string }
  | { kind: "supervisor"; supervisorId: string }
  | {
      kind: "grants";
      role: Grant["role"];
      campuses: number[];
      colleges: number[];
      programs: number[];
      sections: number[];
      system: boolean;
    }
  | { kind: "none" };

/** Who a request is from, as the auth middleware read it from the token. */
export type ScopeAuth = {
  role: "coordinator" | "supervisor" | "student" | "director" | "admin";
  id: string;
  activeRole?: string;
  accountKind?: string;
};

type Db = Pick<Pool | PoolClient, "query">;

const NONE: Scope = Object.freeze({ kind: "none" }) as Scope;

export class ScopeMissingError extends Error {
  constructor() {
    super("A trainee query ran outside a request scope (auth/scope.ts withScope).");
    this.name = "ScopeMissingError";
  }
}

/*
| Tokens. Since 095 a token carries the account kind and the role it acts in.
| A token made before has neither: it acts in the role it was signed for,
| so nobody is signed out.
*/

const ACCOUNT_KIND: Record<ScopeAuth["role"], string> = {
  student: "student",
  supervisor: "supervisor",
  coordinator: "faculty",
  director: "director",
  admin: "admin",
};

const ACTIVE_ROLES: Record<string, readonly string[]> = {
  student: ["student"],
  supervisor: ["supervisor"],
  faculty: ["coordinator", "instructor"],
  director: ["director"],
  admin: ["admin"],
};

/** The account kind and active role a token for `role` says, or null when they do not fit the role. */
export function tokenRoles(
  role: ScopeAuth["role"],
  claims: { activeRole?: unknown; accountKind?: unknown; [claim: string]: unknown }
): { accountKind: string; activeRole: string } | null {
  const accountKind = ACCOUNT_KIND[role];
  if (claims.accountKind !== undefined && claims.accountKind !== accountKind) return null;
  const activeRole = claims.activeRole === undefined ? role : claims.activeRole;
  if (typeof activeRole !== "string" || !ACTIVE_ROLES[accountKind].includes(activeRole)) return null;
  return { accountKind, activeRole };
}

/** The scope of one request. Reads the grants fresh: a revoked grant stops here. */
export async function resolveScope(pool: Db, auth: ScopeAuth): Promise<Scope> {
  const roles = tokenRoles(auth.role, auth);
  if (!roles) return NONE;
  switch (auth.role) {
    case "student":
      return { kind: "student", studentId: auth.id };
    case "supervisor":
      return { kind: "supervisor", supervisorId: auth.id };
    case "admin":
      return NONE;
    case "coordinator":
    case "director": {
      const grants = (await loadGrants(pool, roles.accountKind as AccountKind, auth.id)).filter(
        (grant) => grant.role === roles.activeRole
      );
      if (roles.activeRole === "instructor") return instructorScope(pool, auth.id, grants);
      return scopeOfGrants(roles.activeRole as Grant["role"], grants);
    }
    default:
      return NONE;
  }
}

/** The union of some grants of one role; none at all is 'none'. */
export function scopeOfGrants(role: Grant["role"], grants: Grant[]): Scope {
  if (grants.length === 0) return NONE;
  const ids = (kind: Grant["scopeKind"]) =>
    [...new Set(grants.filter((grant) => grant.scopeKind === kind && grant.scopeId !== null).map((grant) => Number(grant.scopeId)))];
  return {
    kind: "grants",
    role,
    campuses: ids("campus"),
    colleges: ids("college"),
    programs: ids("program"),
    sections: ids("section"),
    system: grants.some((grant) => grant.scopeKind === "system"),
  };
}

/**
 * An Instructor's scope: the sections they teach in a term that is open
 * (instructor_sections, migration 096), and only those inside what their
 * live instructor grants reach. The grants are the ceiling (a program, or
 * wider, the coordinator who made the account held); revoking one takes its
 * sections away at the next request. No live grant, or no section, is
 * nothing at all: the scope has empty lists, which match no trainee.
 */
async function instructorScope(pool: Db, accountId: string, grants: Grant[]): Promise<Scope> {
  if (grants.length === 0) return NONE;
  const ceiling = scopeOfGrants("instructor", grants);
  if (ceiling.kind !== "grants") return NONE;
  const taught = await pool.query<{ block_id: number }>(
    `SELECT DISTINCT isec.block_id
     FROM instructor_sections isec
     JOIN terms t ON t.id = isec.term_id AND t.is_closed = FALSE
     JOIN blocks b ON b.id = isec.block_id AND b.term_id = isec.term_id
     JOIN programs p ON p.id = b.program_id
     WHERE isec.account_id = $1
       AND ($2::boolean OR p.campus_id = ANY($3::int[]) OR p.college_id = ANY($4::int[])
            OR p.id = ANY($5::int[]) OR b.id = ANY($6::int[]))`,
    [accountId, ceiling.system, ceiling.campuses, ceiling.colleges, ceiling.programs, ceiling.sections]
  );
  return {
    kind: "grants",
    role: "instructor",
    campuses: [],
    colleges: [],
    programs: [],
    sections: taught.rows.map((row) => Number(row.block_id)),
    system: false,
  };
}

const current = new AsyncLocalStorage<Scope>();

/** Runs the rest of a request under a scope. */
export function withScope<T>(scope: Scope, run: () => T): T {
  return current.run(scope, run);
}

function failLoudly(): boolean {
  return process.env.ALLOW_TEST_WRITES === "true" && process.env.NODE_ENV !== "production";
}

/** The scope of the request being served. Outside one: a bug, so it throws in tests and sees nothing in production. */
export function currentScope(): Scope {
  const scope = current.getStore();
  if (scope) return scope;
  const err = new ScopeMissingError();
  if (failLoudly()) throw err;
  logger.error({ err }, "trainee query without a scope; answered with nothing");
  return NONE;
}

/**
 * For readStudentFilters only, which also parses filters outside a request
 * (the api*.test.cjs files check the parsing alone): the request's scope; outside a
 * request, nothing in the test environment and 'none' (logged) in production.
 * Every route that calls it runs behind the auth middleware, which always
 * sets a scope.
 */
export function scopeForFilters(): Scope | undefined {
  const scope = current.getStore();
  if (scope || failLoudly()) return scope;
  return currentScope();
}

/** True when the scope is every trainee (a system grant). */
export function seesEveryone(scope: Scope): boolean {
  return scope.kind === "grants" && scope.system;
}

const ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * SQL: the students row under `alias` ("" for bare columns) is inside the
 * scope. Its values are numbered from paramOffset + 1. Never empty: 'none'
 * is FALSE and a system grant TRUE.
 */
export function traineeScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] } {
  if (alias !== "" && !ALIAS.test(alias)) throw new Error(`Not a table alias: ${alias}`);
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  const at = (n: number) => `$${paramOffset + n}`;
  switch (scope.kind) {
    case "student":
      return { sql: `TRIM(${column("student_id")}::text) = TRIM(${at(1)}::text)`, values: [scope.studentId] };
    case "supervisor":
      return { sql: `TRIM(${column("supervisor_id")}::text) = TRIM(${at(1)}::text)`, values: [scope.supervisorId] };
    case "grants":
      if (scope.system) return { sql: "TRUE", values: [] };
      return {
        sql:
          `(${column("campus_id")} = ANY(${at(1)}::int[])` +
          ` OR ${column("program_id")} IN (SELECT id FROM programs WHERE college_id = ANY(${at(2)}::int[]) OR id = ANY(${at(3)}::int[]))` +
          ` OR ${column("block_id")} = ANY(${at(4)}::int[]))`,
        values: [scope.campuses, scope.colleges, scope.programs, scope.sections],
      };
    default:
      return { sql: "FALSE", values: [] };
  }
}

/*
| Companies and supervisors (Plan B Task 4). A company is on the campuses it
| is linked to (company_campuses, migration 094). A staff grant sees:
|
|   companies   linked to a campus the grant reaches (a campus grant's own;
|               the campus a granted college, program or section is on),
|               or where a trainee inside the scope is placed
|   supervisors of those companies, or of a trainee inside the scope
|
| A trainee sees their own company and supervisor; a supervisor their own
| company and themselves. As for trainees: 'none' is FALSE, a system grant
| TRUE.
|
| A supervisor linked to no company record (their company typed, not yet
| recorded) is on Lingayen, as a company linked to no campus is (migration
| 094 links every new company there until a campus is chosen): a grant
| reaching Lingayen sees them; any other grant only when they supervise a
| trainee inside it.
*/

/** SQL: the id of the campus a row with none is on (migration 094's default). */
const DEFAULT_CAMPUS_SQL = "(SELECT id FROM campuses WHERE code = 'LN')";

/** SQL: the ids of the campuses a staff grant reaches. Its four values are the trainee clause's, in the same order. */
function grantCampusesSql(at: (n: number) => string): string {
  return (
    `SELECT id FROM campuses WHERE id = ANY(${at(1)}::int[])` +
    ` UNION SELECT campus_id FROM colleges WHERE id = ANY(${at(2)}::int[])` +
    ` UNION SELECT campus_id FROM programs WHERE id = ANY(${at(3)}::int[])` +
    ` UNION SELECT p.campus_id FROM blocks b JOIN programs p ON p.id = b.program_id WHERE b.id = ANY(${at(4)}::int[])`
  );
}

/**
 * SQL: the companies row under `alias` is inside the scope. Values numbered
 * from paramOffset + 1. Never empty: 'none' is FALSE, a system grant TRUE.
 */
export function companyScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] } {
  if (!ALIAS.test(alias)) throw new Error(`Not a table alias: ${alias}`);
  const at = (n: number) => `$${paramOffset + n}`;
  switch (scope.kind) {
    case "student":
      return {
        sql: `${alias}.id IN (SELECT scope_s.company_id FROM students scope_s WHERE TRIM(scope_s.student_id::text) = TRIM(${at(1)}::text))`,
        values: [scope.studentId],
      };
    case "supervisor":
      return {
        sql: `${alias}.id IN (SELECT scope_p.company_id FROM supervisors scope_p WHERE TRIM(scope_p.supervisor_id::text) = TRIM(${at(1)}::text))`,
        values: [scope.supervisorId],
      };
    case "grants": {
      if (scope.system) return { sql: "TRUE", values: [] };
      // The trainee clause takes the same four values in the same order: one set serves both.
      const trainees = traineeScopeSql(scope, "scope_s", paramOffset);
      // An Instructor sees the companies where their sections' trainees are placed, not the campus's.
      if (scope.role === "instructor") {
        return {
          sql: `${alias}.id IN (SELECT scope_s.company_id FROM students scope_s WHERE scope_s.company_id IS NOT NULL AND ${trainees.sql})`,
          values: trainees.values,
        };
      }
      return {
        sql:
          `(${alias}.id IN (SELECT scope_cc.company_id FROM company_campuses scope_cc WHERE scope_cc.campus_id IN (${grantCampusesSql(at)}))` +
          ` OR ${alias}.id IN (SELECT scope_s.company_id FROM students scope_s WHERE scope_s.company_id IS NOT NULL AND ${trainees.sql}))`,
        values: trainees.values,
      };
    }
    default:
      return { sql: "FALSE", values: [] };
  }
}

/**
 * SQL: the supervisors row under `alias` is inside the scope. Values
 * numbered from paramOffset + 1. Never empty: 'none' is FALSE, a system
 * grant TRUE.
 */
export function supervisorScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] } {
  if (!ALIAS.test(alias)) throw new Error(`Not a table alias: ${alias}`);
  const at = (n: number) => `$${paramOffset + n}`;
  switch (scope.kind) {
    case "student":
      return {
        sql: `TRIM(${alias}.supervisor_id::text) IN (SELECT TRIM(scope_s.supervisor_id::text) FROM students scope_s WHERE TRIM(scope_s.student_id::text) = TRIM(${at(1)}::text))`,
        values: [scope.studentId],
      };
    case "supervisor":
      return { sql: `TRIM(${alias}.supervisor_id::text) = TRIM(${at(1)}::text)`, values: [scope.supervisorId] };
    case "grants": {
      if (scope.system) return { sql: "TRUE", values: [] };
      const companies = companyScopeSql(scope, "scope_c", paramOffset);
      const trainees = traineeScopeSql(scope, "scope_t", paramOffset);
      // An Instructor sees the supervisors of their sections' trainees only.
      if (scope.role === "instructor") {
        return {
          sql: `EXISTS (SELECT 1 FROM students scope_t WHERE TRIM(scope_t.supervisor_id::text) = TRIM(${alias}.supervisor_id::text) AND ${trainees.sql})`,
          values: trainees.values,
        };
      }
      return {
        sql:
          `(${alias}.company_id IN (SELECT scope_c.id FROM companies scope_c WHERE ${companies.sql})` +
          ` OR (${alias}.company_id IS NULL AND ${DEFAULT_CAMPUS_SQL} IN (${grantCampusesSql(at)}))` +
          ` OR EXISTS (SELECT 1 FROM students scope_t WHERE TRIM(scope_t.supervisor_id::text) = TRIM(${alias}.supervisor_id::text) AND ${trainees.sql}))`,
        values: companies.values,
      };
    }
    default:
      return { sql: "FALSE", values: [] };
  }
}

/** True when the company exists and is inside the scope (one lookup: missing and outside alike). */
export async function companyInScope(pool: Db, scope: Scope, companyId: string): Promise<boolean> {
  const inScope = companyScopeSql(scope, "c", 1);
  const found = await pool.query(`SELECT 1 FROM companies c WHERE c.id::text = $1 AND ${inScope.sql}`, [companyId, ...inScope.values]);
  return found.rows.length > 0;
}

/** True when the supervisor exists and is inside the scope (one lookup: missing and outside alike). */
export async function supervisorInScope(pool: Db, scope: Scope, supervisorId: string): Promise<boolean> {
  const inScope = supervisorScopeSql(scope, "sup", 1);
  const found = await pool.query(
    `SELECT 1 FROM supervisors sup WHERE TRIM(sup.supervisor_id::text) = TRIM($1) AND ${inScope.sql}`,
    [supervisorId, ...inScope.values]
  );
  return found.rows.length > 0;
}

/** True when the student exists and is inside the scope: one scoped lookup, so missing and outside are the same answer. */
export async function traineeInScope(pool: Db, scope: Scope, studentId: string): Promise<boolean> {
  const inScope = traineeScopeSql(scope, "s", 1);
  const found = await pool.query(
    `SELECT 1 FROM students s WHERE TRIM(s.student_id::text) = TRIM($1) AND ${inScope.sql}`,
    [studentId, ...inScope.values]
  );
  return found.rows.length > 0;
}

/**
 * True when the block (a section) exists and its program is inside the
 * scope: a system grant, the block's campus, college or program, or the
 * block itself. Only staff grants reach blocks; every other scope is false.
 */
export async function blockInScope(pool: Db, scope: Scope, blockId: number): Promise<boolean> {
  if (scope.kind !== "grants") return false;
  const found = await pool.query(
    `SELECT 1 FROM blocks b JOIN programs p ON p.id = b.program_id
     WHERE b.id = $1
       AND ($2::boolean OR p.campus_id = ANY($3::int[]) OR p.college_id = ANY($4::int[])
            OR p.id = ANY($5::int[]) OR b.id = ANY($6::int[]))`,
    [blockId, scope.system, scope.campuses, scope.colleges, scope.programs, scope.sections]
  );
  return found.rows.length > 0;
}

/**
 * SQL: the blocks row under `alias` is inside the scope (as blockInScope).
 * Values numbered from paramOffset + 1, the trainee clause's four in the
 * same order. Only staff grants reach blocks: any other scope is FALSE.
 */
export function blockScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] } {
  if (!ALIAS.test(alias)) throw new Error(`Not a table alias: ${alias}`);
  if (scope.kind !== "grants") return { sql: "FALSE", values: [] };
  if (scope.system) return { sql: "TRUE", values: [] };
  const at = (n: number) => `$${paramOffset + n}`;
  return {
    sql:
      `${alias}.id IN (SELECT scope_b.id FROM blocks scope_b JOIN programs scope_bp ON scope_bp.id = scope_b.program_id` +
      ` WHERE scope_bp.campus_id = ANY(${at(1)}::int[]) OR scope_bp.college_id = ANY(${at(2)}::int[])` +
      ` OR scope_bp.id = ANY(${at(3)}::int[]) OR scope_b.id = ANY(${at(4)}::int[]))`,
    values: [scope.campuses, scope.colleges, scope.programs, scope.sections],
  };
}

/**
 * True when the program exists and is inside the scope: a system grant, its
 * campus, college or itself, or a granted section of it. Only staff grants
 * reach programs; every other scope is false.
 */
export async function programInScope(pool: Db, scope: Scope, programId: number): Promise<boolean> {
  if (scope.kind !== "grants") return false;
  const found = await pool.query(
    `SELECT 1 FROM programs p
     WHERE p.id = $1
       AND ($2::boolean OR p.campus_id = ANY($3::int[]) OR p.college_id = ANY($4::int[]) OR p.id = ANY($5::int[])
            OR p.id IN (SELECT b.program_id FROM blocks b WHERE b.id = ANY($6::int[])))`,
    [programId, scope.system, scope.campuses, scope.colleges, scope.programs, scope.sections]
  );
  return found.rows.length > 0;
}

/**
 * True when a trainee placed here (campus, program, block) would be inside
 * the scope: the reach of traineeScopeSql, for a row not yet written. Create
 * and edit check it before writing, so a coordinator never writes a trainee
 * outside their grant (Plan B final review I4).
 */
export async function placementInScope(
  pool: Db,
  scope: Scope,
  place: { campusId: number | null | undefined; programId: number | null; blockId: number | null }
): Promise<boolean> {
  if (seesEveryone(scope)) return true;
  if (scope.kind !== "grants") return false;
  const found = await pool.query(
    `SELECT 1 WHERE $1::int = ANY($4::int[])
        OR $2::int IN (SELECT id FROM programs WHERE college_id = ANY($5::int[]) OR id = ANY($6::int[]))
        OR $3::int = ANY($7::int[])`,
    [place.campusId ?? null, place.programId, place.blockId, scope.campuses, scope.colleges, scope.programs, scope.sections]
  );
  return found.rows.length > 0;
}

/** Throws 404, as for a student who does not exist, unless the student is inside the scope. */
export async function assertTraineeInScope(pool: Db, scope: Scope, studentId: string): Promise<void> {
  if (!(await traineeInScope(pool, scope, studentId))) throw new NotFound("Student not found.");
}

/**
 * For a query that has only a student id column: " AND <column> is inside
 * the current scope", its values numbered after the query's own. Empty for
 * a system grant (every trainee); never empty otherwise.
 */
export function scopeCondition(studentIdColumn: string, paramsSoFar: number): { sql: string; values: unknown[] } {
  const scope = currentScope();
  if (seesEveryone(scope)) return { sql: "", values: [] };
  if (!/^[a-z_]+(\.[a-z_]+)?$/.test(studentIdColumn)) throw new Error(`Not a column name: ${studentIdColumn}`);
  const inScope = traineeScopeSql(scope, "in_scope", paramsSoFar);
  return {
    sql: ` AND TRIM(${studentIdColumn}::text) IN (SELECT TRIM(in_scope.student_id::text) FROM students in_scope WHERE ${inScope.sql})`,
    values: inScope.values,
  };
}

/**
 * SQL: the complaints row under `alias` (a concern) is inside the scope: it
 * is about a trainee inside it (its filer, or the intern a supervisor's
 * concern names), or it names no trainee and was filed by a supervisor
 * inside it (supervisorScopeSql: their company is on a campus the grant
 * reaches, or they supervise a trainee inside it). Before the final review
 * (I1) a concern naming no trainee reached a system grant only. Values
 * numbered from paramOffset + 1: the trainee clause's, which the supervisor
 * clause shares. A system grant: TRUE; 'none': FALSE.
 */
export function concernScopeSql(scope: Scope, alias: string, paramOffset: number): { sql: string; values: unknown[] } {
  if (!ALIAS.test(alias)) throw new Error(`Not a table alias: ${alias}`);
  if (seesEveryone(scope)) return { sql: "TRUE", values: [] };
  if (scope.kind === "none") return { sql: "FALSE", values: [] };
  const trainees = traineeScopeSql(scope, "concern_s", paramOffset);
  const supervisors = supervisorScopeSql(scope, "concern_sup", paramOffset);
  if (JSON.stringify(trainees.values) !== JSON.stringify(supervisors.values)) throw new Error("The trainee and supervisor clauses must share their values.");
  const about = `COALESCE(${alias}.student_id, ${alias}.reported_student_id)`;
  return {
    sql:
      `(EXISTS (SELECT 1 FROM students concern_s WHERE TRIM(concern_s.student_id::text) = TRIM(${about}::text) AND ${trainees.sql})` +
      ` OR (${about} IS NULL AND EXISTS (SELECT 1 FROM supervisors concern_sup` +
      ` WHERE TRIM(concern_sup.supervisor_id::text) = TRIM(${alias}.filed_by_supervisor_id::text) AND ${supervisors.sql})))`,
    values: trainees.values,
  };
}

/** For a query over complaints under `alias`: " AND <the concern is inside the current scope>", values after the query's own. Empty for a system grant. */
export function concernScopeCondition(alias: string, paramsSoFar: number): { sql: string; values: unknown[] } {
  const scope = currentScope();
  if (seesEveryone(scope)) return { sql: "", values: [] };
  const inScope = concernScopeSql(scope, alias, paramsSoFar);
  return { sql: ` AND ${inScope.sql}`, values: inScope.values };
}

/*
| Shared, programme-wide records: the one FM-13 evaluation form, and a
| requirement asked of every program. They are changed by staff whose scope
| covers every campus (a system grant). While no active account holds a
| system grant (no active Director, no system-scope coordinator), the
| coordinators keep the office's powers, as requireOffice in server.ts lets
| them (Plan B final review I2): an office coordinator counts as covering
| every campus for these records only. Once a system-scope account is
| active, the grant is what counts.
*/

/** True when an active account holds a live system grant as coordinator or Director, or an active Director exists. */
export async function systemScopeAccountActive(pool: Db): Promise<boolean> {
  const found = await pool.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM directors WHERE is_active = TRUE)
        OR EXISTS (SELECT 1 FROM role_grants g JOIN coordinators c ON c.coordinator_id = g.account_id AND c.is_active = TRUE
                   WHERE g.account_kind = 'faculty' AND g.role = 'coordinator' AND g.scope_kind = 'system' AND g.revoked_at IS NULL)`
  );
  return found.rows.length > 0;
}

/**
 * The scope to judge the shared records by: the scope itself, or, for a
 * coordinator (a live coordinator grant) while no system-scope account is
 * active, the same grants covering every campus. Never wider for anyone else.
 */
export async function sharedRecordsScope(pool: Db, scope: Scope): Promise<Scope> {
  if (scope.kind !== "grants" || scope.system || scope.role !== "coordinator") return scope;
  return (await systemScopeAccountActive(pool)) ? scope : { ...scope, system: true };
}

/*
| Records named by their id, and whose (which student's) they are. Only
| records about one student are here; programme-wide records (terms,
| holidays, requirements, colleges, announcements) have no student.
|
| `notFound` is what the route answers for a record that does not exist; a
| record of a student outside the scope gets the same 404 and words, so the
| two cannot be told apart.
*/

/**
 * A concern's student: its filer, or the intern a supervisor's concern is
 * about (reported_student_id). Naming none, the supervisor who filed it is
 * who it is about (concernScopeSql; final review I1).
 */
const CONCERN_STUDENT =
  "SELECT COALESCE(student_id, reported_student_id) AS student_id, filed_by_supervisor_id AS supervisor_id FROM complaints WHERE id::text = $1";
/** A site visit or planned check-in's student, when it is about one (Phase 2.3). */
const VISIT_STUDENT = "SELECT student_id, company_id FROM site_visits WHERE id::text = $1";
const ATTENDANCE_STUDENT = "SELECT student_id FROM attendance WHERE id::text = $1";
const ATTACHMENT_STUDENT = "SELECT student_id FROM attachments WHERE id::text = $1";
const DOCUMENT_STUDENT = "SELECT student_id FROM documents WHERE id::text = $1";

/**
 * For staff, every record route is answered here when the record is missing
 * or its student is outside the scope, alike, before its body is read (Task 4
 * pre-review fix): a body the route would refuse tells nothing either.
 */
type ScopedRecord = { param: string; student: string; notFound: string };

const SCOPED_RECORDS: Record<string, ScopedRecord> = {
  // Plan B Task 6: an instructor's review of a weekly report.
  "/api/instructor/journals/:id/review": { param: "id", student: "SELECT student_id FROM journals WHERE id::text = $1", notFound: "Weekly report not found." },
  "/api/attendance/:id/status": { param: "id", student: ATTENDANCE_STUDENT, notFound: "Attendance record not found." },
  "/api/coordinator/attendance/:id/acknowledge": { param: "id", student: ATTENDANCE_STUDENT, notFound: "Attendance record not found." },
  "/api/absences/:id/review": { param: "id", student: "SELECT student_id FROM absences WHERE id::text = $1", notFound: "Absence not found." },
  "/api/coordinator/appeals/:id": { param: "id", student: "SELECT student_id FROM attendance_appeals WHERE id::text = $1", notFound: "Appeal not found." },
  "/api/coordinator/complaints/:id/resolve": { param: "id", student: CONCERN_STUDENT, notFound: "Concern not found." },
  "/api/complaints/:id/messages": { param: "id", student: CONCERN_STUDENT, notFound: "Concern not found." },
  "/api/evaluations/:id": { param: "id", student: "SELECT student_id FROM evaluations WHERE id::text = $1", notFound: "Evaluation not found." },
  "/api/attachments/:id/preview": { param: "id", student: ATTACHMENT_STUDENT, notFound: "Picture not found." },
  "/api/attachments/:id/file": { param: "id", student: ATTACHMENT_STUDENT, notFound: "Picture not found." },
  "/api/documents/:documentId/review": { param: "documentId", student: DOCUMENT_STUDENT, notFound: "Document not found." },
  "/api/documents/:documentId/file": { param: "documentId", student: DOCUMENT_STUDENT, notFound: "Document not found." },
  // Phase 1.4: an overtime request's signed form.
  "/api/overtime/:id/form": { param: "id", student: "SELECT student_id FROM overtime_requests WHERE id::text = $1", notFound: "Form not found." },
  // Phase 2.3: a check-in about one student (none: about the whole company).
  "/api/coordinator/monitoring-plan/:id": { param: "id", student: VISIT_STUDENT, notFound: "Check-in not found." },
  "/api/coordinator/monitoring-plan/:id/done": { param: "id", student: VISIT_STUDENT, notFound: "Check-in not found." },
  "/api/coordinator/site-visits/:id": { param: "id", student: VISIT_STUDENT, notFound: "Visit not found." },
};

/**
 * Routes that name a person by kind and id: a student by the trainee scope,
 * a supervisor by the supervisor scope (coordinators; Task 4 pre-review fix).
 * Missing and outside get the route's words, before the body is read.
 */
const PERSON_ROUTES: Record<string, { kind: string; id: string; kinds: Record<string, "student" | "supervisor">; notFound: string }> = {
  "/api/coordinator/people/:role/:id/details": {
    kind: "role",
    id: "id",
    kinds: { student: "student", supervisor: "supervisor" },
    notFound: "That account was not found.",
  },
  "/api/coordinator/:kind/:id/reset-password": {
    kind: "kind",
    id: "id",
    kinds: { students: "student", supervisors: "supervisor" },
    notFound: "Account not found.",
  },
};

/**
 * Routes that answer a missing student with something other than 404 (here
 * 200 and student: null) and do the scoped lookup themselves, answering an
 * out-of-scope student exactly as a missing one. The check before the
 * handler skips them, or its 404 would tell the two apart.
 */
const ROUTES_SCOPED_IN_HANDLER = new Set(["/api/coordinator/students/:studentId/performance"]);

/*
| Routes about one company or one supervisor (Plan B Task 4). For staff, the
| check before the handler answers a company or supervisor that is missing or
| outside the scope with the route's own 404, before anything else is read,
| so no answer (not even a refusal of the request's body) tells them apart.
| A record that belongs to a company (a screening) is checked by its company;
| a company request, by the student who suggested it (one a coordinator
| recorded is anyone's, as the list shows it).
|
| Not here: POST /api/coordinator/supervisors/:supervisorId/reassign, which
| moves only the interns inside the scope and answers 404 itself when there
| are none (routes/extensions.ts).
*/
const COMPANY_NOT_FOUND = "Company not found.";
const COMPANY_ROUTES: Record<string, string> = {
  "/api/coordinator/company-records/:id": "id",
  "/api/coordinator/company-records/:id/status": "id",
  "/api/coordinator/company-records/:id/page": "id",
  "/api/coordinator/company-records/:id/hte-status": "id",
  "/api/coordinator/company-records/:id/screenings": "id",
  "/api/coordinator/company-records/:id/moa": "id",
  "/api/coordinator/company-records/:id/moa-notarized": "id",
  "/api/coordinator/company-records/:id/moa/history": "id",
  "/api/coordinator/company-records/:id/moa/history/:versionId": "id",
  "/api/coordinator/company-records/:id/programs": "id",
  "/api/coordinator/company-records/:id/geofence": "id",
};
const COMPANY_RECORDS: Record<string, { param: string; company: string; notFound: string }> = {
  "/api/coordinator/company-screenings/:screeningId": {
    param: "screeningId",
    company: "SELECT company_id FROM company_screenings WHERE id::text = $1",
    notFound: "Screening not found.",
  },
};
const COMPANY_REQUEST_ROUTES = new Set(["/api/coordinator/company-requests/:id/decision"]);
/** Routes about one block (section): its program must be inside the grant (Task 4 fix round 1). */
const BLOCK_ROUTES = new Set([
  "/api/coordinator/blocks/:id",
  "/api/coordinator/blocks/:id/schedule",
  "/api/coordinator/blocks/:id/schedule/preview",
]);
const SUPERVISOR_ROUTES = new Set([
  "/api/coordinator/supervisors/:supervisorId",
  "/api/coordinator/supervisors/:supervisorId/status",
  "/api/coordinator/supervisors/:supervisorId/verification",
  "/api/coordinator/supervisors/:supervisorId/page",
  "/api/coordinator/supervisors/:supervisorId/remind",
]);

type RouteRequest = { route?: unknown; params: object };

const routePath = (req: RouteRequest): string => {
  const route = req.route as { path?: unknown } | undefined;
  return typeof route?.path === "string" ? route.path : "";
};

/**
 * Who a request is about, when the route names one student or supervisor:
 * by :studentId, by a person route, or by a record in SCOPED_RECORDS.
 * Undefined when the route is not about one person. `missing`: the record
 * named does not exist; `id` null: it exists but is about no student (a
 * check-in about a whole company). `notFound`: the route's words.
 */
type About = { kind: "student" | "supervisor"; id: string | null; missing: boolean; notFound: string; companyId?: number | null };

async function personOf(pool: Db, req: RouteRequest): Promise<About | undefined> {
  const params = req.params as Record<string, string | undefined>;
  const path = routePath(req);
  if (ROUTES_SCOPED_IN_HANDLER.has(path)) return undefined;
  if (params.studentId) return { kind: "student", id: params.studentId, missing: false, notFound: "Student not found." };
  const person = PERSON_ROUTES[path];
  if (person) {
    const kind = person.kinds[params[person.kind] ?? ""];
    return kind ? { kind, id: params[person.id] ?? "", missing: false, notFound: person.notFound } : undefined;
  }
  const record = SCOPED_RECORDS[path];
  if (!record) return undefined;
  const found = await pool.query<{ student_id: string | null; company_id?: number | null; supervisor_id?: string | null }>(record.student, [params[record.param] ?? ""]);
  const row = found.rows[0];
  // A concern about no trainee is its filing supervisor's (CONCERN_STUDENT).
  if (row && row.student_id === null && row.supervisor_id) {
    return { kind: "supervisor", id: row.supervisor_id, missing: false, notFound: record.notFound };
  }
  return {
    kind: "student",
    id: found.rows[0]?.student_id ?? null,
    missing: found.rows.length === 0,
    notFound: record.notFound,
    companyId: found.rows[0]?.company_id ?? null,
  };
}

/**
 * For a staff request: the words of the 404 to answer when it names a
 * student, company or supervisor it may not see, or a record that does not
 * exist, or null to go on to the handler. Missing and outside get the same
 * words (the route's own for a missing one), before the handler reads the
 * request's body, so no answer tells them apart. A system grant sees
 * everything; the handler answers what is missing.
 *
 * Companies and supervisors are checked for coordinators. The Director's
 * routes about a company (its status, its screenings: requireOffice,
 * requireStaff) are the office's decisions over every agency, as the
 * Director's agency list (routes/director.ts) is.
 */
export async function outsideScopeAnswer(
  pool: Db,
  scope: Scope,
  req: RouteRequest,
  role: "coordinator" | "director" = "coordinator"
): Promise<string | null> {
  if (seesEveryone(scope)) return null;
  const params = req.params as Record<string, string | undefined>;
  const path = routePath(req);
  if (role !== "coordinator") return personAnswer(pool, scope, req, role);
  const companyParam = COMPANY_ROUTES[path];
  if (companyParam) return (await companyInScope(pool, scope, params[companyParam] ?? "")) ? null : COMPANY_NOT_FOUND;
  const companyRecord = COMPANY_RECORDS[path];
  if (companyRecord) {
    const found = await pool.query<{ company_id: number | null }>(companyRecord.company, [params[companyRecord.param] ?? ""]);
    const company = found.rows[0]?.company_id;
    if (company === undefined || company === null) return companyRecord.notFound;
    return (await companyInScope(pool, scope, String(company))) ? null : companyRecord.notFound;
  }
  if (COMPANY_REQUEST_ROUTES.has(path)) {
    const found = await pool.query<{ requested_by_role: string; requested_by_id: string }>(
      `SELECT requested_by_role, requested_by_id FROM company_requests WHERE id::text = $1`,
      [params.id ?? ""]
    );
    const request = found.rows[0];
    if (!request) return "Request not found.";
    if (request.requested_by_role !== "student") return null;
    return (await traineeInScope(pool, scope, request.requested_by_id)) ? null : "Request not found.";
  }
  if (SUPERVISOR_ROUTES.has(path)) {
    return (await supervisorInScope(pool, scope, params.supervisorId ?? "")) ? null : "Supervisor not found.";
  }
  if (BLOCK_ROUTES.has(path)) {
    // Missing and outside alike, before the body is read (one lookup).
    const id = params.id ?? "";
    return /^[0-9]{1,9}$/.test(id) && (await blockInScope(pool, scope, Number(id))) ? null : "Block not found.";
  }
  return personAnswer(pool, scope, req, role);
}

/** outsideScopeAnswer for a route about one student or supervisor: the route's words for a missing one, or null. */
async function personAnswer(pool: Db, scope: Scope, req: RouteRequest, role: "coordinator" | "director"): Promise<string | null> {
  const about = await personOf(pool, req);
  if (!about) return null;
  if (about.missing) return about.notFound;
  if (about.id === null) {
    // A record about no student: a site visit or check-in about a whole
    // company is the company's (Task 4 fix round 1), for coordinators.
    if (about.companyId === null || about.companyId === undefined || role !== "coordinator") return null;
    return (await companyInScope(pool, scope, String(about.companyId))) ? null : about.notFound;
  }
  if (about.kind === "supervisor") {
    if (role !== "coordinator") return null; // the Director's: see outsideScopeAnswer
    return (await supervisorInScope(pool, scope, about.id)) ? null : about.notFound;
  }
  return (await traineeInScope(pool, scope, about.id)) ? null : about.notFound;
}

/** True when a staff request names a student, company or supervisor it may not see (outsideScopeAnswer). */
export async function outsideScope(pool: Db, scope: Scope, req: RouteRequest): Promise<boolean> {
  return (await outsideScopeAnswer(pool, scope, req)) !== null;
}
