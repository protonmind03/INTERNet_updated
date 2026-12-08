import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectAccessible, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| FORM TEMPLATE SCREENS (Plan A, Task 9)
|--------------------------------------------------------------------------
|
| The IT Administrator uploads a new version of FM-AA-INT-19 (the weekly
| report, with its header's revision changed), sees the checks, the change
| report and the sample preview, and sends it for approval; the OJT Director
| reads the change report first, then the preview, then types
| "PUBLISH FM-AA-INT-19 v<version>" with a reason, and it is in force; the
| demo coordinator marks it as read on Form notices; the administrator
| restores the version it replaced from its backup, as a draft. Each screen
| is checked with axe.
|
| Re-runnable on a used database (T7 N1): it works from whichever version is
| in force and lets the server give the next version number.
|
| An administrator and a Director are made for the run with the backend's
| own scripts; the Director is deactivated as soon as it has approved (an
| active Director takes the office's powers from the coordinators, which
| other journeys use). support/publish-form.cjs puts a first version in force
| if there is none and runs the backup check once, so every version has its
| encrypted copy.
|
| Needs DATABASE_PUBLIC_URL, PRIVATE_UPLOAD_DIR, TEMPLATE_BACKUP_DIR and
| TEMPLATE_BACKUP_KEYS, as the API has them.
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));
const { unzipSync, zipSync, strFromU8, strToU8 } = fromBackend("fflate") as typeof import("fflate");
const tsx = path.join(backend, "node_modules/tsx/dist/cli.mjs");
const run = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, [tsx, script, ...args], { cwd: backend, env: process.env, encoding: "utf8" });

const CODE = "FM-AA-INT-19";
const stamp = Date.now().toString(36);
const admin = { email: `e2e.t9.admin.${stamp}@demo.invalid`, password: "" };
const director = { email: `e2e.t9.director.${stamp}@demo.invalid`, password: "" };

/** The version in force before this run, and the one this run uploads. */
let before: { version: string; psu_revision: string | null };
let uploaded = "";
let revision = "";

/** Manila's calendar date `days` from now, as a date input holds it. */
const manilaDate = (days = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date(Date.now() + days * 86_400_000));
/** The start the administrator proposes at submit (fix round 1, M1): the Director's fields start from it. */
const proposed = { date: manilaDate(30), time: "09:30" };

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  const printed = run(path.join(__dirname, "support", "publish-form.cjs"), CODE, "--in-force", "--back-up");
  before = JSON.parse(printed.trim().split("\n").pop() ?? "{}");
  expect(before.version, "a version of FM-AA-INT-19 is in force").toBeTruthy();
  const current = Number(/\d+/.exec(before.psu_revision ?? "")?.[0] ?? "1");
  revision = String(current + 1);
  admin.password = /Temporary password[^:]*: (\S+)/.exec(run("src/scripts/create-admin.ts", "--email", admin.email, "--name", "Tomas Formkeeper"))?.[1] ?? "";
  director.password =
    /Temporary password[^:]*: (\S+)/.exec(run("src/scripts/create-director.ts", "--email", director.email, "--name", "Estela Approver"))?.[1] ?? "";
  expect(admin.password && director.password, "the scripts print temporary passwords").toBeTruthy();
});

test.afterAll(() => {
  run("src/scripts/create-director.ts", "--email", director.email, "--deactivate");
  run("src/scripts/create-admin.ts", "--email", admin.email, "--deactivate");
});

/** The seed weekly report with its header's revision number changed. */
function newFile(): Buffer {
  const seed = fs.readFileSync(path.join(backend, "seed-templates", `${CODE}.docx`));
  const files = unzipSync(new Uint8Array(seed));
  for (const name of Object.keys(files)) {
    if (!/^word\/header\d*\.xml$/.test(name)) continue;
    files[name] = strToU8(strFromU8(files[name]).replace(/<w:t>Rev\. \d+<\/w:t>/, `<w:t>Rev. ${revision}</w:t>`));
  }
  return Buffer.from(zipSync(files));
}

