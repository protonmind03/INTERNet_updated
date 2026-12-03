// Plan B Task 7: branches and departments (migration 097).
//
// The backfill runs on a database of its own (migrate to 096, put companies
// and supervisors in, migrate 097), never the shared one. The rest uses
// fixture-owned data only (fixtures/org.cjs, B-FX-): the AC companies A and B
// and their supervisors, the Lingayen company, the AC coordinator and the
// seeded Lingayen coordinator.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Client } = require("pg");
const { jsonRequest, login, authHeaders, coordinatorEmail, coordinatorPassword } = require("./helpers.cjs");
const { buildOrgFixture, PREFIX } = require("./fixtures/org.cjs");

const backendDir = path.join(__dirname, "..");
const realMigrations = path.join(backendDir, "migrations");
const adminUrl = new URL(process.env.DATABASE_PUBLIC_URL);
adminUrl.pathname = "/postgres";

async function run(url, text, params = []) {
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}
const sql = (text, params = []) => run(new URL(process.env.DATABASE_PUBLIC_URL), text, params);

function call(token, method, route, body) {
  const headers = authHeaders(token);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return jsonRequest(route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

test("backfill turns free-text departments into rows", async () => {
  const dbName = `internet_ojt_departments_${process.pid}`;
  const testUrl = new URL(process.env.DATABASE_PUBLIC_URL);
  testUrl.pathname = `/${dbName}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "departments-"));
  fs.mkdirSync(path.join(dir, "down"));
  const migrate = (upTo) => {
    for (const file of fs.readdirSync(realMigrations)) {
      if (/^\d+_.+\.sql$/.test(file) && Number(file.slice(0, 3)) <= upTo && !fs.existsSync(path.join(dir, file))) {
        fs.copyFileSync(path.join(realMigrations, file), path.join(dir, file));
      }
    }
    const result = spawnSync("npm run -s db:migrate", {
      cwd: backendDir,
      env: { ...process.env, DATABASE_PUBLIC_URL: testUrl.toString(), MIGRATIONS_DIR: dir },
      shell: true,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await run(adminUrl, `CREATE DATABASE "${dbName}"`);
  try {
    migrate(96);
    await run(
      testUrl,
      `INSERT INTO companies (name) VALUES ('Dept Co X'), ('Dept Co Y'), ('Dept Co Empty');
       INSERT INTO supervisors (supervisor_id, email, password, name, company, department) VALUES
         ('D-1', 'd1@x.test', 'x', 'One',   'Dept Co X', 'IT'),
         ('D-2', 'd2@x.test', 'x', 'Two',   'Dept Co X', 'IT'),
         ('D-3', 'd3@x.test', 'x', 'Three', 'Dept Co X', '  it  '),
         ('D-4', 'd4@x.test', 'x', 'Four',  'Dept Co X', 'Accounting'),
         ('D-5', 'd5@x.test', 'x', 'Five',  'Dept Co X', '   '),
         ('D-6', 'd6@x.test', 'x', 'Six',   'Dept Co X', NULL),
         ('D-7', 'd7@x.test', 'x', 'Seven', 'Dept Co X', 'Human   Resources'),
         ('D-8', 'd8@x.test', 'x', 'Eight', 'Dept Co X', 'human resources'),
         ('D-9', 'd9@x.test', 'x', 'Nine',  'Dept Co X', 'UNASSIGNED'),
         ('D-10', 'd10@x.test', 'x', 'Ten',  'Dept Co Y', 'IT'),
         ('D-11', 'd11@x.test', 'x', 'Eleven', 'No Such Company', 'Ghost Office')`
    );
    migrate(97);

    const names = async (company) =>
      (await run(testUrl, `SELECT d.name FROM departments d JOIN companies c ON c.id = d.company_id WHERE c.name = $1 ORDER BY d.name`, [company])).map((r) => r.name);
    // One row per distinct trimmed, case-folded name; the most used spelling is kept
    // ("IT" twice beats "it" once; "Human Resources" and "human resources" tie, the first alphabetically wins);
    // "UNASSIGNED" is the company's Unassigned row, not a second one.
    assert.deepEqual(await names("Dept Co X"), ["Accounting", "Human Resources", "IT", "Unassigned"]);
    assert.deepEqual(await names("Dept Co Y"), ["IT", "Unassigned"]);
    assert.deepEqual(await names("Dept Co Empty"), ["Unassigned"], "every company has an Unassigned department");

    const placed = Object.fromEntries(
      (
        await run(
          testUrl,
          `SELECT p.supervisor_id, d.name, d.company_id = p.company_id AS own, p.department_id, supervisor_department_name(p) AS shown
           FROM supervisors p LEFT JOIN departments d ON d.id = p.department_id`
        )
      ).map((r) => [r.supervisor_id, r])
    );
    for (const id of ["D-1", "D-2", "D-3"]) assert.equal(placed[id].name, "IT", `${id} is in IT`);
    assert.equal(placed["D-4"].name, "Accounting");
    assert.equal(placed["D-5"].name, "Unassigned", "blank text is Unassigned");
    assert.equal(placed["D-6"].name, "Unassigned", "no text is Unassigned");
    assert.equal(placed["D-7"].name, "Human Resources");
    assert.equal(placed["D-8"].department_id, placed["D-7"].department_id, "case and spacing variants share one department");
    assert.equal(placed["D-9"].name, "Unassigned");
    assert.equal(placed["D-10"].name, "IT");
    assert.notEqual(placed["D-10"].department_id, placed["D-1"].department_id, "the same name in another company is another department");
    for (const id of ["D-1", "D-4", "D-10"]) assert.equal(placed[id].own, true);
    // What was read from `department` is read the same way after: the name, nothing for Unassigned.
    assert.equal(placed["D-1"].shown, "IT");
    assert.equal(placed["D-5"].shown, null);
    // No company, no department: nothing to point at, and the old text still answers.
    assert.equal(placed["D-11"].department_id, null);
    assert.equal(placed["D-11"].shown, "Ghost Office");

    const columns = (await run(testUrl, `SELECT column_name FROM information_schema.columns WHERE table_name = 'supervisors' AND column_name IN ('department', 'legacy_department')`)).map((r) => r.column_name);
    assert.deepEqual(columns, ["legacy_department"], "the free text is kept, renamed");
    const [kept] = await run(testUrl, `SELECT legacy_department FROM supervisors WHERE supervisor_id = 'D-3'`);
    assert.equal(kept.legacy_department, "  it  ", "the legacy text is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await run(adminUrl, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  }
});

// Built once: every build puts the shared fixture's grants back, and scope.test.cjs runs beside this file.
let fixture;
const fixtureOnce = () => (fixture ??= buildOrgFixture());

async function cleanUp(fx) {
  const ids = [fx.companies.a.id, fx.companies.b.id, fx.companies.ln.id];
  await sql(`UPDATE supervisors SET department_id = NULL, branch_id = NULL WHERE company_id = ANY($1::int[])`, [ids]).catch(() => {});
  await sql(`DELETE FROM departments WHERE company_id = ANY($1::int[]) AND NOT is_unassigned`, [ids]);
  await sql(`DELETE FROM branches WHERE company_id = ANY($1::int[])`, [ids]);
  // The trigger puts them back to Unassigned on any later write of their company.
  await sql(`UPDATE supervisors SET company = company WHERE company_id = ANY($1::int[])`, [ids]);
}

test("department names are unique per company and branch", async () => {
  const fx = await fixtureOnce();
  await cleanUp(fx);
  const acCoordinator = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const a = fx.companies.a.id;
  const b = fx.companies.b.id;
  const base = `/api/coordinator/companies/${a}`;
  try {
    const first = await call(acCoordinator.token, "POST", `${base}/departments`, { name: `${PREFIX}Dept IT` });
    assert.equal(first.response.status, 201, JSON.stringify(first.body));
    // No branch is one bucket, the main office: the same name, in any case or with stray spaces, is taken.
    for (const name of [`${PREFIX}Dept IT`, `${PREFIX.toLowerCase()}dept it`, `  ${PREFIX}Dept   IT `]) {
      const again = await call(acCoordinator.token, "POST", `${base}/departments`, { name });
      assert.equal(again.response.status, 409, `"${name}" is taken: ${JSON.stringify(again.body)}`);
    }
    // The database says so too, not only the route (NULL branch does not slip past).
    await assert.rejects(sql(`INSERT INTO departments (company_id, name) VALUES ($1, $2)`, [a, `${PREFIX}DEPT it`]), { code: "23505" });
    // Another company may use the name.
    const other = await call(acCoordinator.token, "POST", `/api/coordinator/companies/${b}/departments`, { name: `${PREFIX}Dept IT` });
    assert.equal(other.response.status, 201, JSON.stringify(other.body));

    // A branch has its own namespace.
    const branch = await call(acCoordinator.token, "POST", `${base}/branches`, { name: `${PREFIX}Branch North`, municipality: "Alaminos", province: "Pangasinan" });
    assert.equal(branch.response.status, 201, JSON.stringify(branch.body));
    const duplicateBranch = await call(acCoordinator.token, "POST", `${base}/branches`, { name: ` ${PREFIX}branch north` });
    assert.equal(duplicateBranch.response.status, 409);
    const inBranch = await call(acCoordinator.token, "POST", `${base}/departments`, { name: `${PREFIX}Dept IT`, branch_id: branch.body.branch.id });
    assert.equal(inBranch.response.status, 201, JSON.stringify(inBranch.body));
    const inBranchAgain = await call(acCoordinator.token, "POST", `${base}/departments`, { name: `${PREFIX}DEPT IT`, branch_id: branch.body.branch.id });
    assert.equal(inBranchAgain.response.status, 409);

    // A branch of another company is refused; the database refuses it as well.
    const otherBranch = await call(acCoordinator.token, "POST", `/api/coordinator/companies/${b}/branches`, { name: `${PREFIX}Branch South` });
    assert.equal(otherBranch.response.status, 201);
    const wrongBranch = await call(acCoordinator.token, "POST", `${base}/departments`, { name: `${PREFIX}Dept Wrong`, branch_id: otherBranch.body.branch.id });
    assert.equal(wrongBranch.response.status, 400);
    await assert.rejects(sql(`INSERT INTO departments (company_id, name, branch_id) VALUES ($1, 'x', $2)`, [a, otherBranch.body.branch.id]), { code: "23503" });

    // Renaming into a taken name is refused.
    const second = await call(acCoordinator.token, "POST", `${base}/departments`, { name: `${PREFIX}Dept HR` });
    const rename = await call(acCoordinator.token, "PUT", `${base}/departments/${second.body.department.id}`, { name: `${PREFIX}dept it` });
    assert.equal(rename.response.status, 409);
    const renamed = await call(acCoordinator.token, "PUT", `${base}/departments/${second.body.department.id}`, { name: `${PREFIX}Dept People`, slots: 3 });
    assert.equal(renamed.response.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual([renamed.body.department.name, renamed.body.department.slots], [`${PREFIX}Dept People`, 3]);

    // "Unassigned": every company has one; it cannot be made, renamed, moved or deleted.
    const list = await call(acCoordinator.token, "GET", `${base}/departments`);
    const unassigned = list.body.departments.find((d) => d.is_unassigned);
    assert.equal(unassigned.name, "Unassigned");
    assert.equal(list.body.departments.filter((d) => d.is_unassigned).length, 1);
    const makeOne = await call(acCoordinator.token, "POST", `${base}/departments`, { name: "unassigned" });
    assert.equal(makeOne.response.status, 400);
    const renameOne = await call(acCoordinator.token, "PUT", `${base}/departments/${unassigned.id}`, { name: "Somewhere" });
    assert.equal(renameOne.response.status, 400);
    await assert.rejects(sql(`UPDATE departments SET name = 'Somewhere' WHERE id = $1`, [unassigned.id]), /cannot be changed/);
    await assert.rejects(sql(`DELETE FROM departments WHERE id = $1`, [unassigned.id]), /cannot be deleted/);
  } finally {
    await cleanUp(fx);
  }
});

test("a supervisor can be placed in a department of their own company only", async () => {
  const fx = await fixtureOnce();
  await cleanUp(fx);
  const acCoordinator = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const a1 = fx.supervisors.a1;
  const made = [];
  try {
    const deptA = (await call(acCoordinator.token, "POST", `/api/coordinator/companies/${fx.companies.a.id}/departments`, { name: `${PREFIX}Dept Ops` })).body.department;
    const deptB = (await call(acCoordinator.token, "POST", `/api/coordinator/companies/${fx.companies.b.id}/departments`, { name: `${PREFIX}Dept Ops` })).body.department;
    const read = async () => (await sql(`SELECT department_id, supervisor_department_name(supervisors) AS shown FROM supervisors WHERE supervisor_id = $1`, [a1.id]))[0];

    // The coordinator edits a supervisor.
    const foreign = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${a1.id}`, { department_id: deptB.id });
    assert.equal(foreign.response.status, 400, JSON.stringify(foreign.body));
    const own = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${a1.id}`, { department_id: deptA.id });
    assert.equal(own.response.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.supervisor.department, `${PREFIX}Dept Ops`, "the name comes back under the key the screens read");
    assert.equal((await read()).department_id, deptA.id);

    // Free text from an old client: matched to the company's own department by name, case aside; else Unassigned. Never a new department.
    const matched = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${a1.id}`, { department: `${PREFIX.toLowerCase()}dept ops` });
    assert.equal(matched.response.status, 200);
    assert.equal((await read()).department_id, deptA.id);
    const before = (await sql(`SELECT COUNT(*)::int AS n FROM departments WHERE company_id = $1`, [fx.companies.a.id]))[0].n;
    const unknown = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${a1.id}`, { department: "Nowhere Near" });
    assert.equal(unknown.response.status, 200);
    assert.equal((await read()).shown, null, "Unassigned reads as no department");
    assert.equal((await sql(`SELECT is_unassigned FROM departments WHERE id = $1`, [(await read()).department_id]))[0].is_unassigned, true);
    assert.equal((await sql(`SELECT COUNT(*)::int AS n FROM departments WHERE company_id = $1`, [fx.companies.a.id]))[0].n, before, "no department was made");

    // The supervisor edits their own profile, both ways it can be written.
    const supervisor = await login("supervisor", a1.email, a1.password);
    const me = await call(supervisor.token, "PUT", `/api/me/profile`, { department_id: deptB.id });
    assert.equal(me.response.status, 400, JSON.stringify(me.body));
    const mine = await call(supervisor.token, "PUT", `/api/me/profile`, { department_id: deptA.id });
    assert.equal(mine.response.status, 200, JSON.stringify(mine.body));
    assert.equal(mine.body.details.department, `${PREFIX}Dept Ops`);
    assert.equal(mine.body.details.department_id, deptA.id);
    const profile = await call(supervisor.token, "PUT", `/api/supervisors/${a1.id}/profile`, { name: `${PREFIX}${a1.id}`, email: a1.email, department_id: deptB.id });
    assert.equal(profile.response.status, 400);
    const profileOwn = await call(supervisor.token, "PUT", `/api/supervisors/${a1.id}/profile`, { name: `${PREFIX}${a1.id}`, email: a1.email, department: `${PREFIX}Dept Ops` });
    assert.equal(profileOwn.response.status, 200, JSON.stringify(profileOwn.body));
    assert.equal(profileOwn.body.supervisor.department, `${PREFIX}Dept Ops`);
    // Saving the profile without a department keeps the one they have.
    const kept = await call(supervisor.token, "PUT", `/api/supervisors/${a1.id}/profile`, { name: `${PREFIX}${a1.id}`, email: a1.email });
    assert.equal(kept.response.status, 200);
    assert.equal((await read()).department_id, deptA.id);
    // The student's "your supervisor" read and the sign-in answer still say the name.
    const signedIn = await login("supervisor", a1.email, a1.password);
    assert.equal(signedIn.supervisor.department, `${PREFIX}Dept Ops`);

    // Creating a supervisor, and importing one: the department is matched in the company named.
    const stamp = Date.now();
    const created = await call(acCoordinator.token, "POST", "/api/coordinator/supervisors", {
      supervisor_id: `${PREFIX}SUP-NEW-${stamp}`, email: `b-fx-new-${stamp}@internet.test`, password: "StartingPass123!", name: `${PREFIX}New`,
      company: fx.companies.a.name, department: `${PREFIX}DEPT OPS`,
    });
    made.push(`${PREFIX}SUP-NEW-${stamp}`);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.supervisor.department_id, deptA.id);
    const foreignCreate = await call(acCoordinator.token, "POST", "/api/coordinator/supervisors", {
      supervisor_id: `${PREFIX}SUP-NEW2-${stamp}`, email: `b-fx-new2-${stamp}@internet.test`, password: "StartingPass123!", name: `${PREFIX}New2`,
      company: fx.companies.a.name, department_id: deptB.id,
    });
    made.push(`${PREFIX}SUP-NEW2-${stamp}`);
    assert.equal(foreignCreate.response.status, 400);

    // Whatever else writes the row: a department of another company is put back to Unassigned.
    await sql(`UPDATE supervisors SET department_id = $2 WHERE supervisor_id = $1`, [a1.id, deptB.id]);
    const row = (await sql(`SELECT d.company_id, d.is_unassigned FROM supervisors p JOIN departments d ON d.id = p.department_id WHERE p.supervisor_id = $1`, [a1.id]))[0];
    assert.deepEqual([row.company_id, row.is_unassigned], [fx.companies.a.id, true]);
  } finally {
    if (made.length) await sql(`DELETE FROM supervisors WHERE supervisor_id = ANY($1::text[])`, [made]);
    await cleanUp(fx);
  }
});

test("a coordinator cannot list or edit the departments of a company outside the scope", async () => {
  const fx = await fixtureOnce();
  await cleanUp(fx);
  const acCoordinator = await login("coordinator", fx.acCoordinator.email, fx.acCoordinator.password);
  const lnCoordinator = await login("coordinator", coordinatorEmail, coordinatorPassword);
  const lnCompany = fx.companies.ln.id;
  const acCompany = fx.companies.a.id;
  const MISSING = 2147483000;
  try {
    // The Lingayen company, from the Lingayen coordinator: in scope.
    const mineList = await call(lnCoordinator.token, "GET", `/api/coordinator/companies/${lnCompany}/departments`);
    assert.equal(mineList.response.status, 200, JSON.stringify(mineList.body));
    assert.deepEqual(mineList.body.departments.map((d) => d.name), ["Unassigned"]);
    const made = await call(lnCoordinator.token, "POST", `/api/coordinator/companies/${lnCompany}/departments`, { name: `${PREFIX}Dept LN` });
    assert.equal(made.response.status, 201, JSON.stringify(made.body));

    const outsideAndMissing = async (token, outside, build) => {
      const out = await build(token, outside);
      const missing = await build(token, MISSING);
      assert.equal(out.response.status, 404, JSON.stringify(out.body));
      assert.equal(missing.response.status, 404);
      assert.deepEqual(out.body, missing.body, "outside the scope reads exactly as a company that does not exist");
    };
    // The AC coordinator on the Lingayen company, and the Lingayen coordinator on an AC one.
    for (const [token, outside] of [[acCoordinator.token, lnCompany], [lnCoordinator.token, acCompany]]) {
      await outsideAndMissing(token, outside, (t, id) => call(t, "GET", `/api/coordinator/companies/${id}/departments`));
      await outsideAndMissing(token, outside, (t, id) => call(t, "POST", `/api/coordinator/companies/${id}/departments`, { name: `${PREFIX}Dept Sneaky` }));
      await outsideAndMissing(token, outside, (t, id) => call(t, "PUT", `/api/coordinator/companies/${id}/departments/${made.body.department.id}`, { name: `${PREFIX}Dept Renamed` }));
      await outsideAndMissing(token, outside, (t, id) => call(t, "GET", `/api/coordinator/companies/${id}/branches`));
      await outsideAndMissing(token, outside, (t, id) => call(t, "POST", `/api/coordinator/companies/${id}/branches`, { name: `${PREFIX}Branch Sneaky` }));
    }
    // Nothing was written, and the department kept its name.
    const rows = await sql(`SELECT name FROM departments WHERE company_id = ANY($1::int[]) AND NOT is_unassigned ORDER BY name`, [[lnCompany, acCompany]]);
    assert.deepEqual(rows.map((r) => r.name), [`${PREFIX}Dept LN`]);
    assert.equal((await sql(`SELECT COUNT(*)::int AS n FROM branches WHERE company_id = ANY($1::int[])`, [[lnCompany, acCompany]]))[0].n, 0);
    // A department of the other company is not reachable through one's own company's path either.
    const cross = await call(lnCoordinator.token, "PUT", `/api/coordinator/companies/${lnCompany}/departments/${(await sql(`SELECT id FROM departments WHERE company_id = $1 AND is_unassigned`, [acCompany]))[0].id}`, { slots: 4 });
    assert.equal(cross.response.status, 404);
  } finally {
    await cleanUp(fx);
  }
});

test("a typed department is kept as holding text while the supervisor has no company", async () => {
  const fx = await fixtureOnce();
  // A supervisor with no company is in nobody's campus: the Lingayen coordinator (campus grant, seeded) edits them.
  const acCoordinator = await login("coordinator", coordinatorEmail, coordinatorPassword);
  const stamp = Date.now();
  const id = `${PREFIX}SUP-HOLD-${stamp}`;
  const email = `b-fx-hold-${stamp}@internet.test`;
  const read = async () => (await sql(`SELECT department_id, legacy_department, supervisor_department_name(supervisors) AS shown FROM supervisors WHERE supervisor_id = $1`, [id]))[0];
  try {
    const created = await call(acCoordinator.token, "POST", "/api/coordinator/supervisors", {
      supervisor_id: id, email, password: "StartingPass123!", name: `${PREFIX}Hold`, company: `${PREFIX}No Such Company ${stamp}`, department: "Accounts",
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.supervisor.department, "Accounts", "the name still comes back under the key the screens read");
    assert.deepEqual(await read(), { department_id: null, legacy_department: "Accounts", shown: "Accounts" });
    // Edited with the same kind of write: still no company, so the text is replaced.
    const edited = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${id}`, { department: "Payroll" });
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.equal((await read()).shown, "Payroll");
    // The supervisor's own profile, both routes.
    const self = await login("supervisor", email, "StartingPass123!");
    const own = await call(self.token, "PUT", `/api/me/profile`, { department: "Cashier" });
    assert.equal(own.response.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.details.department, "Cashier");
    const profile = await call(self.token, "PUT", `/api/supervisors/${id}/profile`, { name: `${PREFIX}Hold`, email, department: "Records" });
    assert.equal(profile.response.status, 200, JSON.stringify(profile.body));
    assert.equal((await read()).shown, "Records");
    // It cannot be written by naming the column.
    const direct = await call(self.token, "PUT", `/api/me/profile`, { legacy_department: "Sneaky" });
    assert.equal(direct.response.status, 400);
    // Once the company exists, a department is placed in it and the text stays untouched.
    await sql(`UPDATE supervisors SET company = $2 WHERE supervisor_id = $1`, [id, fx.companies.ln.name]);
    await sql(`UPDATE supervisors SET company_id = $2 WHERE supervisor_id = $1`, [id, fx.companies.ln.id]);
    const placed = await call(acCoordinator.token, "PUT", `/api/coordinator/supervisors/${id}`, { department: "Whatever" });
    assert.equal(placed.response.status, 200, JSON.stringify(placed.body));
    const after = await read();
    assert.notEqual(after.department_id, null);
    assert.equal(after.legacy_department, "Records");
    assert.equal(after.shown, null, "Unassigned reads as no department");
  } finally {
    await sql(`DELETE FROM supervisors WHERE supervisor_id = $1`, [id]);
  }
});
