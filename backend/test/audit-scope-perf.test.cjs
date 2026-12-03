// Plan B Task 2: the scoped audit page stays fast. 5,000 entries about
// attendance logs, documents, uploads and students are put in. What decides
// it is the plan: each entry finds its student through an index, never by
// scanning attendance, documents or students once per entry (checked on
// EXPLAIN (ANALYZE, FORMAT JSON)). The clock only guards against a gross
// regression: the best of three warm calls under 2,000 ms. Other test files
// run beside this one and load the same machine, so a tight wall-clock limit
// here failed on load, not on the query (Plan B Task 3, fix round 2).
const assert = require("node:assert/strict");
const test = require("node:test");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

const ENTRIES = 5000;

test("the scoped audit page answers 5,000 entries through indexes, never a scan per entry", async (t) => {
  const fx = await buildOrgFixture();
  const stamp = Date.now().toString(36);
  const actor = `${PREFIX}PERF-${stamp}`.toUpperCase();
  const db = new Client({ connectionString: process.env.DATABASE_PUBLIC_URL });
  await db.connect();
  const trainees = [fx.trainees.it, fx.trainees.ab];
  try {
    // 2,000 attendance logs and 1,000 documents, half in scope (IT), half not (AB).
    await db.query(
      `INSERT INTO attendance (student_id, date, time_in, status, image_url)
       SELECT ($1::text[])[1 + g % 2], DATE '1990-01-01' + g, TIMESTAMP '1990-01-01 08:00' + make_interval(days => g), 'Verified',
              '/uploads/perf-' || $2 || '-' || g || '.jpg'
       FROM generate_series(1, 2000) g`,
      [trainees, stamp]
    );
    await db.query(
      `INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes)
       SELECT ($1::text[])[1 + g % 2], 'B-FX perf', 'perf.pdf', '/uploads/perf-doc-' || $2 || '-' || g || '.pdf', 'application/pdf', 1
       FROM generate_series(1, 1000) g`,
      [trainees, stamp]
    );
    // 5,000 entries: 2,000 about the logs, 1,000 about the documents, 1,000 uploads, 1,000 students.
    await db.query(
      `INSERT INTO audit_log (actor_role, actor_id, action, entity_type, entity_id, details)
       SELECT 'supervisor', $1, 'attendance.approve', 'attendance', a.id::text, '{}'::jsonb
       FROM attendance a WHERE a.image_url LIKE '/uploads/perf-' || $2 || '-%'
       UNION ALL
       SELECT 'supervisor', $1, 'document.approve', 'document', d.id::text, '{}'::jsonb
       FROM documents d WHERE d.file_path LIKE '/uploads/perf-doc-' || $2 || '-%'
       UNION ALL
       SELECT 'coordinator', $1, 'document.view', 'upload', substr(a.image_url, 10), '{}'::jsonb
       FROM attendance a WHERE a.image_url LIKE '/uploads/perf-' || $2 || '-%' AND a.id % 2 = 0
       UNION ALL
       SELECT 'coordinator', $1, 'student.view', 'student', ($3::text[])[1 + g % 2], '{}'::jsonb
       FROM generate_series(1, 1000) g`,
      [actor, stamp, trainees]
    );
    const [{ n }] = (await db.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE actor_id = $1`, [actor])).rows;
    assert.equal(n, ENTRIES);
    await db.query("ANALYZE audit_log; ANALYZE attendance; ANALYZE documents; ANALYZE students");

    const account = fx.coordinators.program;
    const { token } = await login("coordinator", account.email, account.password);
    const page = async () => {
      const started = process.hrtime.bigint();
      const answer = await jsonRequest(`/api/coordinator/audit?limit=50`, { headers: authHeaders(token) });
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.equal(answer.response.status, 200, JSON.stringify(answer.body));
      return { ms, body: answer.body };
    };
    const first = await page();
    const warm = [await page(), await page(), await page()];
    const best = Math.min(...warm.map((call) => call.ms));
    const second = warm[0];
    t.diagnostic(
      `first page + count: ${first.ms.toFixed(1)} ms cold; warm ${warm.map((call) => call.ms.toFixed(1)).join(", ")} ms; total ${second.body.total}`
    );
    assert.ok(second.body.entries.every((row) => row.actor_id !== actor || String(row.entity_id) !== fx.trainees.ab), "nothing about AB");

    // The same query the route runs, explained.
    require("tsx/cjs");
    const { resolveScope } = require("../src/auth/scope.ts");
    const { auditVisibilitySql } = require("../src/services/auditScope.ts");
    const scope = await resolveScope(db, { role: "coordinator", id: account.id });
    const visible = auditVisibilitySql({ role: "coordinator", id: account.id, scope }, 0);
    const from = `FROM audit_log a
      LEFT JOIN students st ON a.actor_role = 'student' AND st.student_id::text = a.actor_id
      LEFT JOIN supervisors sup ON a.actor_role = 'supervisor' AND sup.supervisor_id::text = a.actor_id
      LEFT JOIN coordinators co ON a.actor_role = 'coordinator' AND co.coordinator_id::text = a.actor_id
      LEFT JOIN directors dir ON a.actor_role = 'director' AND dir.director_id = a.actor_id
      LEFT JOIN system_admins adm ON a.actor_role = 'admin' AND adm.admin_id = a.actor_id
      WHERE TRUE ${visible.sql}`;
    // Every node of a plan, with the table, the index and how often it ran.
    const nodesOf = (plan) => {
      const found = [];
      const walk = (node) => {
        found.push({
          type: node["Node Type"],
          table: node["Relation Name"],
          index: node["Index Name"],
          loops: Number(node["Actual Loops"] ?? 0),
        });
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(plan.Plan);
      return found;
    };
    const plans = [];
    for (const sql of [
      `SELECT a.id, a.action, a.entity_type, a.entity_id ${from} ORDER BY a.created_at DESC, a.id DESC LIMIT 50`,
      `SELECT COUNT(*) ${from}`,
    ]) {
      const [plan] = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, visible.values)).rows[0]["QUERY PLAN"];
      const nodes = nodesOf(plan);
      plans.push(nodes);
      for (const node of nodes) t.diagnostic(`${node.type}${node.table ? ` on ${node.table}` : ""}${node.index ? ` using ${node.index}` : ""}, loops=${node.loops}`);
    }
    assert.ok(best < 2000, `best of three warm calls: ${best} ms`);
    const LOOKED_UP = /^(attendance|documents|students|attendance_appeals|absences|journals|tasks|complaints|site_visits|message_threads)$/;
    for (const nodes of plans) {
      // A sequential scan of a looked-up table is allowed only once per query
      // (the in-scope students, hashed), never once per audit entry.
      for (const node of nodes.filter((each) => each.type === "Seq Scan" && LOOKED_UP.test(each.table ?? ""))) {
        assert.ok(node.loops <= 1, `scanned per entry: Seq Scan on ${node.table}, loops=${node.loops}`);
      }
    }
    // The count walks every entry: each finds its record by an index.
    const byIndex = (table, index) =>
      plans[1].some((node) => /^Index (Only )?Scan$/.test(node.type) && node.table === table && node.index === index && node.loops >= 100);
    assert.ok(byIndex("attendance", "attendance_pkey"), "attendance by its key");
    assert.ok(byIndex("documents", "documents_pkey"), "documents by their key");
    assert.ok(byIndex("attendance", "idx_attendance_image_url"), "uploads by the file's index");
  } finally {
    await db.query(`DELETE FROM audit_log WHERE actor_id = $1`, [actor]);
    await db.query(`DELETE FROM documents WHERE file_path LIKE $1`, [`/uploads/perf-doc-${stamp}-%`]);
    await db.query(`DELETE FROM attendance WHERE image_url LIKE $1`, [`/uploads/perf-${stamp}-%`]);
    await db.end();
  }
});
