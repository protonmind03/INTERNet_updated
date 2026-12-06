import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS, api, apiSession, expectAccessible, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| EACH ROLE LANDS ON ITS HOME (Plan B Task 10, design B3)
|--------------------------------------------------------------------------
|
| Every role signs in at its own door and lands on its own home, with what
| it has to act on first, checked with axe on a phone:
|
|   trainee      their placement: company, department (or that it is not
|                recorded yet), status
|   supervisor   below the queue: where their interns are placed (the one
|                still in "Unassigned" called out), then their own profile:
|                what they can fill, and one line for what the coordinator checks
|   coordinator  "Needs you" asks for the trainees waiting for a department
|                and the supervisors to verify
|   instructor   their sections (Task 6)
|   director     the access coordinators gave, to keep or revoke
|   admin        the accounts page
|
| Everything is made up for the run through the API, as the pages do, and
| put away at the end. The Director and the administrator are made with the
| backend's own scripts and deactivated in the same test: while an active
| Director exists the coordinators lose the office's powers, which the other
| tests use (the suite runs one test at a time). The scripts need
| DATABASE_PUBLIC_URL, as the API has (CI sets it).
|
*/

const stamp = Date.now().toString(36);
const companyName = `Made Up Home Co ${stamp}`;
const trainee = { id: `MADEUP-HOME-${stamp}`.toUpperCase(), name: `Made Up Home Trainee ${stamp}`, password: "HomeTrainee2026!" };
const supervisor = { id: `E2E-HOME-${stamp}`.toUpperCase(), name: `Made Up Home Supervisor ${stamp}`, password: "Home-Supervisor-123!" };
const email = (id: string) => `${id.toLowerCase()}@demo.invalid`;
let companyId = 0;

const backend = path.resolve(__dirname, "..", "..", "backend");
const script = (name: string, ...args: string[]) =>
  execFileSync(process.execPath, [path.join(backend, "node_modules/tsx/dist/cli.mjs"), path.join(backend, "src/scripts", name), ...args], {
    cwd: backend,
    env: process.env,
    encoding: "utf8",
  });

/** A staff account made by the backend's script; its temporary password. */
function madeByScript(name: string, accountEmail: string, fullName: string): string {
  const password = /Temporary password[^:]*: (\S+)/.exec(script(name, "--email", accountEmail, "--name", fullName))?.[1] ?? "";
  expect(password, "the script prints a temporary password").not.toBe("");
  return password;
}

