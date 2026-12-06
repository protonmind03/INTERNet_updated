import fs from "node:fs";
import path from "node:path";
import { ROUTE_PERMISSIONS } from "../auth/permissions";

// Fails when a route reads trainee records without a scope, or is not in the
// permission map.
//
//   npm run check:scope [directory]
//
// What it checks, per route registered as app.get/post/put/patch/delete("/api...")
// in server.ts and routes/*.ts (or in the directory given, for the test):
//
//   (a) The route is a key ("METHOD /path") of ROUTE_PERMISSIONS, or of
//       backend/scope-allowlist.json.
//   (b) If the handler text (from its registration to the next one in the
//       same file) reads one of the guarded tables (students, deployments,
//       attendance, journals, daily_reports, documents, evaluations,
//       final_evaluations, appeals, complaints, site_visits,
//       overtime_requests; matched after FROM/JOIN/UPDATE/INTO, with the
//       attendance_* / *_appeals style tables included), it must be scoped:
//         - it calls traineeScopeSql( assertTraineeInScope( companyScopeSql(
//           supervisorScopeSql( blockScopeSql( scopeCondition( concernScopeSql(
//           concernScopeCondition( or one of the
//           studentScope filters (filterConditions( filterOfStudent(
//           bindFilters( readStudentFilters( scopeForFilters( currentScope(),
//         - or the route has a "// scope: <reason>" comment (on the three
//           lines above the registration, or inside the handler),
//         - or the route path has :studentId, or appears in auth/scope.ts
//           (the SCOPED_RECORDS / COMPANY_RECORDS / BLOCK_ROUTES /
//           PERSON_ROUTES middleware maps check it before the handler runs),
//         - or it is an own-record route: its middleware is requireRole with
//           only student and/or supervisor, AND the handler compares the
//           signed-in id to a student/supervisor id (sameId(auth.id, ...
//           studentId ...), or "student_id = $n" / "supervisor_id = $n" with
//           auth.id bound in the same query). Merely reading auth.id (to log
//           it, say) does not count, and nor does any coordinator route,
//         - or the route is in the allowlist's "unscoped" section.
//   (a) can be skipped only by the "unmapped" section; (b) only by "unscoped".
//   Both sections need a non-empty reason, and an entry whose route is gone,
//   or no longer needs it, fails as stale.
//
// Fail closed: a second pass finds every X.get/post/put/patch/delete/all/
// route/use( call that looks like a route (a "/api" path, or a router-like
// receiver with a path that is not a plain string) and fails if the main
// pass did not register it, so a new registration style cannot hide.
//
// (c) Placement (Plan B Task 8): in every .ts file under the directory,
//     scripts included, a write of students.company, company_id or
//     supervisor_id fails unless the file is services/placementService.ts,
//     which writes the deployment those columns are copied from:
//       - UPDATE students [alias] SET ... with one of them in the SET list,
//       - INSERT INTO students (...) naming one of them,
//       - an UPDATE of a table named by a template expression that sets one
//         of the three (the table the lint cannot read might be students).
//     (company is included: a write of the name sets company_id, migration 020.)
//
// The heuristic is textual and imperfect. A helper that holds the SQL outside
// the handler is not seen (a false negative); a scoped read in a handler that
// also touches a guarded table for another reason is flagged (a false
// positive). When unsure it errs toward flagging: allowlist the route with a
// reason. The allowlist must be empty before the Lingayen beta
// (docs/launch/GO-NO-GO.md).

const backendRoot = path.resolve(__dirname, "..", "..");

