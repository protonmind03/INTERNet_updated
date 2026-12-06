const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const backend = path.resolve(__dirname, "..");
const fixtures = path.join(__dirname, "fixtures");
const fx = (name) => path.join(fixtures, name);

function run(...args) {
  return spawnSync(process.execPath, [require.resolve("tsx/cli"), "src/scripts/check-scope.ts", ...args], {
    cwd: backend,
    encoding: "utf8",
  });
}
const fails = (result, pattern) => {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
};
const passes = (result) => assert.equal(result.status, 0, result.stdout + result.stderr);

test("check-scope flags an unscoped student query", () => {
  const result = run(fx("scope-lint"));
  fails(result, /GET \/api\/fixture\/unscoped/);
});

test("check-scope passes a scoped query and one with a scope comment", () => {
  const result = run(fx("scope-lint"));
  fails(result, /1 scope problem\(s\) in 3 routes/);
  assert.doesNotMatch(result.stderr, /fixture\/scoped|fixture\/commented/);
});

test("check-scope passes on the real tree", () => {
  passes(run());
});

test("a clean fixture passes with an empty allowlist", () => {
  passes(run(fx("scope-lint-clean")));
});

test("an allowlisted unscoped route passes rule (b) when it is mapped", () => {
  passes(run(fx("scope-lint"), "--allowlist", fx("scope-lint-allow-ok.json"), "--permissions", fx("scope-lint-permissions.json")));
});

test("the unscoped section never skips rule (a): a route missing from ROUTE_PERMISSIONS is still flagged", () => {
  const result = run(fx("scope-lint"), "--allowlist", fx("scope-lint-allow-ok.json"), "--permissions", fx("scope-lint-permissions-partial.json"));
  fails(result, /GET \/api\/fixture\/unscoped.*neither ROUTE_PERMISSIONS/);
  assert.doesNotMatch(result.stderr, /reads trainee records/);
});

test("a stale allowlist entry fails (route fine, or route gone)", () => {
  const result = run(fx("scope-lint-clean"), "--allowlist", fx("scope-lint-allow-stale.json"));
  fails(result, /stale allowlist entry: unscoped GET \/api\/clean\/scoped no longer needs it, remove it/);
  assert.match(result.stderr, /stale allowlist entry: unscoped GET \/api\/gone/);
});

test("an allowlist entry with an empty reason fails", () => {
  fails(run(fx("scope-lint"), "--allowlist", fx("scope-lint-allow-empty-reason.json")), /has no reason/);
});

test("own-record rule: a student-only route comparing auth.id to a student id passes", () => {
  passes(run(fx("scope-lint-own")));
});

test("own-record rule: a coordinator route, or a route that only logs auth.id, is flagged", () => {
  const result = run(fx("scope-lint-coordinator"));
  fails(result, /3 scope problem\(s\) in 3 routes/);
  for (const route of ["list", "student-log", "compare"]) assert.match(result.stderr, new RegExp(`GET /api/coord/${route}`));
});

test("a registration the lint cannot parse fails", () => {
  const result = run(fx("scope-lint-unparsed"));
  fails(result, /cannot read/);
  assert.match(result.stderr, /router\.get/);
  assert.match(result.stderr, /routes\.ts:5 {2}app\.post\(/);
  assert.match(result.stderr, /app\.use\("\/api\/sub {2}is a route/);
});

test("a parenthesised or unmounted sub-router fails, real middleware does not", () => {
  const result = run(fx("scope-lint-subrouters"));
  fails(result, /2 scope problem\(s\)/);
  assert.match(result.stderr, /routes\.ts:8 {2}app\.use\("\/api/);
  assert.match(result.stderr, /routes\.ts:9 {2}app\.use\(/);
  assert.doesNotMatch(result.stderr, /routes\.ts:[3-7] /);
});

test("a write of students.company, company_id or supervisor_id outside placementService fails", () => {
  const result = run(fx("scope-lint-placement"));
  fails(result, /5 scope problem\(s\)/);
  assert.match(result.stderr, /routes\.ts:8 .*writes students\.company_id/);
  assert.match(result.stderr, /routes\.ts:12 .*writes students\.supervisor_id/);
  assert.match(result.stderr, /routes\.ts:16 .*writes students\.company/);
  assert.match(result.stderr, /routes\.ts:19 .*table name the lint cannot read/);
  assert.match(result.stderr, /scripts\/seed\.ts:3 .*writes students\.company/);
  // Reads, WHERE clauses and the service itself are fine.
  assert.doesNotMatch(result.stderr, /routes\.ts:17 |placementService\.ts:\d/);
});
