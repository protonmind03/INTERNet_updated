// The shared records: the one FM-13 final evaluation form, and the
// requirements asked of every program. Staff covering every campus change
// them: the OJT Director (a system grant, every Director has one) or a
// coordinator holding a system grant. While no such account is active, an
// office coordinator may (auth/scope.ts sharedRecordsScope). The IT
// administrator never may.
//
// The gap closed here: an active Director is a system-scope account, so it
// switches the office coordinator's fallback off; the Director must then be
// able to change these records, or nobody can.
//
// An active Director takes the office's powers from the coordinators
// (requireOffice), and api.test.cjs runs beside this file relying on them.
// So every state here is made inside ONE open transaction on ONE connection
// and rolled back: the Director is activated (or every system-scope account
// put out of action) there only, and a small app of this file runs the real
// route handlers (routes/requirements.ts, routes/deliverables.ts,
// routes/evaluationForm.ts) and the real audit middleware on that
// connection. Its gate stands in for server.ts's requireRole: it refuses a
// role the route does not name, or an inactive account, 403, and resolves
// the scope as the server does. No other connection ever sees the state.
const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const { Client } = require("pg");
const express = require("express");
const { buildOrgFixture } = require("./fixtures/org.cjs");

require("tsx/cjs");
const { resolveScope, withScope } = require("../src/auth/scope.ts");
const { auditMiddleware } = require("../src/services/audit.ts");
const { registerRequirementRoutes } = require("../src/routes/requirements.ts");
const { registerDeliverableRoutes } = require("../src/routes/deliverables.ts");
const { registerEvaluationFormRoutes } = require("../src/routes/evaluationForm.ts");

const P = "B-FX-SR-";

const ACCOUNT_TABLE = {
  coordinator: "SELECT is_active FROM coordinators WHERE coordinator_id = $1",
  director: "SELECT is_active FROM directors WHERE director_id = $1",
  admin: "SELECT is_active FROM system_admins WHERE admin_id = $1",
};
const ACCOUNT_KIND = { coordinator: "faculty", director: "director", admin: "admin" };

/** Route statements that end or open a transaction become savepoints inside the test's own. */
function nested(text) {
  if (typeof text !== "string") return text;
  const word = text.trim().toUpperCase();
  if (word === "BEGIN") return "SAVEPOINT route_tx";
  if (word === "COMMIT") return "RELEASE SAVEPOINT route_tx";
  if (word === "ROLLBACK") return "ROLLBACK TO SAVEPOINT route_tx";
  return text;
}

/** The app, on one connection inside an open transaction that is always rolled back. */
async function isolated() {
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  await db.query("BEGIN");
  const query = (text, ...rest) => db.query(nested(text), ...rest);
  const pool = { query, connect: async () => ({ query, release: () => {} }) };
  const notified = [];

  // server.ts requireRole, in short: the role is named by the route, the account is active, the scope is resolved.
  const gate = (roles) => {
    const allowed = [].concat(roles);
    return (req, res, next) => {
      const [role, id] = String(req.get("x-test-as") || "").split("|");
      if (!allowed.includes(role)) return res.status(403).json({ message: `${allowed.join(" or ")} access only.` });
      db.query(ACCOUNT_TABLE[role], [id])
        .then(async (found) => {
          if (!found.rows[0]?.is_active) return res.status(403).json({ message: "This account is unavailable or its session has expired." });
          req.auth = { role, id, activeRole: role, accountKind: ACCOUNT_KIND[role] };
          const scope = await resolveScope(pool, req.auth);
          return withScope(scope, () => next());
        })
        .catch(next);
    };
  };

  const app = express();
  app.use(express.json());
  app.use(auditMiddleware(pool, "shared-records-test-secret"));
  const createNotification = async (notification) => {
    notified.push(notification);
  };
  registerRequirementRoutes(app, { pool, requireRole: gate, createNotification });
  registerDeliverableRoutes(app, { pool, requireRole: gate });
  registerEvaluationFormRoutes(app, { pool, requireRole: gate, requireStaff: gate(["coordinator", "director"]) });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    db,
    notified,
    /** The Director era: this Director active, every other one not, and no coordinator holding a system grant. */
    directorActive: async (directorId) => {
      await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'shared-records.test (rolled back)' WHERE scope_kind = 'system' AND role = 'coordinator' AND revoked_at IS NULL`);
      await db.query(`UPDATE directors SET is_active = (director_id = $1)`, [directorId]);
    },
    /** No system-scope account at all: the office coordinator's fallback. */
    noSystemAccount: async () => {
      await db.query(`UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'shared-records.test (rolled back)' WHERE scope_kind = 'system' AND role IN ('coordinator', 'director') AND revoked_at IS NULL`);
      await db.query(`UPDATE directors SET is_active = FALSE WHERE is_active = TRUE`);
    },
    activate: (table, column, id) => db.query(`UPDATE ${table} SET is_active = TRUE WHERE ${column} = $1`, [id]),
    call: async (as, method, path, body) => {
      const headers = { "x-test-as": `${as.role}|${as.id}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    },
    /** The audit row the middleware writes after the answer has gone out. */
    auditRow: async (action, entityId) => {
      for (let tries = 0; tries < 40; tries += 1) {
        const found = await db.query(
          `SELECT actor_role, actor_id, action, entity_id FROM audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id DESC LIMIT 1`,
          [action, String(entityId)]
        );
        if (found.rows[0]) return found.rows[0];
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await db.query("ROLLBACK").catch(() => {});
      await db.end();
    },
  };
}

