import { expect, test } from "@playwright/test";
import { api, apiSession, signIn, expectAccessible } from "./helpers";

/*
| Supervisor profiles (Plan B Task 9): the coordinator opens a made-up
| supervisor's record, sees what is missing, records the checks, verifies,
| and suspends. The supervisor's own Profile page shows the work details and
| the signature card. The made-up supervisor is deactivated at the end.
*/

const stamp = Date.now().toString(36).toUpperCase();
const supervisorId = `E2E-PRF-${stamp}`;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const coordinator = await apiSession("coordinator");
  const made = await api(coordinator.token, "POST", "/api/coordinator/supervisors", {
    supervisor_id: supervisorId,
    email: `${supervisorId.toLowerCase()}@example.test`,
    password: "Starting-Pass-123!",
    name: `Made Up Supervisor ${stamp}`,
    company: "Made Up Profile Co",
  });
  expect(made.status).toBe(201);
});

test.afterAll(async () => {
  const coordinator = await apiSession("coordinator");
  await api(coordinator.token, "PATCH", `/api/coordinator/supervisors/${supervisorId}/status`, { is_active: false });
});

test("a coordinator sees what is missing, records the checks, verifies and suspends", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "coordinator");
  await page.goto(`/coordinator/supervisors/${supervisorId}`);
  const banner = page.getByRole("region", { name: "Profile completeness" });
  await expect(banner).toContainText("This profile is not complete yet.");
  await expect(banner).toContainText("Signing authority");
  await expect(banner).toContainText("holds up certifying time records");

  // Verifying rests on a valid ID seen.
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "valid ID" })).toBeVisible();

  await page.getByLabel("May sign time records and the final evaluation").check();
  await page.getByLabel("Designation letter, reference or date").fill("Letter of 2026-01-02");
  await page.getByLabel("Date a valid ID was seen").fill("2026-01-05");
  await page.getByLabel("Orientation date").fill("2026-01-06");
  await page.getByLabel("MOA reference").fill("MOA-2026-14");
  await page.getByRole("button", { name: "Save checks" }).click();
  await expect(banner).not.toContainText("Signing authority");

  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(page.getByText("Supervisor verified.")).toBeVisible();
  await expectAccessible(page, "the supervisor's verification");

  await page.getByRole("button", { name: "Suspend", exact: true }).click();
  await expect(page.getByText("Supervisor suspended.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
});

test("the supervisor's own profile has work details and a signature card", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, "supervisor");
  await page.goto("/supervisor/profile");
  await expect(page.getByRole("heading", { name: "Work details" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Signature" })).toBeVisible();
  await expect(page.getByLabel("Most trainees you can take")).toHaveValue("5");
  await expectAccessible(page, "the supervisor's profile");
});
