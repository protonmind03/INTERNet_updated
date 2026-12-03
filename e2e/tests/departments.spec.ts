import { expect, test } from "@playwright/test";
import { api, apiSession, signIn, expectAccessible } from "./helpers";

/*
| Branches and departments (Plan B Task 7): the coordinator adds a department
| on a made-up company's record, renames it, and sees that a name already
| taken is refused. The company is marked inactive at the end.
*/

const stamp = Date.now().toString(36);
const companyName = `Made Up Departments Co ${stamp}`;
let companyId = 0;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const coordinator = await apiSession("coordinator");
  const made = await api<{ company: { id: number } }>(coordinator.token, "POST", "/api/coordinator/company-records", { name: companyName, hte_type: "private", slots: 2 });
  expect(made.status).toBe(201);
  companyId = made.body.company.id;
});

test.afterAll(async () => {
  const coordinator = await apiSession("coordinator");
  await api(coordinator.token, "PATCH", `/api/coordinator/company-records/${companyId}/status`, { is_active: false });
});

test("a coordinator adds and renames a department on the company's record", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "coordinator");
  await page.goto(`/coordinator/companies/${companyId}`);
  await expect(page.getByRole("heading", { name: "Departments and branches" })).toBeVisible();
  await expect(page.getByText("No departments yet")).toBeVisible();

  await page.getByLabel("New department", { exact: true }).fill("Information Technology");
  await page.getByRole("button", { name: "Add department" }).click();
  await expect(page.getByText("Department added.")).toBeVisible();
  const list = page.getByRole("list", { name: "Departments" });
  await expect(list.getByText("Information Technology", { exact: true })).toBeVisible();
  await expect(list.getByText("Unassigned", { exact: true })).toBeVisible();

  // The same name again, in another case, is refused and says so.
  await page.getByLabel("New department", { exact: true }).fill("information technology");
  await page.getByRole("button", { name: "Add department" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "already has a department of that name" })).toBeVisible();

  await page.getByRole("button", { name: "Edit Information Technology" }).click();
  await page.getByLabel("Name", { exact: true }).fill("IT Services");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(list.getByText("IT Services", { exact: true })).toBeVisible();

  await expectAccessible(page, "the company's departments");
});