async function signInAs(page: Page, role: "admin" | "director", account: { email: string; password: string }, home: RegExp) {
  await page.goto(`/${role}/sign-in`);
  await page.locator("#inb-login-id").fill(account.email);
  await page.locator("#inb-login-pw").fill(account.password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(home, { timeout: 20_000 });
}

async function settled(page: Page) {
  await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${page.url()} scrolls sideways`).toBeLessThanOrEqual(0);
}

test("admin uploads FM-19 v1.1, sees the diff and preview, submits", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "admin", admin, /\/admin\/accounts$/);
  await page.locator("aside.role-side").getByRole("link", { name: "Form templates", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/templates$/);
  await expect(page.getByRole("heading", { level: 1, name: "Form templates" })).toBeVisible();
  await settled(page);
  await expectAccessible(page, "form library");

  await page.getByRole("link", { name: new RegExp(`^${CODE}`) }).click();
  await expect(page.getByRole("heading", { level: 1, name: CODE })).toBeVisible();
  await settled(page);
  // T7 M8: one plain line on where scans and started forms stand.
  await expect(page.getByText(/scans are kept with the version in force when they were uploaded/i)).toBeVisible();
  await expectAccessible(page, "version timeline");

  await page.getByRole("link", { name: "Upload a new version" }).click();
  await expect(page.getByRole("heading", { level: 1, name: `Upload a new version of ${CODE}` })).toBeVisible();
  await expectAccessible(page, "upload wizard, empty");
  await page.getByLabel("Word file (.docx)").setInputFiles({ name: "weekly report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: newFile() });
  await page.getByLabel("What changed").fill(`The revision number in the header, Rev. ${revision} (end-to-end run ${stamp}).`);
  await page.getByRole("button", { name: "Upload and check" }).click();

  const checks = page.getByRole("list", { name: "Checks on the file" });
  await expect(checks.getByRole("listitem").first()).toBeVisible({ timeout: 20_000 });
  await expect(checks.getByText("Failed")).toHaveCount(0);
  const draftHeading = page.getByRole("heading", { name: new RegExp(`^${CODE} v\\d+\\.\\d+ is a draft$`) });
  await expect(draftHeading).toBeVisible();
  uploaded = /v(\d+\.\d+)/.exec((await draftHeading.textContent()) ?? "")?.[1] ?? "";
  expect(uploaded).not.toBe("");

  const changes = page.getByRole("region", { name: "What changed" });
  await expect(changes).toContainText(new RegExp(`Revision: [^ ]+ to ${revision}[.]`), { timeout: 20_000 });
  const preview = page.getByRole("region", { name: "Sample preview" });
  await expect(preview.locator("iframe")).toHaveAttribute("title", new RegExp(`Sample preview of ${CODE} v${uploaded}`));
  await expect(preview.getByText(/made-up trainee/i)).toBeVisible();
  await expectAccessible(page, "upload wizard, checked");

  // M1: propose a start date; the Director's review must start from it, not from tomorrow.
  await page.getByRole("radio", { name: "From a date I suggest" }).check();
  await page.locator("#submit-date").fill(proposed.date);
  await page.locator("#submit-time").fill(proposed.time);
  await page.getByRole("button", { name: "Send for approval" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/templates/${CODE}$`));
  const row = page.getByRole("listitem").filter({ hasText: `v${uploaded}` }).first();
  await expect(row).toContainText("Waiting for approval");
  // D-03: the uploader is never offered an approval of what they uploaded.
  await expect(page.getByRole("button", { name: /Approve|Publish/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Approve|Publish/ })).toHaveCount(0);
  await expectAccessible(page, "version timeline with a version waiting");
});

