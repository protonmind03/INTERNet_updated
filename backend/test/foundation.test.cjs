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

  it("withStatementTimeout raises the budget inside and leaves the pool at 15s", async () => {
    const { withStatementTimeout } = require("../src/services/db");
    const p = make();
    const inside = await withStatementTimeout(p, 60000, async (client) => {
      const r = await client.query("SHOW statement_timeout");
      return r.rows[0].statement_timeout;
    });
    assert.equal(inside, "1min");
    const after = await p.query("SHOW statement_timeout");
    assert.equal(after.rows[0].statement_timeout, "15s");
  });

  // Carried from the foundation review (Plan C): the pool's driver query_timeout (20 s) must not cut a longer budget short.
  it("withStatementTimeout lets a query run past the pool's 20 s driver timeout", { timeout: 40000 }, async () => {
    const { withStatementTimeout } = require("../src/services/db");
    const p = make();
    const slept = await withStatementTimeout(p, 30000, async (client) => {
      await client.query("SELECT pg_sleep(21)");
      return true;
    });
    assert.equal(slept, true);
    // The connection is back in the pool with the pool's own timeouts.
    assert.equal((await p.query("SHOW statement_timeout")).rows[0].statement_timeout, "15s");
  });

  it("withStatementTimeout still stops a query at its own budget", async () => {
    const { withStatementTimeout } = require("../src/services/db");
    const p = make();
    await assert.rejects(
      withStatementTimeout(p, 500, (client) => client.query("SELECT pg_sleep(3)")),
      /statement timeout/
    );
  });

  it("withStatementTimeout releases a connection whose ROLLBACK failed with the error, so it is discarded", async () => {
    const { withStatementTimeout } = require("../src/services/db");
    const released = [];
    const client = {
      query: async (text) => {
        if (text === "ROLLBACK") throw new Error("connection lost");
        if (text === "BEGIN" || String(text).startsWith("SET LOCAL")) return { rows: [] };
        throw new Error("the work failed");
      },
      release: (err) => released.push(err),
    };
    const fakePool = { connect: async () => client };
    await assert.rejects(withStatementTimeout(fakePool, 1000, (c) => c.query("SELECT 1")), /the work failed/);
    assert.equal(released.length, 1);
    assert.ok(released[0] instanceof Error, "released with the error");
  });

  it("createPool takes statementTimeoutMs from opts", async () => {
    const r = await make({ statementTimeoutMs: 30000 }).query("SHOW statement_timeout");
    assert.equal(r.rows[0].statement_timeout, "30s");
  });

  it("createPool takes max from opts", () => {
    assert.equal(make({ max: 3 }).options.max, 3);
  });

  it("the ready probe still answers", async () => {
    const res = await fetch(new URL("/api/health/ready", apiBaseUrl));
    assert.equal(res.status, 200);
  });
});

describe("http timeouts", () => {
  const http = require("node:http");
  const { serverTimeouts } = require("../src/services/httpTimeouts");

  it("pins the server timeouts", () => {
    assert.deepEqual(
      { ...serverTimeouts },
      { requestTimeout: 300000, headersTimeout: 60000, keepAliveTimeout: 65000 }
    );
    assert.ok(serverTimeouts.headersTimeout < serverTimeouts.requestTimeout);
  });

  it("node accepts the timeouts and rejects an invalid combination", () => {
    http.createServer({ ...serverTimeouts }).close();
    assert.throws(() =>
      http.createServer({ requestTimeout: 30000, headersTimeout: 35000 })
    );
  });

  it("a request body sent slowly over a few seconds still succeeds", async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        new URL("/api/health/ready", apiBaseUrl),
        { method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.write('{"a":"');
      let n = 0;
      const t = setInterval(() => {
        if (++n < 3) return req.write("x");
        clearInterval(t);
        req.end('"}');
      }, 1000);
    });
    // Any answer (even 404/405) means the connection was not cut off.
    assert.ok(status >= 200 && status < 500, `status ${status}`);
  });
});

