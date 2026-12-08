import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectAccessible } from "./helpers";

/*
|--------------------------------------------------------------------------
| FORM TEMPLATE DRILL (Plan A, Task 10)
|--------------------------------------------------------------------------
|
| The whole life of a form version, through the real screens, timed:
|
|   1. The IT Administrator uploads each harmful sample the upload guard's
|      tests use (backend/test/fixtures/templates/build-fixtures.cjs, built in
|      memory): each is refused on the check it fails, in plain words, and
|      nothing is stored.
|   2. A clean new version of FM-AA-INT-15 is uploaded and sent; the OJT
|      Director publishes it with the typed "PUBLISH <code> v<version>".
|   3. The Director rolls back to the version that was in force before.
|   4. The retention time passes for the version rolled back from
|      (support/template-drill.cjs age), and Form backups' "What the next
|      purge would remove" (the dry run) lists it.
|   5. The nightly purge runs once (support/template-drill.cjs purge): the
|      file leaves the server, the backup copy stays.
|   6. The administrator restores it from the backup as a draft: same sha256.
|
| Each step's time and outcome is printed ("DRILL ...") and, when
| DRILL_TIMES_OUT names a file, written there as JSON
| (docs/launch/evidence/A/drill.md is made from it).
|
| Re-runnable on a used database: it starts from whichever version is in
| force and lets the server give the next version number. An administrator
| and a Director are made for the run; the Director is deactivated as soon as
| it has rolled back (an active Director takes the office's powers from the
| coordinators, which other journeys use).
|
| Needs DATABASE_PUBLIC_URL, PRIVATE_UPLOAD_DIR, TEMPLATE_BACKUP_DIR and
| TEMPLATE_BACKUP_KEYS, as the API has them.
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));
const { unzipSync, zipSync, strFromU8, strToU8 } = fromBackend("fflate") as typeof import("fflate");
const fx = fromBackend("./test/fixtures/templates/build-fixtures.cjs") as Record<string, (...args: unknown[]) => Uint8Array> & { SVG_WITH_SCRIPT: string };
const tsx = path.join(backend, "node_modules/tsx/dist/cli.mjs");
const run = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, [tsx, script, ...args], { cwd: backend, env: process.env, encoding: "utf8" });
const lastJson = (printed: string) => JSON.parse(printed.trim().split("\n").pop() ?? "{}");
const drill = (...args: string[]) => lastJson(run(path.join(__dirname, "support", "template-drill.cjs"), ...args));

type VersionState = { id: number; version: string; status: string; sha256: string | null; purged_at: string | null; change_summary: string; copies: number; file_on_disk: boolean };
type FormState = { versions: VersionState[]; private_files: number };
const state = (): FormState => drill("state", CODE);
const versionOf = (s: FormState, version: string) => s.versions.find((v) => v.version === version);

const CODE = "FM-AA-INT-15";
const stamp = Date.now().toString(36);
const admin = { email: `e2e.drill.admin.${stamp}@demo.invalid`, password: "" };
const director = { email: `e2e.drill.director.${stamp}@demo.invalid`, password: "" };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

let before: { version: string; psu_revision: string | null };
let uploaded = "";

/** Each step: what was done, how long it took (wall clock), and what came of it. */
const times: { step: string; ms: number; outcome: string }[] = [];
async function timed<T>(step: string, work: () => Promise<T> | T, outcome: (result: T) => string): Promise<T> {
  const start = Date.now();
  const result = await work();
  const entry = { step, ms: Date.now() - start, outcome: outcome(result) };
  times.push(entry);
  console.log(`DRILL | ${entry.step} | ${entry.ms} ms | ${entry.outcome}`);
  return result;
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await timed(
    "setup: a version of FM-AA-INT-15 in force, backed up; an administrator and a Director made",
    () => {
      before = lastJson(run(path.join(__dirname, "support", "publish-form.cjs"), CODE, "--in-force", "--back-up"));
      admin.password = /Temporary password[^:]*: (\S+)/.exec(run("src/scripts/create-admin.ts", "--email", admin.email, "--name", "Dora Drillwell"))?.[1] ?? "";
      director.password = /Temporary password[^:]*: (\S+)/.exec(run("src/scripts/create-director.ts", "--email", director.email, "--name", "Remy Rollback"))?.[1] ?? "";
      return before;
    },
    (b) => `v${b.version} in force (${b.psu_revision ?? "no revision"})`
  );
  expect(before.version, "a version of FM-AA-INT-15 is in force").toBeTruthy();
  expect(admin.password && director.password, "the scripts print temporary passwords").toBeTruthy();
});

