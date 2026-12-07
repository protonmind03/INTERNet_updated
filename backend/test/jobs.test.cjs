const assert = require("node:assert/strict");
const { after, before, describe, it } = require("node:test");
const { Pool } = require("pg");
const { jsonRequest } = require("./helpers.cjs");

const enabled = process.env.ALLOW_TEST_WRITES === "true";
const JSON_HEADERS = { "Content-Type": "application/json" };
let pool;

const echo = (body) =>
  jsonRequest("/api/__test/jobs/echo", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
const jobs = async (query) => (await jsonRequest(`/api/__test/jobs?${query}`)).body.jobs;
const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
};
const probeRows = async (payload) =>
  (await pool.query("SELECT id FROM job_probe WHERE payload = $1", [payload])).rowCount;

describe("job queue", { skip: !enabled && "set ALLOW_TEST_WRITES=true" }, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
    await pool.query("CREATE TABLE IF NOT EXISTS job_probe (id serial PRIMARY KEY, payload text)");
    // /api/health answers before pg-boss has started (it starts after the server listens,
    // one worker at a time); the job list answers 500 until it has.
    const ready = await until(
      async () => (await jsonRequest("/api/__test/jobs?name=test.echo").catch(() => null))?.response.status === 200,
      30000
    );
    assert.ok(ready, "the job queue did not start within 30 seconds");
  });
  after(async () => {
    await pool?.query("DROP TABLE IF EXISTS job_probe");
    await pool?.end();
  });

  it("a job runs once", async () => {
    const payload = `once-${Date.now()}`;
    const { response } = await echo({ payload });
    assert.equal(response.status, 200);
    await until(async () => (await probeRows(payload)) > 0, 5000);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await probeRows(payload), 1);
  });

  it("a failing job is retried then dead-lettered", async () => {
    const payload = `fail-${Date.now()}`;
    const { body } = await echo({ payload, fail: true });
    assert.ok(body.id);
    const failed = await until(async () => {
      const list = await jobs("state=failed&name=test.echo");
      return list.find((j) => j.id === body.id);
    }, 20000);
    assert.ok(failed, "the job ends up failed");
    assert.equal(failed.retryCount, 3);
    const dead = await until(async () => {
      const list = await jobs("name=test.echo.dead");
      return list.find((j) => j.data?.payload === payload);
    }, 10000);
    assert.ok(dead, "a copy sits in the dead-letter queue");
    assert.equal((await jobs("name=test.echo.dead")).filter((j) => j.data?.payload === payload).length, 1);
    assert.equal(await probeRows(payload), 0);
  });

  it("a singleton key de-duplicates", async () => {
    const payload = `single-${Date.now()}`;
    const key = `key-${payload}`;
    const [a, b] = await Promise.all([echo({ payload, singletonKey: key }), echo({ payload, singletonKey: key })]);
    assert.equal([a.body.id, b.body.id].filter(Boolean).length, 1, "only one enqueue is accepted");
    await until(async () => (await probeRows(payload)) > 0, 5000);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await probeRows(payload), 1);
  });

  it("two jobs without a key both run", async () => {
    const payload = `keyless-${Date.now()}`;
    const [a, b] = await Promise.all([
      echo({ payload, queue: "test.echo_standard" }),
      echo({ payload, queue: "test.echo_standard" }),
    ]);
    assert.ok(a.body.id && b.body.id, "both enqueues are accepted");
    await until(async () => (await probeRows(payload)) >= 2, 5000);
    assert.equal(await probeRows(payload), 2);
  });

  it("enqueue on an unknown queue throws", async () => {
    const { response } = await echo({ payload: "x", queue: "test.nowhere" });
    assert.equal(response.status, 500);
  });

  it("a singleton key on a standard queue is refused", async () => {
    const { response } = await echo({ payload: "x", queue: "test.echo_standard", singletonKey: "k" });
    assert.equal(response.status, 500);
  });
});

describe("tryEnqueue", () => {
  it("returns null, not a throw, when the queue is not started", async () => {
    require("tsx/cjs");
    const q = require("../src/jobs/queue");
    assert.equal(q.queueState(), "stopped");
    assert.equal(await q.tryEnqueue("test.echo", { payload: "x" }), null);
    await assert.rejects(() => q.enqueue("test.echo", { payload: "x" }), /not been started/);
  });

  // Carried from the foundation review (Plan C): a programmer's mistake throws; only a send that fails at run time is swallowed.
  it("throws for an unknown queue, even when the queue is not started", async () => {
    const q = require("../src/jobs/queue");
    await assert.rejects(() => q.tryEnqueue("test.nowhere", { payload: "x" }), /unknown job/i);
  });

  it("throws for a singleton key on a standard queue, even when the queue is not started", async () => {
    const q = require("../src/jobs/queue");
    q.registerWorker("test.echo_standard", async () => undefined);
    await assert.rejects(() => q.tryEnqueue("test.echo_standard", { payload: "x" }, { singletonKey: "k" }), /standard queue/);
  });
});