const GUARDED = [
  "students",
  "deployments",
  "attendance",
  "journals",
  "daily_reports",
  "documents",
  "evaluations",
  "final_evaluations",
  "appeals",
  "complaints",
  "site_visits",
  "overtime_requests",
];
const readsGuarded = new RegExp(String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:public\.)?(?:${GUARDED.join("|")})\b`, "i");
const HELPERS =
  /\b(?:traineeScopeSql|assertTraineeInScope|companyScopeSql|supervisorScopeSql|blockScopeSql|scopeCondition|concernScopeSql|concernScopeCondition|filterConditions|filterOfStudent|bindFilters|readStudentFilters|scopeForFilters|currentScope)\(/;
const SCOPE_COMMENT = /\/\/\s*scope:\s*\S/;

export type Route = { method: string; path: string; where: string; handler: string; before: string; head: string };

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : filesUnder(full);
    return /\.ts$/.test(entry.name) ? [full] : [];
  });
}

export function routesIn(files: string[], root: string): Route[] {
  const registration = /\bapp\.(get|post|put|patch|delete)\(\s*(["'`])(\/api[^"'`]*)\2/g;
  const routes: Route[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const found = [...text.matchAll(registration)];
    found.forEach((match, i) => {
      const start = match.index ?? 0;
      const end = i + 1 < found.length ? (found[i + 1].index ?? text.length) : text.length;
      const line = text.slice(0, start).split("\n").length;
      routes.push({
        method: match[1].toUpperCase(),
        path: match[3],
        where: `${path.relative(root, file).replace(/\\/g, "/")}:${line}`,
        handler: text.slice(start, end),
        before: text.slice(0, start).split("\n").slice(-4).join("\n"),
        head: text.slice(start, end).split(/=>|\bfunction\b/)[0],
      });
    });
  }
  return routes;
}

/** Every "/api/..." address named in auth/scope.ts: the routes its middleware answers for. */
function middlewarePaths(): Set<string> {
  const text = fs.readFileSync(path.join(backendRoot, "src", "auth", "scope.ts"), "utf8");
  return new Set([...text.matchAll(/["'](\/api\/[^"'\s]*)["']/g)].map((m) => m[1]));
}

const AUTH_ID = String.raw`(?:req\.)?auth\??\.id`;

/** True when the middleware names only student and/or supervisor roles. */
export function ownRoleOnly(head: string): boolean {
  if (/\brequire(?!Role\b)[A-Z]\w*/.test(head)) return false;
  const calls = [...head.matchAll(/\brequireRole\(\s*(\[[^\]]*\]|["'][^"']*["'])\s*\)/g)];
  if (calls.length === 0) return false;
  const roles = calls.flatMap((call) => [...call[1].matchAll(/["']([^"']*)["']/g)].map((m) => m[1]));
  return roles.length > 0 && roles.every((role) => role === "student" || role === "supervisor");
}

/** True when the handler compares the signed-in id to a student or supervisor id. */
export function comparesAuthId(handler: string): boolean {
  const same = new RegExp(String.raw`\bsameId\([^)]*\b${AUTH_ID}\b[^)]*\)`, "g");
  for (const m of handler.matchAll(same)) if (/student|supervisor/i.test(m[0])) return true;
  for (const m of handler.matchAll(/\b(?:student|supervisor)_id\s*=\s*\$\d+/gi)) {
    const at = m.index ?? 0;
    if (new RegExp(AUTH_ID).test(handler.slice(Math.max(0, at - 300), at + 400))) return true;
  }
  return false;
}

export function unscoped(route: Route, covered: Set<string>): boolean {
  if (!readsGuarded.test(route.handler)) return false;
  if (HELPERS.test(route.handler)) return false;
  if (SCOPE_COMMENT.test(route.before) || SCOPE_COMMENT.test(route.handler)) return false;
  if (route.path.includes(":studentId") || covered.has(route.path)) return false;
  if (ownRoleOnly(route.head) && comparesAuthId(route.handler)) return false;
  return true;
}

/** Bare-identifier middleware (not routers) that app.use mounts. */
const PLAIN_MIDDLEWARE = new Set(["requestId"]);

/** A real inline function: `(req, res, next) =>`, `function (`, `x =>`; not `(router)`. */
export function isInlineFunction(rest: string): boolean {
  return /^(?:async\s*)?(?:function\b|\([^()]*\)\s*(?::[^=]*)?=>|\w+\s*=>)/.test(rest.trimStart());
}

const ROUTERS = new Set(["app", "router", "api", "server", "routes", "apiRouter"]);