test.afterAll(() => {
  run("src/scripts/create-director.ts", "--email", director.email, "--deactivate");
  run("src/scripts/create-admin.ts", "--email", admin.email, "--deactivate");
  if (process.env.DRILL_TIMES_OUT) fs.writeFileSync(process.env.DRILL_TIMES_OUT, JSON.stringify({ code: CODE, before, uploaded, at: new Date().toISOString(), times }, null, 2));
});

async function signInAs(page: Page, role: "admin" | "director", account: { email: string; password: string }, home: RegExp) {
  await page.goto(`/${role}/sign-in`);
  await page.locator("#inb-login-id").fill(account.email);
  await page.locator("#inb-login-pw").fill(account.password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(home, { timeout: 20_000 });
}

async function settled(page: Page) {
  await expect(page.locator(".animate-skeleton")).toHaveCount(0, { timeout: 15_000 });
}

/** The seed form with its header's revision one higher: a clean new version. */
function cleanNewVersion(): Buffer {
  const files = unzipSync(new Uint8Array(fs.readFileSync(path.join(backend, "seed-templates", `${CODE}.docx`))));
  const next = String((Number(/\d+/.exec(before.psu_revision ?? "")?.[0]) || 1) + 1);
  for (const name of Object.keys(files)) {
    if (!/^word\/header\d*\.xml$/.test(name)) continue;
    files[name] = strToU8(strFromU8(files[name]).replace(/(Rev\. <\/w:t>[\s\S]*?<w:t[^>]*>)\d+(<\/w:t>)/, `$1${next}$2`));
  }
  return Buffer.from(zipSync(files));
}

/** The check each refusal reason belongs to on the wizard, and its plain sentence (UploadWizard.tsx). */
const TYPE = "A Word .docx file";
const CONTENT = "No macros, embedded objects or links to outside files";
const SIZE = "Within the size limits (10 MB, no hidden bulk)";
const SAMPLES: { name: string; file: string; bytes: () => Uint8Array; check: string; words: RegExp }[] = [
  { name: ".docm content type", file: "form.docx", bytes: () => fx.docmContentType(), check: TYPE, words: /not a Word document inside/ },
  { name: "macro project (word/vbaProject.bin)", file: "form.docx", bytes: () => fx.vbaProject(), check: CONTENT, words: /contains macros/ },
  { name: "embedded OLE object", file: "form.docx", bytes: () => fx.oleEmbedding(), check: CONTENT, words: /embedded object/ },
  { name: "ActiveX control", file: "form.docx", bytes: () => fx.activeX(), check: CONTENT, words: /ActiveX/ },
  { name: "external image link (TargetMode=External)", file: "form.docx", bytes: () => fx.externalImage(), check: CONTENT, words: /links to something outside/ },
  { name: "attachedTemplate at http://", file: "form.docx", bytes: () => fx.remoteTemplate(), check: CONTENT, words: /attached to a template elsewhere/ },
  { name: "attachedTemplate on a UNC share", file: "form.docx", bytes: () => fx.uncTemplate(), check: CONTENT, words: /attached to a template elsewhere/ },
  { name: "w:altChunk", file: "form.docx", bytes: () => fx.altChunk(), check: CONTENT, words: /another document embedded/ },
  { name: "customXml with a script", file: "form.docx", bytes: () => fx.customXmlScript(), check: CONTENT, words: /contains macros/ },
  { name: "DOCTYPE / ENTITY (entity expansion)", file: "form.docx", bytes: () => fx.doctypeRels(), check: CONTENT, words: /markup Word does not write/ },
  { name: "SVG picture with <script>", file: "form.docx", bytes: () => fx.svgPicture(fx.SVG_WITH_SCRIPT), check: CONTENT, words: /picture in the file contains a script/ },
  { name: "11 MB file", file: "form.docx", bytes: () => fx.oversized(), check: SIZE, words: /larger than 10 MB/ },
  { name: "501 zip entries", file: "form.docx", bytes: () => fx.tooManyEntries(), check: SIZE, words: /far more parts inside/ },
  { name: "zip bomb (ratio about 200)", file: "form.docx", bytes: () => fx.zipBomb(), check: SIZE, words: /grows far too large/ },
  { name: "entry ../evil.xml", file: "form.docx", bytes: () => fx.pathTraversal(), check: SIZE, words: /built in a way Word never does/ },
  { name: "hidden zip record", file: "form.docx", bytes: () => fx.hiddenRecord(), check: TYPE, words: /could not be opened as a Word/ },
  { name: "PNG renamed .docx", file: "form.docx", bytes: () => fx.pngRenamed(), check: TYPE, words: /could not be opened as a Word/ },
  { name: "clean file named .docm", file: "form.docm", bytes: () => fx.cleanDocx(), check: TYPE, words: /not a Word .docx file/ },
];

test("drill 1: every harmful sample is refused at upload, on the check it fails, and nothing is stored", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "admin", admin, /\/admin\/accounts$/);
  const start = state();
  for (const sample of SAMPLES) {
    await timed(
      `upload refused: ${sample.name}`,
      async () => {
        await page.goto(`/admin/templates/${CODE}/upload`);
        await expect(page.getByRole("heading", { level: 1, name: `Upload a new version of ${CODE}` })).toBeVisible();
        await page.getByLabel("Word file (.docx)").setInputFiles({ name: sample.file, mimeType: DOCX, buffer: Buffer.from(sample.bytes()) });
        await page.getByLabel("What changed").fill(`Drill ${stamp}: ${sample.name}.`);
        await page.getByRole("button", { name: "Upload and check" }).click();
        await expect(page.getByRole("heading", { name: "The file was refused" })).toBeVisible({ timeout: 30_000 });
        const checks = page.getByRole("list", { name: "Checks on the file" });
        const failed = checks.getByRole("listitem").filter({ hasText: "Failed" });
        await expect(failed).toHaveCount(1);
        await expect(failed).toContainText(sample.check);
        await expect(failed).toContainText(sample.words);
        // N2 (Task 9): no other check claims to have passed.
        await expect(checks.getByText("Passed", { exact: true })).toHaveCount(0);
      },
      () => `refused on "${sample.check}"`
    );
  }
  await expectAccessible(page, "upload wizard, a refused file");
  const end = state();
  expect(end.versions.length, "no version was made from a refused file").toBe(start.versions.length);
  expect(end.private_files, "no refused file was written to the private store").toBe(start.private_files);
});

