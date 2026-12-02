const assert = require("node:assert/strict");
const { after, describe, it } = require("node:test");
const { apiBaseUrl } = require("./helpers.cjs");

require("tsx/cjs");
const { createPool } = require("../src/services/db");
const { PH_PG_OPTIONS } = require("../src/services/phTime");

const url = process.env.DATABASE_PUBLIC_URL;
const pools = [];
const make = (opts) => {
  const p = createPool(url, opts);
  pools.push(p);
  return p;
};

describe("database pool", () => {
  after(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  it("createPool sets the statement timeout", async () => {
    const r = await make().query("SHOW statement_timeout");
    assert.equal(r.rows[0].statement_timeout, "15s");
  });

  it("createPool keeps the Philippine session time zone", async () => {
    const expected = PH_PG_OPTIONS.match(/timezone=(\S+)/)[1];
    const r = await make().query("SHOW timezone");
    assert.equal(r.rows[0].TimeZone, expected);
  });

  it("createPool sets the pool limits", () => {
    const p = make();
    assert.equal(p.options.max, 20);
    assert.equal(p.options.idleTimeoutMillis, 30000);
    assert.equal(p.options.connectionTimeoutMillis, 5000);
    assert.equal(p.options.query_timeout, 20000);
  });

  it("createPool honours PG_POOL_MAX", () => {
    const old = process.env.PG_POOL_MAX;
    process.env.PG_POOL_MAX = "7";
    try {
      assert.equal(make().options.max, 7);
    } finally {
      if (old === undefined) delete process.env.PG_POOL_MAX;
      else process.env.PG_POOL_MAX = old;
    }
  });

  it("createPool takes max from opts", () => {
    assert.equal(make({ max: 3 }).options.max, 3);
  });

  it("the ready probe still answers", async () => {
    const res = await fetch(new URL("/api/health/ready", apiBaseUrl));
    assert.equal(res.status, 200);
  });
});
