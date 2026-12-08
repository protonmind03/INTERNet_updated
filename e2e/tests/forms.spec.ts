import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test, type Download, type Page } from "@playwright/test";
import { api, apiSession, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| FORMS FROM THE LIBRARY (Plan A, Task 7)
|--------------------------------------------------------------------------
|
| A university form whose template has a version in force is filled from
| that version's own Word file, on the trainee's phone, and the sheet shows
| its revision. The run puts FM-AA-INT-17 v1.1 (its header's revision
| changed to "Rev. 9") in force with the backend's own lifecycle code
| (support/publish-form.cjs), then the trainee saves the Internship Time
| Frame from Fill and print, online and then offline from the kept copy.
| Then a feedback form (FM-AA-INT-20) started on the version in force is
| printed after the next one goes into force: still the first one's file, and
| logged as it (Task 7 review I1). It works on a used database too (T7 N1).
|
| Needs DATABASE_PUBLIC_URL and PRIVATE_UPLOAD_DIR, as the API has them.
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));
const { unzipSync, strFromU8 } = fromBackend("fflate") as typeof import("fflate");

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ mode: "serial" });

type Published = { code: string; version: string; id: number; status: string; psu_revision: string };
let published: Published;

/** Puts a version of a form in force (support/publish-form.cjs, on this machine's database only). */
function publishForm(...args: string[]): Published {
  const printed = execFileSync(process.execPath, [path.join(backend, "node_modules/tsx/dist/cli.mjs"), path.join(__dirname, "support", "publish-form.cjs"), ...args], {
    cwd: backend,
    env: process.env,
    encoding: "utf8",
  });
  return JSON.parse(printed.trim().split("\n").pop() ?? "{}");
}

test.beforeAll(() => {
  published = publishForm("FM-AA-INT-17");
  expect(published.status).toBe("published");
  expect(published.psu_revision).toBe("Rev. 9");
});

/** The Word file's text: its body, and its page headers. */
async function wordText(download: Download): Promise<{ body: string; headers: string }> {
  const file = await download.path();
  const parts = unzipSync(new Uint8Array(fs.readFileSync(file)));
  const text = (name: string) => strFromU8(parts[name]).replace(/<[^>]+>/g, "");
  return {
    body: text("word/document.xml"),
    headers: Object.keys(parts)
      .filter((name) => /^word\/header\d*\.xml$/.test(name))
      .map(text)
      .join(" "),
  };
}

async function openTimeFrame(page: Page) {
  await signIn(page, "student");
  await page.goto("/documents/forms?form=timeframe");
  await expect(page.getByRole("heading", { name: "Internship Time Frame" }).first()).toBeVisible();
}

async function saveWord(page: Page): Promise<Download> {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save" }).first().click();
  await page.getByRole("menuitem", { name: /Word/ }).click();
  return download;
}

test("trainee prints FM-17 from the library with the published revision in the header", async ({ page }) => {
  await openTimeFrame(page);
  // The sheet's header: the code with the revision of the version in force.
  const preview = page.getByRole("region", { name: "Preview of the form" });
  await expect(preview.locator(".pf-code")).toContainText("FM-AA-INT-17");
  await expect(preview.locator(".pf-code")).toContainText("Rev. 9");

  const { body, headers } = await wordText(await saveWord(page));
  // The official file, filled: its own header with the revision, no blank left as a placeholder.
  expect(headers.replace(/\s+/g, "")).toContain("Rev.9");
  expect(body).not.toContain("{{");
  expect(body).toContain("Demo Student");
  await expect(page.getByText("Saved as a Word file in your downloads.")).toBeVisible();
});

// Offline printing from the kept copy. A form started on v1 still printing v1 after v2 (Acceptance 4) is the feedback journey below.
test("offline trainee with the copy kept on the phone still produces the docx", async ({ page, context }) => {
  await openTimeFrame(page);
  // The version's file is kept on the phone once the form is opened online.
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const cache = await caches.open("form-templates-v1");
          return (await cache.keys()).filter((request) => request.url.includes("/__form-templates/FM-AA-INT-17/")).length;
        }),
      { timeout: 15_000 }
    )
    .toBe(1);

  await context.setOffline(true);
  try {
    const { body, headers } = await wordText(await saveWord(page));
    expect(headers.replace(/\s+/g, "")).toContain("Rev.9");
    expect(body).not.toContain("{{");
    expect(body).toContain("Demo Student");
  } finally {
    await context.setOffline(false);
  }
});

test("a feedback form started on v1 still prints v1 online after v2 is in force", async ({ page }) => {
  const student = await apiSession("student");
  const form = `/api/students/${encodeURIComponent(student.id)}/feedback-form`;
  // "v1" is whichever version of FM-AA-INT-20 is in force now (v1.0 on a fresh database,
  // a later one when the journeys ran before or a retry runs it again: T7 N1), and the
  // trainee's form is started afresh on it.
  const v1 = publishForm("FM-AA-INT-20", "--in-force", `--reset-feedback=${student.id}`);
  expect(v1).toMatchObject({ status: "published" });
  expect(v1.psu_revision).toMatch(/^Rev\. \d+$/);
  const started = await api<{ form: { template_version_id: number | null } }>(student.token, "PUT", form, { ratings: {}, problems_met: "", other_concerns: "" });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  expect(started.body.form.template_version_id).toBe(v1.id);
  // The next version (its header's revision one higher) goes into force while the form is still being written.
  const v2 = publishForm("FM-AA-INT-20", "--next");
  expect(v2.status).toBe("published");
  expect(v2.id).not.toBe(v1.id);
  expect(v2.psu_revision).not.toBe(v1.psu_revision);
  const compact = (revision: string) => revision.replace(/\s+/g, "");

  try {
    await signIn(page, "student");
    await page.goto("/student/resolution?tab=evaluation");
    const preview = page.getByRole("article", { name: "Student-Intern's Feedback Form" });
    await expect(preview.locator(".pf-code")).toContainText("FM-AA-INT-20");
    await expect(preview.locator(".pf-code")).toContainText(v1.psu_revision);
    await expect(preview.locator(".pf-code")).not.toContainText(v2.psu_revision);

    // Online, the Word file is v1's own file, and it is logged as v1.
    const logged = page.waitForRequest((request) => request.method() === "POST" && /\/api\/templates\/FM-AA-INT-20\/versions\/[^/]+\/outputs$/.test(request.url()));
    const { headers } = await wordText(await saveWord(page));
    expect(headers.replace(/\s+/g, "")).toContain(compact(v1.psu_revision));
    expect(headers.replace(/\s+/g, "")).not.toContain(compact(v2.psu_revision));
    expect((await logged).url()).toContain(`/versions/${v1.version}/outputs`);
    await expect(page.getByText("Saved as a Word file in your downloads.", { exact: true })).toBeVisible();
  } finally {
    // Left sent, as the earlier journeys (change1108) left it.
    const ratings = Object.fromEntries(["aligned", "challenging", "learning", "policies", "relationship", "hazards", "safety"].map((key) => [key, 4]));
    await api(student.token, "PUT", form, { ratings, problems_met: "", other_concerns: "", submit: true });
  }
});