let fixture;
async function world() {
  if (!fixture) fixture = await buildOrgFixture();
  return {
    director: { role: "director", id: fixture.director.id },
    admin: { role: "admin", id: fixture.admin.id },
    // A campus grant on AC: covers one campus, never every one.
    campus: { role: "coordinator", id: fixture.coordinators.campus.id },
  };
}

/** A valid save of the form in use: its own name, scale and criteria (weights and rating sentences kept). */
async function formBody(app, as) {
  const { body } = await app.call(as, "GET", "/api/evaluation-form");
  const form = body.form;
  return {
    name: `${P}FM-13 revised`,
    scale_max: form?.scale_max ?? 5,
    criteria: (form?.criteria ?? [{ label: "Quality of work" }, { label: "Attendance" }]).map((criterion) => ({
      label: criterion.label,
      description: criterion.description ?? "",
      ...(criterion.weight !== undefined ? { weight: criterion.weight } : {}),
      ...(criterion.levels ? { levels: criterion.levels } : {}),
    })),
  };
}

const everyProgram = (appliesTo) => (appliesTo?.program_ids ?? []).length + (appliesTo?.block_ids ?? []).length === 0;

test("with an active Director, the Director adds a requirement asked of every program, edits it and retires it; the audit names the Director", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.directorActive(w.director.id);

    const added = await app.call(w.director, "POST", "/api/coordinator/requirements", {
      name: `${P}Medical certificate`,
      description: "From a government hospital",
      sort_order: 970,
      is_active: true,
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const id = added.body.requirement.id;
    const row = (await app.db.query(`SELECT applies_to, is_active FROM ojt_requirements WHERE id = $1`, [id])).rows[0];
    assert.ok(everyProgram(row.applies_to), `asked of every program, not ${JSON.stringify(row.applies_to)}`);
    const created = await app.auditRow("requirement.create", id);
    assert.deepEqual(created && { role: created.actor_role, id: created.actor_id }, { role: "director", id: w.director.id });

    const renamed = await app.call(w.director, "PUT", `/api/coordinator/requirements/${id}`, {
      name: `${P}Medical certificate (signed)`,
      description: "From a government hospital",
      sort_order: 970,
      is_active: true,
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.requirement.name, `${P}Medical certificate (signed)`);

    const settings = await app.call(w.director, "PUT", `/api/coordinator/requirements/${id}/deliverable`, { reviewer_role: "coordinator" });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    const kept = (await app.db.query(`SELECT applies_to, reviewer_role FROM ojt_requirements WHERE id = $1`, [id])).rows[0];
    assert.ok(everyProgram(kept.applies_to), "saving its settings keeps it asked of every program");
    assert.equal(kept.reviewer_role, "coordinator");
    const deliverable = await app.auditRow("requirement.deliverable", id);
    assert.equal(deliverable?.actor_role, "director");

    const retired = await app.call(w.director, "PUT", `/api/coordinator/requirements/${id}`, {
      name: `${P}Medical certificate (signed)`,
      sort_order: 970,
      is_active: false,
    });
    assert.equal(retired.status, 200, JSON.stringify(retired.body));
    assert.equal((await app.db.query(`SELECT is_active FROM ojt_requirements WHERE id = $1`, [id])).rows[0].is_active, false);
    const edited = await app.auditRow("requirement.edit", id);
    assert.deepEqual(edited && { role: edited.actor_role, id: edited.actor_id }, { role: "director", id: w.director.id });

    // The Director's list has the retired ones too, as the coordinator's does.
    const listed = await app.call(w.director, "GET", "/api/ojt-requirements?all=1");
    assert.equal(listed.status, 200);
    assert.ok(listed.body.requirements.some((item) => item.id === id && item.is_active === false), "the retired requirement is listed");
  } finally {
    await app.close();
  }
});

test("with an active Director, the Director changes a requirement asked of every program that a coordinator made", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.directorActive(w.director.id);
    const everyone = (await app.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 971, TRUE, '{}'::jsonb) RETURNING id`,
      [`${P}Barangay clearance`]
    )).rows[0];
    const edited = await app.call(w.director, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Barangay clearance (new)`, sort_order: 971, is_active: true });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const settings = await app.call(w.director, "PUT", `/api/coordinator/requirements/${everyone.id}/deliverable`, { due_rule: "week:2" });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    const retired = await app.call(w.director, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Barangay clearance (new)`, sort_order: 971, is_active: false });
    assert.equal(retired.status, 200, JSON.stringify(retired.body));
    // The trainees it was asked of are told, as when a coordinator retires one.
    assert.ok(app.notified.some((note) => note.title === "Document requirement removed"), "who it was asked of is told it is removed");
  } finally {
    await app.close();
  }
});

test("with an active Director, the Director revises the FM-13 form: saved under the Director's id, and the audit names the Director", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.directorActive(w.director.id);
    const read = await app.call(w.director, "GET", "/api/evaluation-form");
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.can_edit, true, "the Director is told they can edit the form");

    const saved = await app.call(w.director, "PUT", "/api/coordinator/evaluation-form", await formBody(app, w.director));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const form = (await app.db.query(`SELECT name, created_by, is_active FROM evaluation_forms WHERE id = $1`, [saved.body.form.id])).rows[0];
    assert.deepEqual(form, { name: `${P}FM-13 revised`, created_by: w.director.id, is_active: true });
    const audit = await app.auditRow("evaluation_form.save", saved.body.form.id);
    assert.deepEqual(audit && { role: audit.actor_role, id: audit.actor_id }, { role: "director", id: w.director.id });
  } finally {
    await app.close();
  }
});

test("with an active Director, a campus coordinator may not change the shared records (as before)", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.directorActive(w.director.id);
    const everyone = (await app.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 972, FALSE, '{}'::jsonb) RETURNING id`,
      [`${P}Asked of everyone`]
    )).rows[0];
    const edit = await app.call(w.campus, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Taken over`, sort_order: 972 });
    assert.equal(edit.status, 403, JSON.stringify(edit.body));
    assert.equal((await app.call(w.campus, "PUT", `/api/coordinator/requirements/${everyone.id}/deliverable`, {})).status, 403);
    assert.equal((await app.call(w.campus, "GET", "/api/evaluation-form")).body.can_edit, false);
    const form = await app.call(w.campus, "PUT", "/api/coordinator/evaluation-form", await formBody(app, w.campus));
    assert.equal(form.status, 403);
    assert.equal(form.body.code, "FORM_IS_SHARED");
    assert.match(form.body.message, /OJT Director/);
    // Their new requirement is asked of their own programs, never of every program.
    const added = await app.call(w.campus, "POST", "/api/coordinator/requirements", { name: `${P}Campus only`, sort_order: 973 });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const row = (await app.db.query(`SELECT applies_to FROM ojt_requirements WHERE id = $1`, [added.body.requirement.id])).rows[0];
    assert.ok(!everyProgram(row.applies_to), "a campus coordinator's requirement is not asked of every program");
  } finally {
    await app.close();
  }
});

test("with no system-scope account active, the office coordinator still changes the shared records (as before)", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.noSystemAccount();
    const everyone = (await app.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 974, FALSE, '{}'::jsonb) RETURNING id`,
      [`${P}Office fallback`]
    )).rows[0];
    const edit = await app.call(w.campus, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Office fallback (edited)`, sort_order: 974, is_active: false });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal((await app.call(w.campus, "GET", "/api/evaluation-form")).body.can_edit, true);
    const form = await app.call(w.campus, "PUT", "/api/coordinator/evaluation-form", await formBody(app, w.campus));
    assert.equal(form.status, 200, JSON.stringify(form.body));
  } finally {
    await app.close();
  }
});

test("the IT administrator never changes the shared records, even when active", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.noSystemAccount();
    await app.activate("system_admins", "admin_id", w.admin.id);
    const everyone = (await app.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 975, FALSE, '{}'::jsonb) RETURNING id`,
      [`${P}Not the admin's`]
    )).rows[0];
    for (const [method, path, body] of [
      ["POST", "/api/coordinator/requirements", { name: `${P}By the admin`, sort_order: 975 }],
      ["PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}By the admin`, sort_order: 975 }],
      ["PUT", `/api/coordinator/requirements/${everyone.id}/deliverable`, {}],
      ["PUT", "/api/coordinator/evaluation-form", await formBody(app, w.campus)],
    ]) {
      const answer = await app.call(w.admin, method, path, body);
      assert.equal(answer.status, 403, `${method} ${path} answered the admin ${answer.status}`);
    }
  } finally {
    await app.close();
  }
});

