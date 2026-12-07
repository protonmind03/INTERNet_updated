import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectAccessible } from "./helpers";

/*
|--------------------------------------------------------------------------
| THE DIRECTOR EDITS THE SHARED RECORDS
|--------------------------------------------------------------------------
|
| Once a Director is active, only staff covering every campus change the
| requirements asked of every program and the FM-13 final evaluation form,
| so the Director has a page for each. A Director is made for the run with
| the backend's script and deactivated at the end (an active Director takes
| the office's powers from the coordinators, which other journeys use), as
| director-portal.spec.ts does. The requirement it adds is retired during
| the run and then deleted at the end, with the notifications it caused, so
| nothing is left behind; the form is opened, not saved.
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const script = (...args: string[]) =>
  execFileSync(process.execPath, [path.join(backend, "node_modules/tsx/dist/cli.mjs"), path.join(backend, "src/scripts/create-director.ts"), ...args], {
    cwd: backend,
    env: process.env,
    encoding: "utf8",
  });

const stamp = Date.now().toString(36);
const email = `e2e.shared.director.${stamp}@demo.invalid`;
const requirement = `E2E Director requirement ${stamp}`;
let password = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  const printed = script("--email", email, "--name", "Remedios Director");
  password = /Temporary password[^:]*: (\S+)/.exec(printed)?.[1] ?? "";
  expect(password, "the script prints a temporary password").not.toBe("");
});

// Removes the requirement this run made (its stamp is in every name it had) and the notifications it caused.
const removeRequirement = () =>
  execFileSync(
    process.execPath,
    [
      "-e",
      `const { Pool } = require("pg");
       const pool = new Pool({ connectionString: process.env.DATABASE_PUBLIC_URL });
       const like = "%" + process.argv[1] + "%";
       pool.query("DELETE FROM notifications WHERE message LIKE $1", [like])
         .then(() => pool.query("DELETE FROM ojt_requirements WHERE name LIKE $1", [like]))
         .then(() => pool.end());`,
      requirement,
    ],
    { cwd: backend, env: process.env, encoding: "utf8" }
  );

test.afterAll(() => {
  try {
    removeRequirement();
  } finally {
    script("--email", email, "--deactivate");
  }
});

async function signInAsDirector(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/director/sign-in");
  await page.locator("#inb-login-id").fill(email);
  await page.locator("#inb-login-pw").fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/director\/overview$/, { timeout: 20_000 });
}

test("the Director opens Requirements from the menu, adds one for every program, renames it and retires it", async ({ page }) => {
  await signInAsDirector(page);
  await page.locator("aside.role-side").getByRole("link", { name: "Requirements", exact: true }).click();
  await expect(page).toHaveURL(/\/director\/requirements$/);
  await expect(page.getByRole("heading", { level: 1, name: "Requirements" })).toBeVisible();
  await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });

  await page.locator("#new-requirement-name").fill(requirement);
  await page.getByRole("button", { name: "Add requirement" }).click();
  const row = page.getByRole("listitem").filter({ hasText: requirement });
  await expect(row).toBeVisible();
  // The Director has no Documents page: no Submissions link.
  await expect(row.getByRole("link", { name: /Submissions/ })).toHaveCount(0);

  await row.getByRole("button", { name: `Edit ${requirement}` }).click();
  const editing = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Save" }) });
  await editing.getByLabel("Name", { exact: true }).fill(`${requirement} (signed)`);
  await editing.getByRole("button", { name: "Save" }).click();
  const renamed = page.getByRole("listitem").filter({ hasText: `${requirement} (signed)` });
  await expect(renamed).toBeVisible();

  // Its due date and reviewer, in the coordinator's own dialog: the programs come from the Director's session.
  await renamed.getByRole("button", { name: /Due date and reviewer/ }).click();
  const dialog = page.getByRole("dialog", { name: /Due date and reviewer/ });
  await expect(dialog).toBeVisible();
  await expectAccessible(page, "the Director's requirement dialog");
  // Saved with no program chosen: still asked of every program (the server keeps it so for the Director).
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await renamed.getByRole("button", { name: "Retire" }).click();
  await expect(renamed.getByRole("button", { name: "Restore" })).toBeVisible();
  await expectAccessible(page, "the Director's Requirements");
});

test("the Director opens the FM-13 form from the menu and its editor", async ({ page }) => {
  await signInAsDirector(page);
  await page.locator("aside.role-side").getByRole("link", { name: "Evaluation form", exact: true }).click();
  await expect(page).toHaveURL(/\/director\/evaluation-form$/);
  await expect(page.getByRole("heading", { level: 1, name: "Evaluation form" })).toBeVisible();
  await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText("Your account cannot change the form")).toHaveCount(0);

  await page.getByRole("button", { name: "Edit the form" }).click();
  const editor = page.getByRole("dialog", { name: "Final evaluation form" });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("button", { name: "Save form" })).toBeEnabled();
  await expectAccessible(page, "the Director's FM-13 editor");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await expect(editor).toHaveCount(0);
});
