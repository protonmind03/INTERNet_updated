import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { api, apiSession, expectAccessible, signIn } from "./helpers";

/*
| Deployments (Plan B Task 8, PR-042): a trainee placed at a company is in its
| "Unassigned" department until the coordinator records the real one. On the
| clearance board, clearing such a trainee asks for the department, and
| clearing records it and marks them deployed; bulk clearing skips such a
| trainee and says who and why. Everything here is made up for the test: the
| trainees are deactivated and the company marked inactive at the end.
*/

const stamp = Date.now().toString(36);
const companyName = `Made Up Placement Co ${stamp}`;
const studentId = `MADEUP-DEP-${stamp}`.toUpperCase();
const studentName = `Made Up Placed Trainee ${stamp}`;
const waitingId = `MADEUP-DEPW-${stamp}`.toUpperCase();
const waitingName = `Made Up Waiting Trainee ${stamp}`;
const backend = path.resolve(__dirname, "..", "..", "backend");
let companyId = 0;

/** Approves, in the database, a made-up file for each requirement given: the trainee becomes ready. */
const approveRequirements = (studentId: string, names: string[]) =>
  execFileSync(
    process.execPath,
    [
      "-e",
      `const { Pool } = require("pg");
       const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
       const [id, ...names] = process.argv.slice(1);
       Promise.all(names.map((name, i) => pool.query(
         "INSERT INTO documents (student_id, doc_type, original_filename, file_path, mime_type, size_bytes, status) VALUES ($1, $2, 'ready.pdf', $3, 'application/pdf', 10, 'Approved')",
         [id, name, id + "-" + i + "-" + Date.now() + ".pdf"]
       ))).then(() => pool.end());`,
      studentId,
      ...names,
    ],
    { cwd: backend, env: process.env, encoding: "utf8" }
  );

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const coordinator = await apiSession("coordinator");
  const made = await api<{ company: { id: number } }>(coordinator.token, "POST", "/api/coordinator/company-records", { name: companyName, hte_type: "government", slots: 3 });
  expect(made.status).toBe(201);
  companyId = made.body.company.id;
  const desk = await api(coordinator.token, "POST", `/api/coordinator/companies/${companyId}/departments`, { name: "Records Section" });
  expect(desk.status).toBe(201);
  const student = await api(coordinator.token, "POST", "/api/coordinator/students", {
    student_id: studentId,
    email: `${studentId.toLowerCase()}@demo.invalid`,
    password: "PlacedTrainee2026!",
    name: studentName,
    company: companyName,
  });
  expect(student.status, JSON.stringify(student.body)).toBe(201);

  // A second trainee, ready in every way but still in "Unassigned".
  const waiting = await api(coordinator.token, "POST", "/api/coordinator/students", {
    student_id: waitingId,
    email: `${waitingId.toLowerCase()}@demo.invalid`,
    password: "PlacedTrainee2026!",
    name: waitingName,
    company: companyName,
  });
  expect(waiting.status, JSON.stringify(waiting.body)).toBe(201);
  expect((await api(coordinator.token, "PUT", `/api/coordinator/students/${waitingId}/eligibility`, { status: "eligible" })).status).toBe(200);
  const board = await api<{ students: { student_id: string; items: { name: string }[] }[] }>(coordinator.token, "GET", "/api/coordinator/clearance");
  const row = board.body.students.find((entry) => entry.student_id === waitingId);
  approveRequirements(waitingId, (row?.items ?? []).map((item) => item.name));
});

test.afterAll(async () => {
  const coordinator = await apiSession("coordinator");
  await api(coordinator.token, "PATCH", `/api/coordinator/students/${studentId}/status`, { is_active: false });
  await api(coordinator.token, "PATCH", `/api/coordinator/students/${waitingId}/status`, { is_active: false });
  await api(coordinator.token, "PATCH", `/api/coordinator/company-records/${companyId}/status`, { is_active: false });
});

test("clearing a trainee records their department, and they are deployed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "coordinator");
  await page.goto("/coordinator/clearance");
  await expect(page.getByRole("heading", { name: "Clearance", level: 1 })).toBeVisible();
  await page.getByLabel("Search students").fill(studentName);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: studentName, exact: true }) });
  await expect(row.getByText("Department not recorded")).toBeVisible();

  await row.getByRole("button", { name: "Clear anyway" }).click();
  const dialog = page.getByRole("dialog", { name: `Clear ${studentName} anyway?` });
  const department = dialog.getByLabel("Department");
  await expect(department.locator("option", { hasText: "Records Section" })).toHaveCount(1);
  await expect(department.locator("option", { hasText: "Unassigned" })).toHaveCount(0);
  await dialog.getByLabel("Why clear them now?").fill("Starts on Monday; papers follow this week.");

  // The department is required.
  await dialog.getByRole("button", { name: "Clear anyway" }).click();
  await expect(dialog.getByText("Choose the department where they will work.", { exact: false })).toBeVisible();
  await department.selectOption({ label: "Records Section" });
  await expectAccessible(page, "the clearance dialog with the department");
  await dialog.getByRole("button", { name: "Clear anyway" }).click();
  await expect(dialog).toBeHidden();

  await expect(row.getByText("Department: Records Section")).toBeVisible();
  await expect(row.getByText("Cleared anyway")).toBeVisible();

  // The record says deployed.
  const coordinator = await apiSession("coordinator");
  const board = await api<{ students: { student_id: string; deployment_status: string | null; department_required: boolean }[] }>(
    coordinator.token,
    "GET",
    "/api/coordinator/clearance"
  );
  const mine = board.body.students.find((entry) => entry.student_id === studentId);
  expect(mine?.deployment_status).toBe("deployed");
  expect(mine?.department_required).toBe(false);
});

test("the student form offers the company's departments", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "coordinator");
  await page.goto(`/coordinator/students?q=${encodeURIComponent(studentName)}`);
  const row = page.getByRole("row").filter({ hasText: studentName }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit student" });
  const department = dialog.getByLabel("Department");
  await expect(department).toHaveValue(/\d+/);
  await expect(department.locator("option:checked")).toHaveText("Records Section");
});

test("bulk clearing names who it skipped and why", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "coordinator");
  await page.goto("/coordinator/clearance");
  await page.getByLabel("Search students").fill(stamp);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: waitingName, exact: true }) });
  await expect(row.getByText("Department not recorded")).toBeVisible();

  // Select every ready student: the waiting trainee is one of them.
  await page.getByLabel(/Select every ready student/).check();
  await page.getByRole("button", { name: /^Clear \d+ for deployment$/ }).click();
  const result = page.getByRole("status").filter({ hasText: "record a department first" });
  await expect(result).toContainText(waitingName);
  await expectAccessible(page, "the bulk clearing result");

  // Nothing was recorded for them.
  const coordinator = await apiSession("coordinator");
  const board = await api<{ students: { student_id: string; cleared: boolean; deployment_status: string | null }[] }>(coordinator.token, "GET", "/api/coordinator/clearance");
  const mine = board.body.students.find((entry) => entry.student_id === waitingId);
  expect(mine?.cleared).toBe(false);
  expect(mine?.deployment_status).toBe("seeking");

  // From the result, one by one, with the department.
  await result.getByRole("button", { name: `Clear ${waitingName}` }).click();
  const dialog = page.getByRole("dialog", { name: `Clear ${waitingName} for deployment` });
  await expect(dialog.getByLabel("Department")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
});
