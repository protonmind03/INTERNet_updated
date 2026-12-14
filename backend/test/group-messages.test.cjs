const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

const API_URL = process.env.API_TEST_URL || process.env.API_BASE_URL || process.env.API_URL || "http://127.0.0.1:5000";
const DATABASE_URL = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;

async function jsonRequest(urlPath, token, opts = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function loginAs(role, email, password) {
  const { status, body } = await jsonRequest(`/api/login/${role}`, null, {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  assert.equal(status, 200, `login ${role} ${email} failed: ${JSON.stringify(body)}`);
  return body.token;
}

const preview = (token, payload) =>
  jsonRequest("/api/messages/group/preview", token, { method: "POST", body: JSON.stringify(payload) });
const send = (token, payload) =>
  jsonRequest("/api/messages/group/send", token, { method: "POST", body: JSON.stringify(payload) });

describe("Group messages: filters apply, one transaction, set-based writes", () => {
  let pool;
  let supToken;
  let coordToken;
  const suffix = `gm_${Date.now().toString(36)}`;
  const supId = `SUP-${suffix}`;
  const otherSupId = `SUP2-${suffix}`;
  const coordId = `COORD-${suffix}`;
  const interns = [1, 2, 3].map((n) => ({ id: `STU${n}-${suffix}`, name: `Group Intern ${n} ${suffix}` }));
  const stranger = { id: `STU9-${suffix}`, name: `Other Intern ${suffix}` };

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    const pwHash = await bcrypt.hash("TestPass1234!", 4);
    const ln = (await pool.query(`SELECT id FROM campuses WHERE code = 'LN'`)).rows[0].id;
    const company = (
      await pool.query(
        `INSERT INTO companies (name, address, municipality, is_active) VALUES ($1, 'Main St', 'Lingayen', TRUE) RETURNING id`,
        [`Agency ${suffix}`]
      )
    ).rows[0].id;
    const dept = (
      await pool.query(`INSERT INTO departments (company_id, name) VALUES ($1, 'IT Dept') RETURNING id`, [company])
    ).rows[0].id;

    for (const [id, name] of [[supId, "Group Sup"], [otherSupId, "Other Sup"]]) {
      await pool.query(
        `INSERT INTO supervisors (supervisor_id, name, email, password, company, company_id, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE)`,
        [id, name, `${id.toLowerCase()}@internet.test`, pwHash, `Agency ${suffix}`, company]
      );
    }
    for (const [person, sup] of [...interns.map((i) => [i, supId]), [stranger, otherSupId]]) {
      await pool.query(
        `INSERT INTO students (student_id, name, email, password, campus_id, company, company_id, supervisor_id, required_hours, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 400, TRUE, FALSE)`,
        [person.id, person.name, `${person.id.toLowerCase()}@internet.test`, pwHash, ln, `Agency ${suffix}`, company, sup]
      );
      await pool.query(
        `INSERT INTO deployments (student_id, company_id, department_id, supervisor_id, status, required_hours, created_by)
         VALUES ($1, $2, $3, $4, 'deployed', 400, $5)`,
        [person.id, company, dept, sup, coordId]
      );
    }
    await pool.query(
      `INSERT INTO coordinators (coordinator_id, name, email, password, is_active, must_change_password)
       VALUES ($1, 'Group Coord', $2, $3, TRUE, FALSE)`,
      [coordId, `${coordId.toLowerCase()}@internet.test`, pwHash]
    );
    await pool.query(
      `INSERT INTO role_grants (account_kind, account_id, role, scope_kind, scope_id)
       VALUES ('faculty', $1, 'coordinator', 'campus', $2) ON CONFLICT DO NOTHING`,
      [coordId, ln]
    );
    await pool.query(`REFRESH MATERIALIZED VIEW trainee_facts`);

    supToken = await loginAs("supervisor", `${supId.toLowerCase()}@internet.test`, "TestPass1234!");
    coordToken = await loginAs("coordinator", `${coordId.toLowerCase()}@internet.test`, "TestPass1234!");
  });

  after(async () => {
    await pool?.end();
  });

  it("a filter narrows the audience (it used to be dropped, so everyone in scope got it)", async () => {
    const all = await preview(supToken, { registry: "trainees", spec: { all: [], any: [], not: [] } });
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.equal(all.body.total, 3);
    assert.equal(all.body.sample.some((r) => r.id === stranger.id), false);

    const one = await preview(supToken, {
      registry: "trainees",
      spec: { all: [{ dim: "q", op: "text", values: [interns[0].name] }], any: [], not: [] },
    });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.total, 1);
    assert.equal(one.body.sample[0].id, interns[0].id);

    const bad = await preview(supToken, {
      registry: "trainees",
      spec: { all: [{ dim: "no_such_dim", op: "eq", values: ["x"] }], any: [], not: [] },
    });
    assert.equal(bad.status, 400);
  });

  it("every preset parses against its registry", async () => {
    const opts = await jsonRequest("/api/messages/recipients/options", coordToken);
    assert.equal(opts.status, 200, JSON.stringify(opts.body));
    assert.ok(opts.body.presets.length > 0);
    for (const preset of opts.body.presets) {
      const res = await preview(coordToken, { registry: preset.registry, spec: preset.spec });
      assert.equal(res.status, 200, `${preset.id}: ${JSON.stringify(res.body)}`);
    }
  });

  it("coordinator groups take only a name search", async () => {
    const res = await preview(coordToken, {
      registry: "coordinators",
      spec: { all: [{ dim: "q", op: "text", values: ["no coordinator has this name zz9"] }, { dim: "evil", op: "eq", values: [1] }], any: [], not: [] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 0);
  });

  it("sends in one go: a thread, message and notification per active intern; an intern switched off after the preview is left out", async () => {
    const prev = await preview(supToken, { registry: "trainees", spec: { all: [], any: [], not: [] } });
    assert.equal(prev.body.total, 3);
    await pool.query(`UPDATE students SET is_active = FALSE WHERE student_id = $1`, [interns[2].id]);

    const res = await send(supToken, {
      previewToken: prev.body.previewToken,
      subject: `Group hello ${suffix}`,
      body: "Please bring your logbook on Monday.",
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.delivered_count, 2);

    const batch = (await pool.query(`SELECT * FROM message_batches WHERE id = $1`, [res.body.batch_id])).rows[0];
    assert.equal(batch.status, "sent");
    assert.equal(batch.recipient_count, 3);
    assert.equal(batch.delivered_count, 2);
    assert.ok(batch.sent_at);

    const threads = (
      await pool.query(
        `SELECT t.id, t.party_a_id, t.party_b_role, t.party_b_id, t.created_by_id, t.last_message_at,
                m.body, m.sender_id, m.recipient_id, m.email_status
         FROM message_threads t JOIN messages m ON m.thread_id = t.id
         WHERE t.batch_id = $1 ORDER BY t.party_b_id`,
        [res.body.batch_id]
      )
    ).rows;
    assert.deepEqual(threads.map((t) => t.party_b_id), [interns[0].id, interns[1].id]);
    for (const t of threads) {
      assert.equal(t.party_a_id, supId);
      assert.equal(t.created_by_id, supId);
      assert.equal(t.party_b_role, "student");
      assert.equal(t.sender_id, supId);
      assert.equal(t.recipient_id, t.party_b_id);
      assert.equal(t.body, "Please bring your logbook on Monday.");
      assert.equal(t.email_status, "off");
      assert.ok(t.last_message_at);
    }

    const notes = (
      await pool.query(
        `SELECT student_id, link, entity_type, entity_id, type FROM notifications
         WHERE student_id = ANY($1::text[]) AND type = 'message' ORDER BY student_id`,
        [[...interns.map((i) => i.id), stranger.id]]
      )
    ).rows;
    assert.deepEqual(notes.map((n) => n.student_id), [interns[0].id, interns[1].id]);
    for (const n of notes) {
      const thread = threads.find((t) => t.party_b_id === n.student_id);
      assert.equal(n.entity_type, "message");
      assert.equal(n.entity_id, String(thread.id));
      assert.match(n.link, new RegExp(`\\?thread=${thread.id}$`));
    }

    // The intern can read and answer their own private copy.
    const internToken = await loginAs("student", `${interns[0].id.toLowerCase()}@internet.test`, "TestPass1234!");
    const own = threads.find((t) => t.party_b_id === interns[0].id);
    const read = await jsonRequest(`/api/messages/threads/${own.id}`, internToken);
    assert.equal(read.status, 200, JSON.stringify(read.body));
  });
});
