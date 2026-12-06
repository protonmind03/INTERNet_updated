import { expect, test } from "@playwright/test";
import { api, apiSession, expectAccessible, signIn } from "./helpers";

/*
| Deployments (Plan B Task 8, PR-042): a trainee placed at a company is in its
| "Unassigned" department until the coordinator records the real one. On the
| clearance board, clearing such a trainee asks for the department, and
| clearing records it and marks them deployed. Everything here is made up
| for the test: the trainee is deactivated and the company marked inactive
| at the end.
*/

const stamp = Date.now().toString(36);
const companyName = `Made Up Placement Co ${stamp}`;
const studentId = `MADEUP-DEP-${stamp}`.toUpperCase();
const studentName = `Made Up Placed Trainee ${stamp}`;
let companyId = 0;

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
});

test.afterAll(async () => {
  const coordinator = await apiSession("coordinator");
  await api(coordinator.token, "PATCH", `/api/coordinator/students/${studentId}/status`, { is_active: false });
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