test("director approves with typed text and it publishes", async ({ page }) => {
  test.slow();
  expect(uploaded, "the upload test ran first").not.toBe("");
  // On a phone, the width the Director may well use.
  await page.setViewportSize({ width: 390, height: 844 });
  await signInAs(page, "director", director, /\/director\/overview$/);
  await page.goto("/director/templates");
  await expect(page.getByRole("heading", { level: 1, name: "Form approvals" })).toBeVisible();
  await settled(page);
  await expectAccessible(page, "Director's form approvals at 390 px");

  await page.getByRole("link", { name: `Review ${CODE} v${uploaded}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: `${CODE} v${uploaded}` })).toBeVisible();
  await settled(page);
  // The change report first, then the preview, then the confirmation.
  const changes = page.getByRole("region", { name: "What changed" });
  const preview = page.getByRole("region", { name: "Sample preview" });
  const publish = page.getByRole("region", { name: "Publish" });
  await expect(changes).toContainText(new RegExp(`Revision: [^ ]+ to ${revision}[.]`), { timeout: 20_000 });
  const order = await page.evaluate(() => {
    const at = (name: string) => [...document.querySelectorAll("section[aria-labelledby]")].findIndex((s) => s.querySelector("h2")?.textContent === name);
    return [at("What changed"), at("Sample preview"), at("Publish")];
  });
  expect(order[0]).toBeGreaterThanOrEqual(0);
  expect(order[0]).toBeLessThan(order[1]);
  expect(order[1]).toBeLessThan(order[2]);
  await expectAccessible(page, "Director's review at 390 px");

  // M1: the administrator's proposed start is shown, and the date fields start from it.
  await expect(publish.getByText(/^The administrator proposed: /)).toBeVisible();
  await expect(publish.locator("#publish-date")).toHaveValue(proposed.date);
  await expect(publish.locator("#publish-time")).toHaveValue(proposed.time);
  const schedule = publish.getByRole("button", { name: "Schedule", exact: true });
  await publish.getByLabel(/Type PUBLISH/).fill(`PUBLISH ${CODE} v${uploaded}`);
  await publish.getByLabel("Reason").fill("Checked against the PSU original.");
  await expect(schedule).toBeEnabled();
  // N3: a time already past cannot be "scheduled" (it would go into force at once).
  await publish.locator("#publish-date").fill(manilaDate(0));
  await publish.locator("#publish-time").fill("00:00");
  await expect(schedule).toBeDisabled();
  await expect(publish.getByText("Choose a time later than now.")).toBeVisible();
  await publish.getByRole("radio", { name: "Now", exact: true }).check();
  await expect(publish.getByText("Choose a time later than now.")).toHaveCount(0);
  await publish.getByLabel(/Type PUBLISH/).fill("");

  const button = publish.getByRole("button", { name: "Publish now" });
  await expect(button).toBeDisabled();
  await publish.getByLabel(/Type PUBLISH/).fill(`PUBLISH ${CODE} v${uploaded}x`);
  await publish.getByLabel("Reason").fill("Checked against the PSU original.");
  await expect(button).toBeDisabled();
  await publish.getByLabel(/Type PUBLISH/).fill(`PUBLISH ${CODE} v${uploaded}`);
  await publish.getByLabel("Reason").fill("Too short");
  await expect(button).toBeDisabled();
  await publish.getByLabel("Reason").fill("Checked against the PSU original.");
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByRole("heading", { level: 1, name: CODE })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("listitem").filter({ hasText: `v${uploaded}` }).first()).toContainText("In force");
  await expectAccessible(page, "timeline after the publish at 390 px");

  // M2: a rollback the version in force's fields in use would block asks for a mapping of each, and
  // sends it. The change report and the rollback answer are stood in for, so nothing changes here; the
  // server side (the report naming what the rollback refuses over) is in templates-lifecycle.test.cjs.
  const target = `**/api/templates/${CODE}/versions/${before.version}`;
  const sent: Record<string, unknown>[] = [];
  await page.route(`${target}/diff`, (route) =>
    route.fulfill({
      json: { against: { id: 0, version: uploaded }, lines: [], report: null, publishBlock: { blocked: true, fields: ["weeks.1.remarks"], openRows: { journals: 1 }, automations: [] } },
    })
  );
  await page.route(`${target}/rollback`, async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { version: {} } });
  });
  await page.getByRole("button", { name: `Roll back to v${before.version}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Put ${CODE} v${before.version} back in force?` });
  const carry = dialog.getByLabel("{{weeks.1.remarks}} becomes");
  await expect(carry).toBeVisible();
  const rollBack = dialog.getByRole("button", { name: "Roll back", exact: true });
  await dialog.getByLabel(/Type ROLLBACK/).fill(`ROLLBACK ${CODE} v${before.version}`);
  await dialog.getByLabel("Reason").fill("End-to-end run: checking the field mapping.");
  await expect(rollBack).toBeDisabled();
  await expectAccessible(page, "rollback with a field to carry over at 390 px");
  await carry.selectOption({ label: "Nothing (leave it out)" });
  await expect(rollBack).toBeEnabled();
  await rollBack.click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ confirm_text: `ROLLBACK ${CODE} v${before.version}`, mappings: [{ from: "weeks.1.remarks", to: null }] });
  await expect(dialog).toHaveCount(0);
  await page.unrouteAll();

  // An active Director takes the office's powers from the coordinators: gone again at once.
  run("src/scripts/create-director.ts", "--email", director.email, "--deactivate");
});

test("coordinator acknowledges", async ({ page }) => {
  expect(uploaded, "the earlier tests ran first").not.toBe("");
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "coordinator");
  await page.goto("/coordinator/form-notices");
  await expect(page.getByRole("heading", { level: 1, name: "Form notices" })).toBeVisible();
  await settled(page);
  const notice = page.getByRole("listitem").filter({ hasText: `${CODE} v${uploaded}` });
  await expect(notice).toBeVisible();
  await expectAccessible(page, "Form notices at 390 px");
  await notice.getByRole("button", { name: `I have read this: ${CODE} v${uploaded}` }).click();
  await expect(page.getByRole("status").filter({ hasText: `${CODE} v${uploaded} is marked as read` }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: `I have read this: ${CODE} v${uploaded}` })).toHaveCount(0);
  // The banner on every other page is in step: it no longer lists it.
  await page.goto("/coordinator/dashboard");
  await expect(page.getByRole("button", { name: `I have read this: ${CODE} v${uploaded}` })).toHaveCount(0);
});

test("admin restores an archived version from backup", async ({ page }) => {
  test.slow();
  expect(uploaded, "the earlier tests ran first").not.toBe("");
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "admin", admin, /\/admin\/accounts$/);
  await page.locator("aside.role-side").getByRole("link", { name: "Form backups", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Form backups" })).toBeVisible();
  await settled(page);
  await expect(page.getByRole("heading", { name: "What the next purge would remove" })).toBeVisible();
  await expectAccessible(page, "form backups");

  await page.getByLabel("Form code").fill(CODE);
  await page.getByRole("button", { name: "Search" }).click();
  const row = page.getByRole("listitem").filter({ hasText: `${CODE} v${before.version}` }).filter({ hasText: "Archived" }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: `Restore as a draft: ${CODE} v${before.version}` }).click();
  const dialog = page.getByRole("dialog", { name: `Restore ${CODE} v${before.version} as a draft?` });
  const confirm = dialog.getByRole("button", { name: "Restore as a draft" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Reason").fill("End-to-end run: the earlier wording is needed again.");
  await confirm.click();
  await expect(page.getByRole("status").filter({ hasText: /Restored as draft v\d+\.\d+/ }).first()).toBeVisible({ timeout: 20_000 });

  await page.goto(`/admin/templates/${CODE}`);
  await settled(page);
  const restored = page.getByRole("listitem").filter({ hasText: `Restored from the backup of v${before.version}` }).first();
  await expect(restored).toContainText("Draft");

  await page.locator("aside.role-side").getByRole("link", { name: "Form retention", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Form retention" })).toBeVisible();
  await settled(page);
  await expect(page.getByText(/kept for \d+ days after a newer version replaces it/i)).toBeVisible();
  await expectAccessible(page, "form retention");
});
