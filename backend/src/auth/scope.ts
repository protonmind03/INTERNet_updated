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
 * (api.test.cjs checks the parsing alone): the request's scope; outside a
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

/*
| Records named by their id, and whose (which student's) they are. Only
| records about one student are here; programme-wide records (terms,
| holidays, requirements, colleges, announcements) have no student.
*/

/** A concern's student: its filer, or the intern a supervisor's concern is about (reported_student_id). */
const CONCERN_STUDENT = "SELECT COALESCE(student_id, reported_student_id) AS student_id FROM complaints WHERE id::text = $1";
/** A site visit or planned check-in's student, when it is about one (Phase 2.3). */
const VISIT_STUDENT = "SELECT student_id FROM site_visits WHERE id::text = $1";

const SCOPED_RECORDS: Record<string, { param: string; student: string }> = {
  "/api/attendance/:id/status": { param: "id", student: "SELECT student_id FROM attendance WHERE id::text = $1" },
  "/api/coordinator/attendance/:id/acknowledge": { param: "id", student: "SELECT student_id FROM attendance WHERE id::text = $1" },
  "/api/absences/:id/review": { param: "id", student: "SELECT student_id FROM absences WHERE id::text = $1" },
  "/api/coordinator/appeals/:id": { param: "id", student: "SELECT student_id FROM attendance_appeals WHERE id::text = $1" },
  "/api/coordinator/complaints/:id/resolve": { param: "id", student: CONCERN_STUDENT },
  "/api/complaints/:id/messages": { param: "id", student: CONCERN_STUDENT },
  "/api/evaluations/:id": { param: "id", student: "SELECT student_id FROM evaluations WHERE id::text = $1" },
  "/api/attachments/:id/preview": { param: "id", student: "SELECT student_id FROM attachments WHERE id::text = $1" },
  "/api/attachments/:id/file": { param: "id", student: "SELECT student_id FROM attachments WHERE id::text = $1" },
  "/api/documents/:documentId/review": { param: "documentId", student: "SELECT student_id FROM documents WHERE id::text = $1" },
  "/api/documents/:documentId/file": { param: "documentId", student: "SELECT student_id FROM documents WHERE id::text = $1" },
  // Phase 1.4: an overtime request's signed form.
  "/api/overtime/:id/form": { param: "id", student: "SELECT student_id FROM overtime_requests WHERE id::text = $1" },
  // Phase 2.3: a check-in about one student (none: about the whole company).
  "/api/coordinator/monitoring-plan/:id": { param: "id", student: VISIT_STUDENT },
  "/api/coordinator/monitoring-plan/:id/done": { param: "id", student: VISIT_STUDENT },
  "/api/coordinator/site-visits/:id": { param: "id", student: VISIT_STUDENT },
};

/** Routes that name a person by kind and id: only a student is scoped. */
const PERSON_ROUTES: Record<string, { kind: string; id: string; student: string }> = {
  "/api/coordinator/people/:role/:id/details": { kind: "role", id: "id", student: "student" },
  "/api/coordinator/:kind/:id/reset-password": { kind: "kind", id: "id", student: "students" },
};

/**
 * Routes that answer a missing student with something other than 404 (here
 * 200 and student: null) and do the scoped lookup themselves, answering an
 * out-of-scope student exactly as a missing one. The check before the
 * handler skips them, or its 404 would tell the two apart.
 */
const ROUTES_SCOPED_IN_HANDLER = new Set(["/api/coordinator/students/:studentId/performance"]);

type RouteRequest = { route?: unknown; params: object };

/**
 * The student a request is about, when the route names one: by :studentId,
 * by a person route naming a student, or by a record in SCOPED_RECORDS.
 * Undefined when the route is not about one student; null when the record
 * does not exist (the route answers its own 404).
 */
async function studentOf(pool: Db, req: RouteRequest): Promise<string | null | undefined> {
  const params = req.params as Record<string, string | undefined>;
  const route = req.route as { path?: unknown } | undefined;
  const path = typeof route?.path === "string" ? route.path : "";
  if (ROUTES_SCOPED_IN_HANDLER.has(path)) return undefined;
  if (params.studentId) return params.studentId;
  const person = PERSON_ROUTES[path];
  if (person) return params[person.kind] === person.student ? params[person.id] ?? null : undefined;
  const record = SCOPED_RECORDS[path];
  if (!record) return undefined;
  const id = params[record.param];
  if (!id) return null;
  const found = await pool.query<{ student_id: string | null }>(record.student, [id]);
  return found.rows[0]?.student_id ?? null;
}

/**
 * True when a staff request names a student it may not see: one outside the
 * scope or one who does not exist, alike (one scoped lookup), so the 404 it
 * leads to says nothing about who is there. A system grant sees everyone.
 */
export async function outsideScope(pool: Db, scope: Scope, req: RouteRequest): Promise<boolean> {
  if (seesEveryone(scope)) return false;
  const student = await studentOf(pool, req);
  if (!student) return false;
  return !(await traineeInScope(pool, scope, student));
}
