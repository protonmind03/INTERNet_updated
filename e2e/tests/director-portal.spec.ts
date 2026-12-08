import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectAccessible, firstSignInSetsOwnPassword } from "./helpers";

/*
|--------------------------------------------------------------------------
| THE OJT DIRECTOR'S PORTAL (Phase 1.6)
|--------------------------------------------------------------------------
|
| A Director account is made for the run with the backend's own script
| (npm run director:create) and deactivated again at the end: while an
| active Director exists the coordinators lose the office's powers, which
| the other journeys use. Every page is opened at 390 px and 1280 px and
| checked with axe (WCAG 2.1 A and AA; serious or critical fails).
|
| Needs DATABASE_PUBLIC_URL for the script, as the API has (CI sets it).
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const script = (...args: string[]) =>
  execFileSync(process.execPath, [path.join(backend, "node_modules/tsx/dist/cli.mjs"), path.join(backend, "src/scripts/create-director.ts"), ...args], {
    cwd: backend,
    env: process.env,
    encoding: "utf8",
  });
// axe-core comes with the e2e packages (a dependency of lighthouse).

const email = `e2e.director.${Date.now().toString(36)}@demo.invalid`;
let password = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  const printed = script("--email", email, "--name", "Esperanza Director");
  password = /Temporary password[^:]*: (\S+)/.exec(printed)?.[1] ?? "";
  expect(password, "the script prints a temporary password").not.toBe("");
});

test.afterAll(() => {
  script("--email", email, "--deactivate");
});

async function signInAsDirector(page: Page) {
  await page.goto("/director/sign-in");
  await page.locator("#inb-login-id").fill(email);
  await page.locator("#inb-login-pw").fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/director\/overview$/, { timeout: 20_000 });
}


const PAGES: [string, string][] = [
  ["/director/overview", "Overview"],
  ["/director/students", "Students"],
  ["/director/approvals", "Approvals"],
  ["/director/templates", "Form approvals"],
  ["/director/programs", "Programs"],
  ["/director/coordinators", "Coordinators"],
  ["/director/rules", "Rules"],
  ["/director/requirements", "Requirements"],
  ["/director/evaluation-form", "Evaluation form"],
  ["/director/reports", "Reports"],
  ["/director/notifications", "Notifications"],
  ["/director/profile", "Profile"],
  ["/director/help", "Help"],
];

for (const [width, height] of [[1280, 900], [390, 844]] as const) {
  test(`at ${width} px: every page opens, fits the screen and is axe clean`, async ({ page }) => {
    // Every page of the portal, each with its own axe check: longer than one journey.
    test.slow();
    await page.setViewportSize({ width, height });
    await signInAsDirector(page);
    if (width >= 768) {
      const menu = page.locator("aside.role-side");
      await expect(menu.getByRole("link", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");
      await menu.getByRole("link", { name: "Coordinators", exact: true }).click();
      await expect(page).toHaveURL(/\/director\/coordinators$/);
    } else {
      const dock = page.locator("nav.role-dock");
      await dock.getByRole("link", { name: "Coordinators" }).click();
      await expect(page).toHaveURL(/\/director\/coordinators$/);
    }
    for (const [address, title] of PAGES) {
      await page.goto(address);
      await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
      await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${address} scrolls sideways`).toBeLessThanOrEqual(0);
      await expectAccessible(page, `${address} at ${width} px`);
    }
  });
}

test("the college marks scope the overview, and the choice is in the address", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAsDirector(page);
  const marks = page.getByRole("radiogroup", { name: "College" });
  await expect(marks.getByRole("radio", { name: /All colleges/ })).toHaveAttribute("aria-checked", "true");
  await marks.getByRole("radio", { name: /CCS/ }).click();
  await expect(page).toHaveURL(/college=\d+/);
  // On a phone each college is a short block: only CCS's is left.
  await expect(page.getByRole("listitem").filter({ hasText: "College of Computing Sciences" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("listitem").filter({ hasText: "College of Arts, Sciences, and Letters" })).toHaveCount(0);
  // The marks scroll inside their own box; the page does not.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await marks.getByRole("radio", { name: /All colleges/ }).click();
  await expect(page).not.toHaveURL(/college=/);
});

test("a coordinator's colleges are chosen with the value now and after shown before saving", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAsDirector(page);
  await page.goto("/director/coordinators");
  const row = page.getByRole("listitem").filter({ hasText: "coordinator.demo@internet.test" });
  // Seeded with a whole-campus grant on Lingayen (Plan B: role grants).
  await expect(row.getByText("Looks after: Every student of LN")).toBeVisible();
  await row.getByRole("button", { name: /Colleges and programs/ }).click();
  const dialog = page.getByRole("dialog", { name: /What .* looks after/ });
  await dialog.getByRole("checkbox", { name: /Every student of their campus/ }).uncheck();
  await dialog.getByRole("checkbox", { name: "College of Computing Sciences" }).check();
  await expect(dialog.getByText("Every student of LN", { exact: true })).toBeVisible();
  await expect(dialog.getByText("CCS", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Save colleges and programs" }).click();
  await expect(row.getByText("Looks after: CCS")).toBeVisible();
  // Back to the whole campus, so the other journeys see what they expect.
  await row.getByRole("button", { name: /Colleges and programs/ }).click();
  await dialog.getByRole("checkbox", { name: "College of Computing Sciences" }).uncheck();
  await dialog.getByRole("checkbox", { name: /Every student of their campus/ }).check();
  await dialog.getByRole("button", { name: "Save colleges and programs" }).click();
  await expect(row.getByText("Looks after: Every student of LN")).toBeVisible();
});

test("Approvals: an agency's change and a section's release say the value now and after; each part is axe clean", async ({ page }) => {
  await signInAsDirector(page);
  for (const [width, height] of [[1280, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/director/approvals");
    const parts = page.getByRole("tablist", { name: "What to decide" });
    await expect(parts.getByRole("tab", { name: "Agencies" })).toHaveAttribute("aria-selected", "true");

    // A seeded government agency is approved: its one action is Suspend, said before it is done.
    const agency = page.getByRole("listitem").filter({ hasText: "Provincial Government of Pangasinan" });
    await expect(agency.getByText("Approved", { exact: true })).toBeVisible({ timeout: 15_000 });
    await agency.getByRole("button", { name: /^Suspend/ }).click();
    const dialog = page.getByRole("dialog", { name: "Suspend Provincial Government of Pangasinan?" });
    await expect(dialog.getByText(/Now: Approved\. After: Suspended\. No new student can be placed there/)).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
    await expectAccessible(page, `Approvals, agencies, at ${width} px`);

    await parts.getByRole("tab", { name: "Grades" }).click();
    await expect(page).toHaveURL(/part=grades/);
    await expect(page.getByText(/Final grade: HTE \d+%, instructor \d+%/)).toBeVisible();
    await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
    // Every section either offers its release or says why not.
    // The table on a computer, the list on a phone: the one that is shown.
    const release = page.getByRole("button", { name: /^Release grades for / }).filter({ visible: true }).first();
    if (await release.isVisible()) {
      const name = ((await release.textContent()) ?? "").replace("Release grades for ", "").trim();
      await release.click();
      const confirm = page.getByRole("dialog", { name: `Release grades for ${name}?` });
      await expect(confirm.getByText(/^Now: \d+ of \d+ students? released\. After: \d+ of \d+\./)).toBeVisible();
      await confirm.getByRole("button", { name: "Cancel" }).click();
      await expect(confirm).toHaveCount(0);
    }
    await expectAccessible(page, `Approvals, grades, at ${width} px`);

    await parts.getByRole("tab", { name: "Cleared anyway" }).click();
    await expect(page).toHaveURL(/part=overrides/);
    await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "Approvals scrolls sideways").toBeLessThanOrEqual(0);
    await expectAccessible(page, `Approvals, cleared anyway, at ${width} px`);
  }
});

test("a new coordinator's ID is given by the system: the year, the campus chosen and its next number", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAsDirector(page);
  await page.goto("/director/coordinators");
  await page.getByRole("button", { name: "Add coordinator" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a coordinator" });
  // No ID to type: the campus, Lingayen to start with, says what it will look like.
  await expect(dialog.getByLabel("Account ID")).toHaveCount(0);
  await expect(dialog.getByLabel("Campus")).toHaveValue("LN");
  await dialog.getByLabel("Campus").selectOption("BGU");
  await expect(dialog.getByText(/such as \d{2}-BGU-3NN/)).toBeVisible();
  const stamp = Date.now().toString(36);
  await dialog.getByLabel("Full name").fill("Bayambang Coordinator");
  await dialog.getByLabel("Email").fill(`bgu.coord.${stamp}@demo.invalid`);
  await dialog.getByLabel("Starting password").fill("StartingPass123!");
  await dialog.getByRole("button", { name: "Add coordinator" }).click();
  await expect(page.getByText(/Bayambang Coordinator added as \d{2}-BGU-3\d\d\./)).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

// Last in this file: the account's password is its own from here on.
test("a new Director's first sign-in opens Set your own password, and the new one leads to the portal", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  password = await firstSignInSetsOwnPassword(page, "director", { email, password }, /\/director\/overview$/);
});
