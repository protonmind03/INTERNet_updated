import { expect, test } from "@playwright/test";
import { ACCOUNTS, api, apiSession, expectAccessible, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| THE SUBJECT INSTRUCTOR (Plan B Task 6)
|--------------------------------------------------------------------------
|
| The demo coordinator makes an instructor with one section of a new term
| (through the API, as the Instructors page does), who signs in on the staff
| sign-in page, lands on the Instructor home and sees that section. A phone
| viewport, checked with axe. The instructor holds no coordinator grant, so
| the coordinator's pages are closed to them.
|
*/

test.use({ viewport: { width: 390, height: 844 } });

test("an instructor signs in and sees their sections", async ({ page }) => {
  const stamp = Date.now().toString(36);
  const coordinator = await apiSession("coordinator");
  const academics = await api<{ programs: { id: number; is_active: boolean }[] }>(coordinator.token, "GET", "/api/coordinator/academics");
  const program = academics.body.programs.find((item) => item.is_active)!;
  const term = await api<{ term: { id: number } }>(coordinator.token, "POST", "/api/coordinator/terms", {
    name: `Instructor E2E ${stamp}`,
    start_date: "2087-01-05",
    end_date: "2087-05-29",
  });
  expect(term.status).toBe(201);
  const block = await api<{ block: { id: number; name: string } }>(coordinator.token, "POST", "/api/coordinator/blocks", {
    program_id: program.id,
    year_level: 4,
    section: "IE",
    term_id: term.body.term.id,
  });
  expect(block.status).toBe(201);

  const email = `instructor.${stamp}@e2e.test`;
  const password = "InstructorE2E123!";
  const made = await api<{ instructor: { coordinator_id: string } }>(coordinator.token, "POST", "/api/coordinator/instructors", {
    name: `Ines Instructor ${stamp.slice(-4)}`,
    email,
    password,
    sections: [{ block_id: block.body.block.id, term_id: term.body.term.id, subject_code: "IE401" }],
  });
  expect(made.status).toBe(201);

  await signIn(page, "coordinator", { ...ACCOUNTS.coordinator, email, password, home: "/instructor/home" });
  await expect(page.getByRole("heading", { name: "My sections" })).toBeVisible();
  const card = page.getByRole("link", { name: new RegExp(block.body.block.name) });
  await expect(card).toBeVisible();
  await expect(card).toContainText("IE401");
  // A count only, never names, of trainees in their program with no section.
  await expect(page.getByText("In your program, no section")).toBeVisible();
  await expectAccessible(page, "instructor home on a phone");

  // Not a coordinator: the coordinator's page sends them back to their own home.
  await page.goto("/coordinator/dashboard");
  await expect(page).toHaveURL(/\/instructor\/home$/);
});