test("an active Director whose system grant is revoked is refused on every write route and cannot edit the form", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.directorActive(w.director.id);
    await app.db.query(
      `UPDATE role_grants SET revoked_at = NOW(), revoked_by = 'shared-records.test (rolled back)' WHERE account_kind = 'director' AND account_id = $1 AND revoked_at IS NULL`,
      [w.director.id]
    );
    const everyone = (await app.db.query(
      `INSERT INTO ojt_requirements (name, sort_order, is_active, applies_to) VALUES ($1, 977, FALSE, '{}'::jsonb) RETURNING id`,
      [`${P}Grantless Director`]
    )).rows[0];
    // No grant is the empty scope: nothing to ask a new requirement of (403), no requirement found (404), no form edit (403).
    const added = await app.call(w.director, "POST", "/api/coordinator/requirements", { name: `${P}By a grantless Director`, sort_order: 977 });
    assert.equal(added.status, 403, JSON.stringify(added.body));
    const edited = await app.call(w.director, "PUT", `/api/coordinator/requirements/${everyone.id}`, { name: `${P}Taken`, sort_order: 977 });
    assert.equal(edited.status, 404, JSON.stringify(edited.body));
    const deliverable = await app.call(w.director, "PUT", `/api/coordinator/requirements/${everyone.id}/deliverable`, {});
    assert.equal(deliverable.status, 404, JSON.stringify(deliverable.body));
    assert.equal((await app.call(w.director, "GET", "/api/evaluation-form")).body.can_edit, false);
    const form = await app.call(w.director, "PUT", "/api/coordinator/evaluation-form", await formBody(app, w.campus));
    assert.equal(form.status, 403, JSON.stringify(form.body));
    assert.equal(form.body.code, "FORM_IS_SHARED");
    assert.match(form.body.message, /IT administrator/);
    assert.doesNotMatch(form.body.message, /OJT Director/);
  } finally {
    await app.close();
  }
});

test("an inactive Director changes nothing", async () => {
  const w = await world();
  const app = await isolated();
  try {
    await app.noSystemAccount();
    const answer = await app.call(w.director, "POST", "/api/coordinator/requirements", { name: `${P}By an inactive Director`, sort_order: 976 });
    assert.equal(answer.status, 403);
  } finally {
    await app.close();
  }
});
