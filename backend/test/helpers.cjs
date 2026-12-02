const assert = require("node:assert/strict");

// The API under test: API_BASE_URL if given, otherwise this machine on the
// port in backend/.env (5000 when that sets none).
require("dotenv").config({
  path: require("node:path").join(__dirname, "..", ".env"),
  quiet: true,
});
const apiBaseUrl = new URL(
  process.env.API_BASE_URL || `http://127.0.0.1:${process.env.PORT || 5000}`
);
const allowedLocalHosts = new Set(["localhost", "127.0.0.1", "::1"]);

if (
  !allowedLocalHosts.has(apiBaseUrl.hostname) &&
  process.env.ALLOW_NONLOCAL_API_TESTS !== "true"
) {
  throw new Error(
    "API tests are restricted to localhost. Set ALLOW_NONLOCAL_API_TESTS=true only for an explicitly approved test server."
  );
}

const studentEmail =
  process.env.STUDENT_DEMO_EMAIL || "student.demo@internet.test";
const studentPassword =
  process.env.STUDENT_DEMO_PASSWORD || "StudentDemo123!";
const coordinatorEmail =
  process.env.COORDINATOR_DEMO_EMAIL ||
  "coordinator@internet.psu.edu.ph";
const coordinatorPassword =
  process.env.COORDINATOR_DEMO_PASSWORD || "Coordinator123!";

// The API closes a connection after 5 s idle (Node's keepAliveTimeout). A
// test that waits longer (the CORS start-up test starts a second server)
// can leave the next request on a connection the server just closed: it
// fails with ECONNRESET before reaching the server, so it is sent once more.
async function sendOnce(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    if (error?.cause?.code !== "ECONNRESET") throw error;
    return fetch(url, options);
  }
}

async function jsonRequest(path, options = {}) {
  const response = await sendOnce(new URL(path, apiBaseUrl), options);
  let body = {};
  const text = await response.text();

  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(
        `Expected JSON from ${path}; received HTTP ${response.status}.`
      );
    }
  }

  return { response, body };
}

// The smallest content the server accepts as each kind of file: uploads
// are checked by their first bytes, not only by their name.
const sampleFiles = {
  jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]),
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pdf: Buffer.from("%PDF-1.4\n%%EOF\n"),
};

function authHeaders(token) {
  return { Authorization: ["Bearer", token].join(" ") };
}

/**
 * The audit log, read once what the test expects is in it. A row is written
 * just after the answer is sent (services/audit.ts, on "finish"), so a read
 * straight after a change can come before it: on a slow runner it did. Reads
 * again for up to 5 seconds until ready(entries, body); then returns the last
 * read, and the test's own assertions say what is missing.
 */
async function auditOnceWritten(query, headers, ready) {
  let last;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    last = await jsonRequest(`/api/coordinator/audit?${query}`, { headers });
    if (last.response.status === 200 && ready(last.body.entries ?? [], last.body)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

async function login(role, email, password) {
  const { response, body } = await jsonRequest(`/api/login/${role}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  assert.equal(response.status, 200, `${role} demo login should succeed`);
  assert.equal(typeof body.token, "string", `${role} login should return a token`);
  return body;
}

module.exports = {
  apiBaseUrl,
  allowedLocalHosts,
  studentEmail,
  studentPassword,
  coordinatorEmail,
  coordinatorPassword,
  sendOnce,
  jsonRequest,
  sampleFiles,
  authHeaders,
  auditOnceWritten,
  login,
};
