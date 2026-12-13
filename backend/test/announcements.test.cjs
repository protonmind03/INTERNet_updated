const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const { spawn } = require("node:child_process");
const path = require("node:path");

const API_URL = process.env.API_TEST_URL || process.env.API_BASE_URL || process.env.API_URL || "http://127.0.0.1:5000";
const DATABASE_URL = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;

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

async function loginAs(role, email, password) {
  const { status, body } = await jsonRequest(`/api/login/${role}`, {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  assert.equal(status, 200, `login ${role} ${email} failed: ${JSON.stringify(body)}`);
  return body.token;
}

describe("Plan C Task 7: Announcement audience builder (C5) & F-02 drift fix", () => {
  let pool;
  let lnCampusId;
  let alCampusId;
  let lnCollegeId;
  let lnProgramId;
  let companyId;
  let deptId;
  let lnCoordToken;
  let sup1Token;
  let stu1Token;
  const suffix = `c7_${Date.now().toString(36)}`;

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    const pwHash = await bcrypt.hash("TestPass1234!", 4);

    // Use seeded LN and AC campuses so we never add a 10th campus to the shared DB
    const lnC = await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`);
    lnCampusId = lnC.rows[0].id;
    const alC = await pool.query(`SELECT id FROM campuses WHERE code = 'AC'`);
    alCampusId = alC.rows[0].id;

    const col = await pool.query(
      `INSERT INTO colleges (campus_id, name, short_name) VALUES ($1, $2, $3) RETURNING id`,
      [lnCampusId, `College ${suffix}`, `C7${suffix.slice(-3).toUpperCase()}`]
    );
    lnCollegeId = col.rows[0].id;

    const prog = await pool.query(
      `INSERT INTO programs (college_id, name, short_code, required_hours) VALUES ($1, $2, $3, 400) RETURNING id`,
      [lnCollegeId, `Program ${suffix}`, `C7P${suffix.slice(-3).toUpperCase()}`]
    );
    lnProgramId = prog.rows[0].id;

    const comp = await pool.query(
      `INSERT INTO companies (name, address, municipality, is_active) VALUES ($1, 'Main St', 'Lingayen', TRUE) RETURNING id`,
      [`Agency ${suffix}`]
    );
    companyId = comp.rows[0].id;

    const dept = await pool.query(
      `INSERT INTO departments (company_id, name) VALUES ($1, 'IT Dept') RETURNING id`,
      [companyId]
    );
    deptId = dept.rows[0].id;

    // Lingayen-scoped coordinator
    const coordId = `COORD-${suffix}`;
    const coordEmail = `coord.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO coordinators (coordinator_id, name, email, password, is_active, must_change_password)
       VALUES ($1, 'LN Coord', $2, $3, TRUE, FALSE)`,
      [coordId, coordEmail, pwHash]
    );
    await pool.query(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
       VALUES ('faculty', $1, 'coordinator', 'campus', $2) ON CONFLICT DO NOTHING`,
      [coordId, lnCampusId]
    );

    // Supervisor 1 (LN, owes evaluation, incomplete profile)
    const sup1Id = `SUP1-${suffix}`;
    const sup1Email = `sup1.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO supervisors (supervisor_id, name, email, password, company, company_id, is_active, must_change_password)
       VALUES ($1, 'Sup One', $2, $3, $4, $5, TRUE, FALSE)`,
      [sup1Id, sup1Email, pwHash, `Agency ${suffix}`, companyId]
    );

    // Student 1 (LN, deployed, BSIT, Agency/IT Dept)
    const stu1Id = `STU1-${suffix}`;
    const stu1Email = `stu1.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, program_id, company, company_id, supervisor_id, required_hours, is_active, must_change_password)
       VALUES ($1, 'Trainee One', $2, $3, $4, $5, $6, $7, $8, 400, TRUE, FALSE)`,
      [stu1Id, stu1Email, pwHash, lnCampusId, lnProgramId, `Agency ${suffix}`, companyId, sup1Id]
    );
    await pool.query(
      `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, status, required_hours, created_by)
       VALUES ($1, $2, $3, $4, 'deployed', 400, $5)`,
      [stu1Id, companyId, deptId, sup1Id, coordId]
    );

    // Student 2 (LN, completed 400/400)
    const stu2Id = `STU2-${suffix}`;
    const stu2Email = `stu2.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, program_id, company, company_id, supervisor_id, required_hours, is_active, must_change_password)
       VALUES ($1, 'Trainee Two', $2, $3, $4, $5, $6, $7, $8, 400, TRUE, FALSE)`,
      [stu2Id, stu2Email, pwHash, lnCampusId, lnProgramId, `Agency ${suffix}`, companyId, sup1Id]
    );
    await pool.query(
      `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, status, required_hours, created_by)
       VALUES ($1, $2, $3, $4, 'completed', 400, $5)`,
      [stu2Id, companyId, deptId, sup1Id, coordId]
    );
    await pool.query(
      `INSERT INTO attendance (student_id, date, time_in, hours, status)
       VALUES ($1, CURRENT_DATE, NOW(), 400, 'Verified')`,
      [stu2Id]
    );

    // Student 3 (Alaminos — OUT OF SCOPE for LN coord)
    const stu3Id = `STU3-${suffix}`;
    const stu3Email = `stu3.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, required_hours, is_active, must_change_password)
       VALUES ($1, 'Alaminos Trainee', $2, $3, $4, 400, TRUE, FALSE)`,
      [stu3Id, stu3Email, pwHash, alCampusId]
    );

    await pool.query(`REFRESH MATERIALIZED VIEW trainee_facts`);

    lnCoordToken = await loginAs("coordinator", coordEmail, "TestPass1234!");
    sup1Token = await loginAs("supervisor", sup1Email, "TestPass1234!");
    stu1Token = await loginAs("student", stu1Email, "TestPass1234!");
  });

  after(async () => {
    await pool?.end();
  });

  it("presets cover C5 audiences and never expose sex or religion", async () => {
    const { status, body } = await jsonRequest("/api/announcements/presets", {
      headers: { Authorization: `Bearer ${lnCoordToken}` },
    });
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.presets) && body.presets.length >= 8);
    const json = JSON.stringify(body.presets).toLowerCase();
    assert.equal(json.includes("religion"), false);
    assert.equal(json.includes("sex"), false);
  });

  it("preview resolves exact C5 audiences with exclusions and enforces campus scope", async () => {
    // Program + company, excluding completed (hours_band = 100)
    const { status, body } = await jsonRequest("/api/announcements/preview", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        registry: "trainees",
        spec: {
          all: [
            { dim: "program_id", op: "eq", values: [lnProgramId] },
            { dim: "company_id", op: "eq", values: [companyId] },
            { dim: "department_id", op: "eq", values: [deptId] },
          ],
          any: [],
          not: [{ dim: "hours_band", op: "in", values: ["100"] }],
        },
      }),
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.total, 1);
    assert.equal(body.sample[0].id, `STU1-${suffix}`);
    assert.ok(body.previewToken);

    // Scope check: even with empty spec, Alaminos trainee STU3 is NEVER included
    const allRes = await jsonRequest("/api/announcements/preview", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({ registry: "trainees", spec: { all: [], any: [], not: [] } }),
    });
    assert.equal(allRes.status, 200);
    assert.equal(allRes.body.sample.some((r) => r.id === `STU3-${suffix}`), false, "AL trainee must never be in LN preview");

    // Supervisors owing evaluation + incomplete profile
    const supPrev = await jsonRequest("/api/announcements/preview", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        registry: "supervisors",
        spec: {
          all: [
            { dim: "owes_evaluation", op: "eq", values: [true] },
            { dim: "profile_incomplete", op: "eq", values: [true] },
          ],
          any: [],
          not: [],
        },
      }),
    });
    assert.equal(supPrev.status, 200, JSON.stringify(supPrev.body));
    assert.ok(supPrev.body.sample.some((r) => r.id === `SUP1-${suffix}`));
  });

  it("freezes recipients at send so later joiners never see old announcements (F-02) and tracks unread", async () => {
    const prev = await jsonRequest("/api/announcements/preview", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        registry: "trainees",
        spec: { all: [{ dim: "student_id", op: "eq", values: [`STU1-${suffix}`] }], any: [], not: [] },
      }),
    });
    assert.equal(prev.status, 200);
    assert.equal(prev.body.total, 1);

    const sent = await jsonRequest("/api/announcements", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        previewToken: prev.body.previewToken,
        title: `Frozen notice ${suffix}`,
        body: "Only trainees frozen at send time should see this.",
        channels: ["inapp"],
      }),
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const annId = sent.body.announcement.id;

    // Before STU1 reads it, unread count = 1
    const unreadBefore = await jsonRequest(`/api/announcements/${annId}/unread`, {
      headers: { Authorization: `Bearer ${lnCoordToken}` },
    });
    assert.equal(unreadBefore.status, 200);
    assert.equal(unreadBefore.body.total, 1);
    assert.equal(unreadBefore.body.unreadCount, 1);

    // STU1 fetches announcements -> sees it and marks read
    const stu1Feed = await jsonRequest("/api/announcements", {
      headers: { Authorization: `Bearer ${stu1Token}` },
    });
    assert.equal(stu1Feed.status, 200);
    assert.ok(stu1Feed.body.announcements.some((a) => a.id === annId), "frozen recipient must see announcement");

    const unreadAfter = await jsonRequest(`/api/announcements/${annId}/unread`, {
      headers: { Authorization: `Bearer ${lnCoordToken}` },
    });
    assert.equal(unreadAfter.status, 200);
    assert.equal(unreadAfter.body.readCount, 1);
    assert.equal(unreadAfter.body.unreadCount, 0);

    // New trainee joins AFTER send in the same campus/program
    const pwHash = await bcrypt.hash("TestPass1234!", 4);
    const lateId = `STULATE-${suffix}`;
    const lateEmail = `stulate.${suffix}@internet.test`;
    await pool.query(
      `INSERT INTO students (student_id, name, email, password, campus_id, program_id, company, company_id, is_active, must_change_password)
       VALUES ($1, 'Late Joiner', $2, $3, $4, $5, $6, $7, TRUE, FALSE)`,
      [lateId, lateEmail, pwHash, lnCampusId, lnProgramId, `Agency ${suffix}`, companyId]
    );
    const lateToken = await loginAs("student", lateEmail, "TestPass1234!");
    const lateFeed = await jsonRequest("/api/announcements", {
      headers: { Authorization: `Bearer ${lateToken}` },
    });
    assert.equal(lateFeed.status, 200);
    assert.equal(
      lateFeed.body.announcements.some((a) => a.id === annId),
      false,
      "later joiner must NOT see old frozen announcement (F-02)"
    );
  });

  it("requires typed confirmCount when audience > 50 and returns 409 on mismatch", async () => {
    // Seed 52 trainees in LN campus so total > 50
    const pwHash = await bcrypt.hash("TestPass1234!", 4);
    for (let i = 0; i < 52; i += 1) {
      await pool.query(
        `INSERT INTO students (student_id, name, email, password, campus_id, program_id, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE)`,
        [`BULK-${suffix}-${i}`, `Bulk Trainee ${i}`, `bulk.${suffix}.${i}@internet.test`, pwHash, lnCampusId, lnProgramId]
      );
    }
    await pool.query(`REFRESH MATERIALIZED VIEW trainee_facts`);

    const prev = await jsonRequest("/api/announcements/preview", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        registry: "trainees",
        spec: { all: [{ dim: "program_id", op: "eq", values: [lnProgramId] }], any: [], not: [] },
      }),
    });
    assert.equal(prev.status, 200);
    assert.ok(prev.body.total > 50, `expected > 50, got ${prev.body.total}`);
    assert.equal(prev.body.requiresConfirmCount, true);

    // Wrong confirmCount -> 409
    const bad = await jsonRequest("/api/announcements", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        previewToken: prev.body.previewToken,
        title: `Bulk notice ${suffix}`,
        body: "Testing bulk confirmation count guard.",
        confirmCount: prev.body.total - 1,
      }),
    });
    assert.equal(bad.status, 409, JSON.stringify(bad.body));
    assert.equal(bad.body.expectedCount, prev.body.total);

    // Exact confirmCount -> 201
    const ok = await jsonRequest("/api/announcements", {
      method: "POST",
      headers: { Authorization: `Bearer ${lnCoordToken}` },
      body: JSON.stringify({
        previewToken: prev.body.previewToken,
        title: `Bulk notice ${suffix}`,
        body: "Testing bulk confirmation count guard.",
        confirmCount: prev.body.total,
      }),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.recipients, prev.body.total);

    // G-2: one batched write gives every frozen recipient one notification,
    // each with a page to open, and marks the announcement sent.
    const annId = ok.body.announcement.id;
    const counts = await pool.query(
      `SELECT COUNT(*)::int AS rows,
              COUNT(DISTINCT n.student_id)::int AS people,
              COUNT(*) FILTER (WHERE n.link IS NULL OR n.kind IS NULL)::int AS bare,
              (SELECT sent_at IS NOT NULL FROM announcements WHERE id = $1) AS sent
       FROM notifications n
       JOIN announcement_recipients r
         ON r.announcement_id = $1 AND r.recipient_kind = 'student' AND r.recipient_id = n.student_id
       WHERE n.type = 'announcement' AND n.title = $2`,
      [annId, `Announcement: Bulk notice ${suffix}`]
    );
    assert.equal(counts.rows[0].rows, prev.body.total);
    assert.equal(counts.rows[0].people, prev.body.total);
    assert.equal(counts.rows[0].bare, 0);
    assert.equal(counts.rows[0].sent, true);

    // Delivering again (a retried job) sends nothing more.
    require("tsx/cjs");
    const { deliverFrozenAnnouncement } = require("../src/routes/announcements.ts");
    const again = await deliverFrozenAnnouncement(pool, undefined, annId);
    assert.equal(again.delivered, 0);
    const after = await pool.query(
      `SELECT COUNT(*)::int AS rows FROM notifications WHERE type = 'announcement' AND title = $1`,
      [`Announcement: Bulk notice ${suffix}`]
    );
    assert.equal(after.rows[0].rows, prev.body.total);
  });
});