test("drill 2: a clean version is uploaded and sent for approval", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "admin", admin, /\/admin\/accounts$/);
  await timed(
    "upload a clean version and send it for approval (admin)",
    async () => {
      await page.goto(`/admin/templates/${CODE}/upload`);
      await page.getByLabel("Word file (.docx)").setInputFiles({ name: "endorsement.docx", mimeType: DOCX, buffer: cleanNewVersion() });
      await page.getByLabel("What changed").fill(`Drill ${stamp}: the revision number in the header.`);
      await page.getByRole("button", { name: "Upload and check" }).click();
      const draftHeading = page.getByRole("heading", { name: new RegExp(`^${CODE} v\\d+\\.\\d+ is a draft$`) });
      await expect(draftHeading).toBeVisible({ timeout: 30_000 });
      uploaded = /v(\d+\.\d+)/.exec((await draftHeading.textContent()) ?? "")?.[1] ?? "";
      await expect(page.getByRole("list", { name: "Checks on the file" }).getByText("Failed")).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Sample preview" }).getByText(/made-up trainee/i)).toBeVisible({ timeout: 20_000 });
      await page.getByRole("button", { name: "Send for approval" }).click();
      await expect(page).toHaveURL(new RegExp(`/admin/templates/${CODE}$`));
      await expect(page.getByRole("listitem").filter({ hasText: `v${uploaded}` }).first()).toContainText("Waiting for approval");
      // D-03: the uploader is offered no approval.
      await expect(page.getByRole("button", { name: /Approve|Publish/ })).toHaveCount(0);
    },
    () => `v${uploaded} waiting for approval`
  );
  expect(uploaded).not.toBe("");
});

