const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const backend = path.resolve(__dirname, "..");
const fixture = path.join(__dirname, "fixtures", "scope-lint");

function run(...args) {
  return spawnSync(process.execPath, [require.resolve("tsx/cli"), "src/scripts/check-scope.ts", ...args], { cwd: backend, encoding: "utf8" });
}

test("check-scope flags an unscoped student query", () => {
  const result = run(fixture);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /GET \/api\/fixture\/unscoped/);
});

test("check-scope passes a scoped query and one with a scope comment", () => {
  const result = run(fixture);
  assert.doesNotMatch(result.stderr, /fixture\/scoped/);
  assert.doesNotMatch(result.stderr, /fixture\/commented/);
});

test("check-scope passes on the real tree", () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