describe("safe errors and request ids", () => {
  const { jsonRequest, sendOnce, login, authHeaders, studentEmail, studentPassword } = require("./helpers.cjs");

  it("an unexpected error answers 500 without internals", async () => {
    const res = await sendOnce(new URL("/api/__test/throw", apiBaseUrl));
    const text = await res.text();
    assert.equal(res.status, 500);
    assert.ok(!text.includes("secret_table"));
    const body = JSON.parse(text);
    assert.equal(body.code, res.headers.get("x-request-id"));
    assert.ok(body.message.includes(body.code));
  });

  it("a NotFound answers 404 with its message and is not a server fault", async () => {
    const res = await sendOnce(new URL("/api/__test/not-found", apiBaseUrl));
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { message: "That was not found." });
  });

  it("the browser may read x-request-id across origins", async () => {
    const res = await sendOnce(new URL("/api/health", apiBaseUrl), {
      headers: { Origin: process.env.FRONTEND_URL || "http://localhost:5173" },
    });
    assert.match(res.headers.get("access-control-expose-headers") || "", /x-request-id/i);
  });

  it("a bad x-request-id is replaced", async () => {
    const res = await new Promise((resolve, reject) => {
      const req = require("node:http").request(
        new URL("/api/health", apiBaseUrl),
        { headers: { "x-request-id": "short" } },
        (r) => { r.resume(); resolve(r); }
      );
      req.on("error", reject);
      req.end();
    });
    assert.match(res.headers["x-request-id"], /^[0-9a-f-]{36}$/);
    const res2 = await sendOnce(new URL("/api/health", apiBaseUrl), {
      headers: { "x-request-id": "bad id with spaces!!" },
    });
    assert.match(res2.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
  });

  it("a good x-request-id is echoed", async () => {
    const res = await sendOnce(new URL("/api/health", apiBaseUrl), {
      headers: { "x-request-id": "abc12345-req" },
    });
    assert.equal(res.headers.get("x-request-id"), "abc12345-req");
  });

  it("a 404 carries a request id", async () => {
    const res = await sendOnce(new URL("/api/no-such-route", apiBaseUrl));
    assert.equal(res.status, 404);
    assert.ok(res.headers.get("x-request-id"));
  });

  it("malformed JSON answers 400", async () => {
    const res = await sendOnce(new URL("/api/login/student", apiBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"email": ',
    });
    assert.equal(res.status, 400);
  });

  it("upload size errors keep their 400 message", async () => {
    const session = await login("student", studentEmail, studentPassword);
    const form = new FormData();
    form.append(
      "image",
      new Blob([Buffer.alloc(5 * 1024 * 1024 + 10)], { type: "image/png" }),
      "big.png"
    );
    const { response, body } = await jsonRequest("/api/attendance", {
      method: "POST",
      headers: authHeaders(session.token),
      body: form,
    });
    assert.equal(response.status, 400);
    assert.match(body.message, /too large/);
  });

  it("a refused upload type keeps its 400 message", async () => {
    const session = await login("student", studentEmail, studentPassword);
    const form = new FormData();
    form.append("image", new Blob(["x"], { type: "text/plain" }), "a.txt");
    const { response, body } = await jsonRequest("/api/attendance", {
      method: "POST",
      headers: authHeaders(session.token),
      body: form,
    });
    assert.equal(response.status, 400);
    assert.match(body.message, /Only JPG/);
  });
});

describe("logger", () => {
  it("a non-database error with a code keeps its message", () => {
    const { serializeError } = require("../src/services/logger");
    const e = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    assert.equal(serializeError(e).message, "write EPIPE");
    const five = Object.assign(new Error("boom"), { code: "ABCDE" });
    assert.equal(serializeError(five).message, "boom");
  });

  it("logged database errors carry no values", async () => {
    const { serializeError } = require("../src/services/logger");
    const pool = createPool(url);
    const email = "someone.private@example.com";
    try {
      const c = await pool.connect();
      try {
        await c.query("CREATE TEMP TABLE log_probe (email text UNIQUE)");
        await c.query("INSERT INTO log_probe VALUES ($1)", [email]);
        let dup;
        try {
          await c.query("INSERT INTO log_probe VALUES ($1)", [email]);
        } catch (e) {
          dup = e;
        }
        assert.ok(dup, "the duplicate insert should fail");
        assert.ok(dup.detail.includes(email), "the raw error does hold the value");
        const out = serializeError(dup);
        assert.equal(out.code, "23505");
        assert.equal(out.constraint, dup.constraint);
        assert.equal(out.message, "pg error 23505");
        assert.ok(!JSON.stringify(out).includes(email));

        let bad;
        try {
          await c.query("SELECT $1::int", ["secret-value-abc"]);
        } catch (e) {
          bad = e;
        }
        assert.ok(bad.message.includes("secret-value-abc"));
        assert.ok(!JSON.stringify(serializeError(bad)).includes("secret-value-abc"));
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
    }
  });
});

describe("database TLS settings", () => {
  it("a remote database verifies the certificate when PG_CA_CERT is set", () => {
    const { buildSsl } = require("../src/services/db");
    const before = process.env.PG_CA_CERT;
    process.env.PG_CA_CERT = "-----BEGIN CERTIFICATE-----" + String.fromCharCode(10) + "abc";
    try {
      const ssl = buildSsl("postgresql://u:p@db.example.com:5432/x");
      assert.equal(ssl.rejectUnauthorized, true);
      assert.ok(ssl.ca);
      assert.equal(buildSsl("postgresql://u:p@localhost:5432/x"), false);
    } finally {
      if (before === undefined) delete process.env.PG_CA_CERT;
      else process.env.PG_CA_CERT = before;
    }
  });

  it("every script that opens a remote connection uses the same settings (G-5)", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = path.join(__dirname, "..", "src");
    const offenders = [];
    const walk = (folder) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && entry.name !== "db.ts") {
          const text = fs.readFileSync(full, "utf8");
          // fk-shared's tunnel connects to 127.0.0.1 inside Railway's own tunnel; nothing to verify there.
          const allowed = entry.name === "fk-shared.ts" ? 1 : 0;
          const found = (text.match(/rejectUnauthorized:\s*false/g) || []).length;
          if (found > allowed) offenders.push(path.relative(dir, full));
        }
      }
    };
    walk(dir);
    assert.deepEqual(offenders, [], "use buildSsl() from services/db so PG_CA_CERT is honoured");
  });
});