test("drill 2b: the Director publishes it with the typed text", async ({ page }) => {
  test.setTimeout(120_000);
  expect(uploaded, "drill 2 ran first").not.toBe("");
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "director", director, /\/director\/overview$/);
  await timed(
    "publish with the typed text (Director)",
    async () => {
      // Through the list, not the address: `vite preview` serves an address ending in ".1" as a file (local only).
      await page.goto("/director/templates");
      await expect(page.getByRole("heading", { level: 1, name: "Form approvals" })).toBeVisible();
      await page.getByRole("link", { name: `Review ${CODE} v${uploaded}` }).click();
      await expect(page.getByRole("heading", { level: 1, name: `${CODE} v${uploaded}` })).toBeVisible();
      await settled(page);
      const publish = page.getByRole("region", { name: "Publish" });
      await publish.getByRole("radio", { name: "Now", exact: true }).check();
      const button = publish.getByRole("button", { name: "Publish now" });
      await publish.getByLabel(/Type PUBLISH/).fill(`PUBLISH ${CODE} v${uploaded}`);
      await publish.getByLabel("Reason").fill("Drill: checked against the PSU original.");
      await expect(button).toBeEnabled();
      await button.click();
      await expect(page.getByRole("heading", { level: 1, name: CODE })).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("listitem").filter({ hasText: `v${uploaded}` }).first()).toContainText("In force");
    },
    () => `v${uploaded} in force, v${before.version} archived`
  );
  const after = state();
  expect(versionOf(after, uploaded)?.status).toBe("published");
  expect(versionOf(after, before.version)?.status).toBe("archived");
});

test("drill 3: the Director rolls back to the version in force before", async ({ page }) => {
  test.setTimeout(120_000);
  expect(uploaded, "drill 2 ran first").not.toBe("");
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInAs(page, "director", director, /\/director\/overview$/);
  await timed(
    `roll back to v${before.version} (Director)`,
    async () => {
      await page.goto(`/director/templates/${CODE}`);
      await expect(page.getByRole("heading", { level: 1, name: CODE })).toBeVisible();
      await settled(page);
      await page.getByRole("button", { name: `Roll back to v${before.version}`, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: `Put ${CODE} v${before.version} back in force?` });
      await dialog.getByLabel(/Type ROLLBACK/).fill(`ROLLBACK ${CODE} v${before.version}`);
      await dialog.getByLabel("Reason").fill("Drill: the new version is withdrawn.");
      const rollBack = dialog.getByRole("button", { name: "Roll back", exact: true });
      await expect(rollBack).toBeEnabled({ timeout: 15_000 });
      await rollBack.click();
      await expect(dialog).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByRole("listitem").filter({ hasText: `v${before.version}` }).first()).toContainText("In force", { timeout: 20_000 });
    },
    () => `v${before.version} in force again, v${uploaded} archived`
  );
  // An active Director takes the office's powers from the coordinators: gone again at once.
  run("src/scripts/create-director.ts", "--email", director.email, "--deactivate");
  const after = state();
  expect(versionOf(after, before.version)?.status).toBe("published");
  expect(versionOf(after, uploaded)?.status).toBe("archived");
});