/** Registrations the main pass did not read: fail closed on what we cannot parse. */
export function unparsedRegistrations(file: string, text: string, root: string): string[] {
  const main = new Set(
    [...text.matchAll(/\bapp\.(?:get|post|put|patch|delete)\(\s*(["'`])\/api[^"'`]*\1/g)].map((m) => m.index)
  );
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\w+)\.(get|post|put|patch|delete|all|route|use)\(\s*(["'`])?(\/[^"'`]*)?/g)) {
    const [, receiver, verb, quote, literal] = m;
    const known = ROUTERS.has(receiver);
    const apiLiteral = quote !== undefined && literal !== undefined && literal.startsWith("/api");
    let suspicious = false;
    if (verb === "use") {
      // app.use mounts middleware or a sub-router. Inline functions and
      // call expressions without a path (helmet(), express.json()) are
      // middleware; a path followed by anything but an inline function, or
      // a bare identifier (a router variable), is a sub-router.
      const after = text.slice((m.index ?? 0) + m[0].length);
      const hasPath = quote !== undefined && literal !== undefined;
      const rest = hasPath ? after.replace(/^[^"'`]*["'`]\s*,\s*/, "") : text.slice((m.index ?? 0) + m[0].length - (m[3] ?? "").length - (m[4] ?? "").length);
      const inline = isInlineFunction(rest);
      if (known || apiLiteral) {
        if (hasPath) suspicious = !inline;
        else if (!inline) {
          const bare = /^([A-Za-z_$][\w$.]*)\s*[,)]/.exec(rest);
          suspicious = bare !== null && !PLAIN_MIDDLEWARE.has(bare[1]);
        }
      }
    } else if (apiLiteral || known) suspicious = true;
    if (!suspicious || main.has(m.index)) continue;
    const line = text.slice(0, m.index).split("\n").length;
    out.push(`${path.relative(root, file).replace(/\\/g, "/")}:${line}  ${m[0].trim()}  is a route registration the lint cannot read`);
  }
  return out;
}

const PLACEMENT_SERVICE = "placementService.ts";
const PLACEMENT_COLUMN = /\b(company_id|supervisor_id|company)\s*=/i;

/** Rule (c): writes of the placement columns outside services/placementService.ts. */
export function placementWrites(file: string, text: string, root: string): string[] {
  if (path.basename(file) === PLACEMENT_SERVICE) return [];
  const out: string[] = [];
  const where = (index: number) => `${path.relative(root, file).replace(/\\/g, "/")}:${text.slice(0, index).split("\n").length}`;
  const said = (column: string) => `writes students.${column.toLowerCase()} outside services/${PLACEMENT_SERVICE} (place through placementService)`;
  // The SET list runs to WHERE, FROM, RETURNING or the end of the template.
  const setList = String.raw`\s+SET\b([\s\S]*?)(?=\bWHERE\b|\bFROM\b|\bRETURNING\b|` + "`" + String.raw`|$)`;
  const updates = new RegExp(String.raw`\bUPDATE\s+(?:ONLY\s+)?(?:public\.)?students\b(?:\s+(?:AS\s+)?(?!SET\b)\w+)?` + setList, "gi");
  for (const m of text.matchAll(updates)) {
    const start = (m.index ?? 0) + m[0].length - m[1].length;
    for (const column of m[1].matchAll(new RegExp(PLACEMENT_COLUMN.source, "gi"))) {
      out.push(`${where(start + (column.index ?? 0))}  ${said(column[1])}`);
    }
  }
  for (const m of text.matchAll(/\bINSERT\s+INTO\s+(?:public\.)?students\s*\(([^)]*)\)/gi)) {
    const named = /\b(company_id|supervisor_id|company)\b/i.exec(m[1]);
    if (named) out.push(`${where(m.index ?? 0)}  ${said(named[1])}`);
  }
  const dynamic = new RegExp(String.raw`\bUPDATE\s+\$\{[^}]*\}(?:\s+(?!SET\b)\w+)?` + setList, "gi");
  for (const m of text.matchAll(dynamic)) {
    if (PLACEMENT_COLUMN.test(m[1])) {
      out.push(`${where(m.index ?? 0)}  writes company_id, supervisor_id or company of a table name the lint cannot read (name the table; students go through placementService)`);
    }
  }
  return out;
}

export type Allowlist = { unscoped: Record<string, string>; unmapped: Record<string, string> };

export function check(
  directory: string,
  allowlist: Allowlist,
  covered: Set<string>,
  permissions: Set<string> | null
) {
  const everyFile = filesUnder(directory);
  const files = everyFile.filter((file) => !file.includes(`${path.sep}scripts${path.sep}`));
  const routes = routesIn(files, backendRoot);
  const problems: string[] = [];
  for (const file of everyFile) problems.push(...placementWrites(file, fs.readFileSync(file, "utf8"), backendRoot));
  for (const file of files) problems.push(...unparsedRegistrations(file, fs.readFileSync(file, "utf8"), backendRoot));
  const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
  for (const [section, entries] of Object.entries(allowlist)) {
    for (const [key, reason] of Object.entries(entries)) {
      if (typeof reason !== "string" || reason.trim() === "") problems.push(`allowlist ${section} entry ${key} has no reason`);
    }
  }
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    const bad = unscoped(route, covered);
    const mapped = permissions === null || permissions.has(key);
    if (!mapped && !(key in allowlist.unmapped)) {
      problems.push(`${key}  (${route.where})  is in neither ROUTE_PERMISSIONS nor the allowlist's "unmapped" section`);
    }
    if (bad && !(key in allowlist.unscoped)) {
      problems.push(`${key}  (${route.where})  reads trainee records with no scope helper, "// scope: <reason>" comment or "unscoped" allowlist entry`);
    }
    if (!bad && key in allowlist.unscoped) problems.push(`stale allowlist entry: unscoped ${key} no longer needs it, remove it`);
    if (mapped && key in allowlist.unmapped) problems.push(`stale allowlist entry: unmapped ${key} is in ROUTE_PERMISSIONS, remove it`);
  }
  for (const key of Object.keys(allowlist.unscoped)) {
    if (!keys.has(key)) problems.push(`stale allowlist entry: unscoped ${key} — the route no longer exists, remove it`);
  }
  for (const key of Object.keys(allowlist.unmapped)) {
    if (!keys.has(key)) problems.push(`stale allowlist entry: unmapped ${key} — the route no longer exists, remove it`);
  }
  return { routes, problems };
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function main() {
  const argument = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : undefined;
  const directory = argument ? path.resolve(argument) : path.join(backendRoot, "src");
  // A directory argument is the test's fixture mode: its own allowlist
  // (--allowlist) and permission keys (--permissions, a JSON array; without
  // it rule (a) is not checked).
  const allowlistFile = option("--allowlist") ?? (argument ? undefined : path.join(backendRoot, "scope-allowlist.json"));
  const allowlist: Allowlist = allowlistFile
    ? JSON.parse(fs.readFileSync(path.resolve(allowlistFile), "utf8"))
    : { unscoped: {}, unmapped: {} };
  allowlist.unscoped ??= {};
  allowlist.unmapped ??= {};
  const permissionsFile = option("--permissions");
  const permissions = argument
    ? permissionsFile
      ? new Set<string>(JSON.parse(fs.readFileSync(path.resolve(permissionsFile), "utf8")))
      : null
    : new Set(Object.keys(ROUTE_PERMISSIONS));
  const { routes, problems } = check(directory, allowlist, middlewarePaths(), permissions);
  if (routes.length === 0) {
    console.error("No routes were found; the registration pattern no longer matches.");
    process.exit(1);
  }
  if (problems.length > 0) {
    console.error(`${problems.length} scope problem(s) in ${routes.length} routes:`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error("Scope the query, add a '// scope: <reason>' comment, or (temporarily) list it in backend/scope-allowlist.json.");
    process.exit(1);
  }
  const size = Object.keys(allowlist.unscoped).length + Object.keys(allowlist.unmapped).length;
  console.log(`All ${routes.length} routes are in the permission map and scoped (${size} allowlisted).`);
}

if (require.main === module) main();
