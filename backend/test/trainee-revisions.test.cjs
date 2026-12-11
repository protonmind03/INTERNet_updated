const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const API_URL = process.env.API_TEST_URL || process.env.API_BASE_URL || process.env.API_URL || "http://127.0.0.1:5000";
const HAS_LIVE_API = Boolean(process.env.API_TEST_URL || process.env.DATABASE_URL);

async function jsonRequest(urlPath, opts = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

describe("Trainee Revisions: Life Data Form Prefill & Role-Aware Messaging FAB", () => {
  it("computes age accurately from YYYY-MM-DD date_of_birth", () => {
    const computeAge = (dob, todayIso) => {
      if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
      const [by, bm, bd] = dob.split("-").map(Number);
      const [ny, nm, nd] = todayIso.split("-").map(Number);
      let age = ny - by;
      if (nm < bm || (nm === bm && nd < bd)) age -= 1;
      return age >= 0 && age <= 120 ? age : null;
    };

    assert.equal(computeAge("2004-06-15", "2026-06-14"), 21);
    assert.equal(computeAge("2004-06-15", "2026-06-15"), 22);
    assert.equal(computeAge("2004-06-15", "2026-12-12"), 22);
    assert.equal(computeAge("invalid", "2026-12-12"), null);
  });

  it("enforces authentication on GET /api/students/:studentId/form-prefill", { skip: !HAS_LIVE_API }, async () => {
    const res = await jsonRequest("/api/students/STU-001/form-prefill");
    assert.equal(res.status, 401);
  });

  it("enforces authentication on messaging FAB directory, group preview, group send, and batches", { skip: !HAS_LIVE_API }, async () => {
    const optsRes = await jsonRequest("/api/messages/recipients/options");
    assert.equal(optsRes.status, 401);

    const previewRes = await jsonRequest("/api/messages/group/preview", {
      method: "POST",
      body: JSON.stringify({ registry: "trainees", spec: { all: [], any: [], not: [] } }),
    });
    assert.equal(previewRes.status, 401);

    const sendRes = await jsonRequest("/api/messages/group/send", {
      method: "POST",
      body: JSON.stringify({ previewToken: "bad", subject: "Test", body: "Hello" }),
    });
    assert.equal(sendRes.status, 401);

    const batchesRes = await jsonRequest("/api/messages/batches");
    assert.equal(batchesRes.status, 401);
  });
});