async function signInAtDoor(page: Page, role: "director" | "admin", accountEmail: string, password: string, home: RegExp) {
  await page.goto(`/${role}/sign-in`);
  await page.locator("#inb-login-id").fill(accountEmail);
  await page.locator("#inb-login-pw").fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(home, { timeout: 20_000 });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const coordinator = await apiSession("coordinator");
  const made = await api<{ company: { id: number } }>(coordinator.token, "POST", "/api/coordinator/company-records", { name: companyName, hte_type: "government", slots: 3 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  companyId = made.body.company.id;
  const hired = await api(coordinator.token, "POST", "/api/coordinator/supervisors", {
    supervisor_id: supervisor.id,
    email: email(supervisor.id),
    password: supervisor.password,
    name: supervisor.name,
    company: companyName,
  });
  expect(hired.status, JSON.stringify(hired.body)).toBe(201);
  const placed = await api(coordinator.token, "POST", "/api/coordinator/students", {
    student_id: trainee.id,
    email: email(trainee.id),
    password: trainee.password,
    name: trainee.name,
    company: companyName,
    supervisor_id: supervisor.id,
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
});

test.afterAll(async () => {
  const coordinator = await apiSession("coordinator");
  await api(coordinator.token, "PATCH", `/api/coordinator/students/${trainee.id}/status`, { is_active: false });
  await api(coordinator.token, "PATCH", `/api/coordinator/supervisors/${supervisor.id}/status`, { is_active: false });
  await api(coordinator.token, "PATCH", `/api/coordinator/company-records/${companyId}/status`, { is_active: false });
});

test("each role lands on its home: the trainee sees their placement", async ({ page }) => {
  await signIn(page, "student", { ...ACCOUNTS.student, email: email(trainee.id), password: trainee.password });
  const placement = page.getByRole("region", { name: "Placement" });
  await expect(placement).toContainText(companyName);
  await expect(placement).toContainText("Department not recorded yet");
  await expect(placement).toContainText("Not deployed yet");
  await expectAccessible(page, "the trainee's home");
});

test("each role lands on its home: the supervisor sees where their interns are placed, then their profile", async ({ page }) => {
  await signIn(page, "supervisor", { ...ACCOUNTS.supervisor, email: email(supervisor.id), password: supervisor.password });
  const placement = page.getByRole("region", { name: "Placement" });
  await expect(placement).toContainText(trainee.name);
  await expect(placement).toContainText("1 intern has no department yet");
  await expect(placement).toContainText("No department yet");
  await expect(placement).toContainText("Not deployed yet");

  // What only the coordinator records is one quiet line, never something to complete.
  await expect(page.getByText(/Waiting on your coordinator to check: .*Signing authority/)).toBeVisible();
  const nudge = page.getByRole("region", { name: /Your profile is \d+% complete/ });
  if (await nudge.count()) {
    await expect(nudge.locator("p").first()).not.toContainText("Signing authority");
    await expect(nudge.getByRole("link", { name: "Complete your profile" })).toHaveAttribute("href", "/supervisor/profile");
  }

  // Below the review queue: the queue comes first in the page.
  const after = (first: string, second: string) =>
    page.evaluate(([a, b]) => {
      const one = document.getElementById(a);
      const two = document.getElementById(b);
      return Boolean(one && two && one.compareDocumentPosition(two) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, [first, second]);
  expect(await after("to-verify-title", "placement-title"), "Placement is below the review queue").toBe(true);
  if (await nudge.count()) expect(await after("to-verify-title", "profile-nudge-title"), "the profile is below the review queue").toBe(true);
  await expectAccessible(page, "the supervisor's home");
});

test("each role lands on its home: the coordinator is asked for departments and supervisor checks", async ({ page }) => {
  await signIn(page, "coordinator");
  const needs = page.getByRole("region", { name: "Needs you" });
  await expect(needs.getByText(/waiting for a department/i)).toBeVisible();
  await expect(needs.getByText(/supervisors? to verify/i)).toBeVisible();
  await expectAccessible(page, "the coordinator's home");
});

test("each role lands on its home: the instructor sees their sections", async ({ page }) => {
  const coordinator = await apiSession("coordinator");
  const academics = await api<{ programs: { id: number; is_active: boolean }[] }>(coordinator.token, "GET", "/api/coordinator/academics");
  const program = academics.body.programs.find((item) => item.is_active)!;
  const term = await api<{ term: { id: number } }>(coordinator.token, "POST", "/api/coordinator/terms", {
    name: `Home E2E ${stamp}`,
    start_date: "2088-01-05",
    end_date: "2088-05-29",
  });
  expect(term.status).toBe(201);
  const block = await api<{ block: { id: number; name: string } }>(coordinator.token, "POST", "/api/coordinator/blocks", {
    program_id: program.id,
    year_level: 4,
    section: "HM",
    term_id: term.body.term.id,
  });
  expect(block.status).toBe(201);
  const instructorEmail = `instructor.home.${stamp}@e2e.test`;
  const made = await api(coordinator.token, "POST", "/api/coordinator/instructors", {
    name: `Hana Instructor ${stamp.slice(-4)}`,
    email: instructorEmail,
    password: "InstructorHome123!",
    sections: [{ block_id: block.body.block.id, term_id: term.body.term.id, subject_code: "HM401" }],
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);

  await signIn(page, "coordinator", { ...ACCOUNTS.coordinator, email: instructorEmail, password: "InstructorHome123!", home: "/instructor/home" });
  await expect(page.getByRole("heading", { name: "My sections" })).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(block.body.block.name) })).toBeVisible();
  await expectAccessible(page, "the instructor's home");
});

test("each role lands on its home: the Director reviews the access coordinators gave", async ({ page }) => {
  const directorEmail = `e2e.home.director.${stamp}@demo.invalid`;
  const password = madeByScript("create-director.ts", directorEmail, "Dolores Director");
  try {
    await signInAtDoor(page, "director", directorEmail, password, /\/director\/overview$/);
    const access = page.getByRole("region", { name: "Access to review" });
    // The instructor of the test before, given a section by the demo coordinator.
    await expect(access.getByText(/Instructor of/).first()).toBeVisible();
    await expect(access.getByRole("button", { name: /^Revoke / }).first()).toBeVisible();
    await expectAccessible(page, "the Director's home");
  } finally {
    script("create-director.ts", "--email", directorEmail, "--deactivate");
  }
});

test("each role lands on its home: the administrator opens on the accounts", async ({ page }) => {
  const adminEmail = `e2e.home.admin.${stamp}@demo.invalid`;
  const password = madeByScript("create-admin.ts", adminEmail, "Andres Admin");
  try {
    await signInAtDoor(page, "admin", adminEmail, password, /\/admin\/accounts$/);
    await expect(page.getByRole("heading", { name: "Accounts", level: 1 })).toBeVisible();
    await expectAccessible(page, "the administrator's home");
  } finally {
    script("create-admin.ts", "--email", adminEmail, "--deactivate");
  }
});
