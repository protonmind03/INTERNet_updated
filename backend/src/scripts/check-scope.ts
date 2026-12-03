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
//           supervisorScopeSql( blockScopeSql( scopeCondition( or one of the
//           studentScope filters (filterConditions( filterOfStudent(
//           bindFilters( readStudentFilters( scopeForFilters( currentScope(),
//         - or the route has a "// scope: <reason>" comment (on the three
//           lines above the registration, or inside the handler),
//         - or the route path has :studentId, or appears in auth/scope.ts
//           (the SCOPED_RECORDS / COMPANY_RECORDS / BLOCK_ROUTES /
//           PERSON_ROUTES middleware maps check it before the handler runs),
//         - or the handler compares to the signed-in id (sameId( or
//           auth.id / auth?.id): an own-record check done inline,
//         - or the route is in the allowlist.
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
  /\b(?:traineeScopeSql|assertTraineeInScope|companyScopeSql|supervisorScopeSql|blockScopeSql|scopeCondition|filterConditions|filterOfStudent|bindFilters|readStudentFilters|scopeForFilters|currentScope)\(/;
const OWN_RECORD = /\bsameId\(|\bauth\??\.id\b/;
const SCOPE_COMMENT = /\/\/\s*scope:\s*\S/;

export type Route = { method: string; path: string; where: string; handler: string; before: string };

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

export function unscoped(route: Route, covered: Set<string>): boolean {
  if (!readsGuarded.test(route.handler)) return false;
  if (HELPERS.test(route.handler)) return false;
  if (SCOPE_COMMENT.test(route.before) || SCOPE_COMMENT.test(route.handler)) return false;
  if (route.path.includes(":studentId") || covered.has(route.path)) return false;
  if (OWN_RECORD.test(route.handler)) return false;
  return true;
}

export function check(directory: string, allowlist: Record<string, string>, covered: Set<string>, permissions: boolean) {
  const files = filesUnder(directory).filter((file) => !file.includes(`${path.sep}scripts${path.sep}`));
  const routes = routesIn(files, backendRoot);
  const problems: string[] = [];
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (key in allowlist) continue;
    if (permissions && !(key in ROUTE_PERMISSIONS)) {
      problems.push(`${key}  (${route.where})  is in neither ROUTE_PERMISSIONS nor scope-allowlist.json`);
    }
    if (unscoped(route, covered)) {
      problems.push(`${key}  (${route.where})  reads trainee records with no scope helper, "// scope: <reason>" comment or allowlist entry`);
    }
  }
  return { routes, problems };
}

function main() {
  const argument = process.argv[2];
  const fixture = argument !== undefined;
  const directory = fixture ? path.resolve(argument) : path.join(backendRoot, "src");
  const allowlist: Record<string, string> = fixture
    ? {}
    : JSON.parse(fs.readFileSync(path.join(backendRoot, "scope-allowlist.json"), "utf8"));
  const { routes, problems } = check(directory, allowlist, middlewarePaths(), !fixture);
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
  console.log(`All ${routes.length} routes are in the permission map and scoped (${Object.keys(allowlist).length} allowlisted).`);
}

if (require.main === module) main();