test("drill 4-6: purge dry run, purge, and restore from the backup", async ({ page }) => {
  test.setTimeout(180_000);
  expect(uploaded, "drill 2 ran first").not.toBe("");
  await page.setViewportSize({ width: 1280, height: 900 });
  await timed(`the retention time passes for v${uploaded} (backup check job, then due yesterday)`, () => drill("age", CODE, uploaded), (r) => `due ${String(r.aged.purge_after).slice(0, 10)}`);
  const archived = versionOf(state(), uploaded);
  expect(archived?.copies, "the archived version has a backup copy").toBeGreaterThan(0);

  await signInAs(page, "admin", admin, /\/admin\/accounts$/);
  await timed(
    "purge dry run on Form backups (admin)",
    async () => {
      await page.goto("/admin/form-backups");
      await expect(page.getByRole("heading", { level: 1, name: "Form backups" })).toBeVisible();
      await settled(page);
      await expect(page.getByRole("list", { name: "Would be removed" })).toContainText(`${CODE} v${uploaded}: the file goes`);
      await expectAccessible(page, "form backups with a purge due");
    },
    () => `lists ${CODE} v${uploaded} under "Would be removed"; nothing changed`
  );
  const dry = versionOf(state(), uploaded);
  expect(dry?.status, "the dry run changes nothing").toBe("archived");
  expect(dry?.file_on_disk).toBe(true);

  const purged = await timed("purge (the nightly job, once)", () => drill("purge"), (r: { purged: number[]; skipped: unknown[] }) => `${r.purged.length} purged, ${r.skipped.length} skipped`);
  expect(purged.purged).toContain(archived?.id);
  const gone = versionOf(state(), uploaded);
  expect(gone?.status).toBe("purged");
  expect(gone?.file_on_disk, "the primary file left the server").toBe(false);
  expect(gone?.copies, "the backup copy stays").toBeGreaterThan(0);

  let restoredAs = "";
  await timed(
    `restore v${uploaded} from the backup as a draft (admin)`,
    async () => {
      await page.reload();
      await settled(page);
      await page.getByLabel("Form code").fill(CODE);
      await page.getByRole("button", { name: "Search" }).click();
      const row = page.getByRole("listitem").filter({ hasText: `${CODE} v${uploaded}` }).filter({ hasText: "Its file was deleted from the server" }).first();
      await expect(row).toBeVisible();
      await row.getByRole("button", { name: `Restore as a draft: ${CODE} v${uploaded}` }).click();
      const dialog = page.getByRole("dialog", { name: `Restore ${CODE} v${uploaded} as a draft?` });
      await dialog.getByLabel("Reason").fill("Drill: the withdrawn wording is needed again.");
      await dialog.getByRole("button", { name: "Restore as a draft" }).click();
      const toast = page.getByRole("status").filter({ hasText: /Restored as draft v\d+\.\d+/ }).first();
      await expect(toast).toBeVisible({ timeout: 20_000 });
      restoredAs = /draft v(\d+\.\d+)/.exec((await toast.textContent()) ?? "")?.[1] ?? "";
    },
    () => `draft v${restoredAs}`
  );
  const end = state();
  const restored = versionOf(end, restoredAs);
  expect(restored?.status).toBe("draft");
  expect(restored?.sha256, "the restored draft is the same file").toBe(gone?.sha256);
  expect(restored?.file_on_disk).toBe(true);
  times[times.length - 1].outcome += `, sha256 equal to v${uploaded} (${String(gone?.sha256).slice(0, 12)}...)`;
});
