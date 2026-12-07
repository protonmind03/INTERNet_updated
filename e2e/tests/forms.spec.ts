import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test, type Download, type Page } from "@playwright/test";
import { signIn } from "./helpers";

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
|
| Needs DATABASE_PUBLIC_URL and PRIVATE_UPLOAD_DIR, as the API has them.
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));
const { unzipSync, strFromU8 } = fromBackend("fflate") as typeof import("fflate");

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ mode: "serial" });

let published: { code: string; version: string; id: number; status: string; psu_revision: string };

test.beforeAll(() => {
  const printed = execFileSync(process.execPath, [path.join(backend, "node_modules/tsx/dist/cli.mjs"), path.join(__dirname, "support", "publish-form.cjs"), "FM-AA-INT-17"], {
    cwd: backend,
    env: process.env,
    encoding: "utf8",
  });
  published = JSON.parse(printed.trim().split("\n").pop() ?? "{}");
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

test("offline trainee with cached v1 still produces the docx", async ({ page, context }) => {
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
