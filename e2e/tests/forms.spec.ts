import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Download, type Page } from "@playwright/test";
import { ACCOUNTS, API, api, apiSession, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| FORMS FROM THE LIBRARY: THE UNIVERSITY'S OWN FILE (Plan A, Tasks 7-8;
| December 2026)
|--------------------------------------------------------------------------
|
| A university form whose template has a version in force is the official
| file itself, filled in on the server as a PDF (Gotenberg): the preview
| shows that PDF's pages, Print prints them and Save PDF downloads it. There
| is no Word file: the forms may not be altered by the student (user,
| 2026-12-14). The run puts FM-AA-INT-17 v1.1 (its header's revision changed
| to "Rev. 9") in force with the backend's own lifecycle code
| (support/publish-form.cjs). Offline, the trainee is told the official form
| comes back with the connection, and nothing else is printed. Then a feedback
| form (FM-AA-INT-20) started on the version in force still prints on it after
| the next one goes into force (Task 7 review I1). It works on a used database
| too (T7 N1).
|
| Needs DATABASE_PUBLIC_URL and PRIVATE_UPLOAD_DIR, as the API has them, and
| GOTENBERG_URL (the API's converter; the journeys are skipped without it).
|
*/

const backend = path.resolve(__dirname, "..", "..", "backend");
const fromBackend = createRequire(path.join(backend, "package.json"));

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

/** A PDF's text, every page (pdfjs-dist, the backend's dev dependency). */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import(pathToFileURL(fromBackend.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href);
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
  let text = "";
  for (let n = 1; n <= doc.numPages; n += 1) {
    const content = await (await doc.getPage(n)).getTextContent();
    text += `${content.items.map((item: { str?: string }) => item.str ?? "").join(" ")}
`;
  }
  return text;
}

async function openTimeFrame(page: Page) {
  await signIn(page, "student");
  await page.goto("/documents/forms?form=timeframe");
  await expect(page.getByRole("heading", { name: "Internship Time Frame" }).first()).toBeVisible();
}

/** Save PDF: the official PDF, downloaded. */
async function savePdf(page: Page): Promise<{ name: string; text: string }> {
  const download: Promise<Download> = page.waitForEvent("download", { timeout: 60_000 });
  await page.getByRole("button", { name: "Save PDF" }).first().click();
  const file = await download;
  const bytes = new Uint8Array(fs.readFileSync(await file.path()));
  expect(Buffer.from(bytes.subarray(0, 5)).toString("latin1")).toBe("%PDF-");
  return { name: file.suggestedFilename(), text: await pdfText(bytes) };
}

const compact = (text: string) => text.replace(/\s+/g, "");

test.beforeEach(() => {
  test.skip(!process.env.GOTENBERG_URL, "needs the API to have a Gotenberg (GOTENBERG_URL), as CI has");
});

test("trainee sees, prints and saves FM-17 as the published official file, made on the server", async ({ page }) => {
  const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/forms/render"));
  await openTimeFrame(page);
  expect((await asked).postDataJSON()).toMatchObject({ code: "FM-AA-INT-17", version_id: published.id });
  // The preview is the official PDF's own pages, not a sheet the app draws.
  const preview = page.getByRole("region", { name: "Preview of the form" });
  await expect(preview.getByRole("img", { name: /^(The form|Page 1 of \d+)$/ })).toBeVisible({ timeout: 60_000 });
  await expect(preview.locator(".pf-page")).toHaveCount(0);
  // No Word file to edit.
  await expect(page.getByRole("button", { name: /Word/ })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: /Word/ })).toHaveCount(0);

  const { name, text } = await savePdf(page);
  expect(name).toMatch(/\.pdf$/);
  // The official file, filled: its header with the published revision, and the trainee's name.
  expect(compact(text)).toContain("FM-AA-INT-17");
  expect(compact(text)).toContain("Rev.9");
  expect(text).toContain("Demo Student");
  expect(text).not.toContain("{{");
  // PR-070 / D-07 (Plan A Task 10): the hours come from the trainee's own record, never from the form's text.
  const login = await fetch(`${API}/api/login/student`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ACCOUNTS.student.email, password: ACCOUNTS.student.password }),
  });
  const hours = Number((await login.json()).student?.required_hours);
  expect(hours, "the demo trainee has required hours").toBeGreaterThan(0);
  expect(text).toMatch(new RegExp(`NUMBER OF HOURS\\s*${hours}(?!\\d)`));
  await expect(page.getByText("Saved as a PDF in your downloads.")).toBeVisible();
});

test("offline, the trainee is told the official form comes back with the connection, and nothing else is saved", async ({ page, context }) => {
  await openTimeFrame(page);
  const preview = page.getByRole("region", { name: "Preview of the form" });
  await expect(preview.getByRole("img").first()).toBeVisible({ timeout: 60_000 });
  await context.setOffline(true);
  try {
    // An answer changed offline: the form cannot be remade, and says so; the last one stays shown.
    await page.getByRole("textbox").first().fill(`Offline ${Date.now()}`);
    await expect(preview).toContainText(/You are offline/, { timeout: 15_000 });
    let downloaded = false;
    page.on("download", () => (downloaded = true));
    await page.getByRole("button", { name: "Save PDF" }).first().click();
    await expect(page.getByText(/You are offline\. Connect to the internet to print or save the official form\./)).toBeVisible();
    expect(downloaded).toBe(false);
  } finally {
    await context.setOffline(false);
  }
});

test("a feedback form started on v1 still prints v1 after v2 is in force", async ({ page }) => {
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

  try {
    await signIn(page, "student");
    const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/forms/render"));
    await page.goto("/student/resolution?tab=evaluation");
    // The PDF is made from v1's own file.
    expect((await asked).postDataJSON()).toMatchObject({ code: "FM-AA-INT-20", version_id: v1.id });
    const preview = page.getByRole("region", { name: "Preview of the feedback form" });
    await expect(preview.getByRole("img").first()).toBeVisible({ timeout: 60_000 });
    const { text } = await savePdf(page);
    expect(compact(text)).toContain(compact(v1.psu_revision));
    expect(compact(text)).not.toContain(compact(v2.psu_revision));
    await expect(page.getByText("Saved as a PDF in your downloads.", { exact: true })).toBeVisible();
  } finally {
    // Left sent, as the earlier journeys (change1108) left it.
    const ratings = Object.fromEntries(["aligned", "challenging", "learning", "policies", "relationship", "hazards", "safety"].map((key) => [key, 4]));
    await api(student.token, "PUT", form, { ratings, problems_met: "", other_concerns: "", submit: true });
  }
});

test("the supervisor and the coordinator save a trainee's FM-13 as the official file, made on the server for that trainee", async ({ page }) => {
  const supervisor = await apiSession("supervisor");
  const student = await apiSession("student");
  const fm13 = publishForm("FM-AA-INT-13", "--in-force");
  expect(fm13.status).toBe("published");
  // A final evaluation of the demo trainee, on the evaluation form in use.
  type Form = { id: number; scale_max: number; criteria: { key: string }[] };
  const form = await api<{ form: Form }>(supervisor.token, "GET", "/api/evaluation-form");
  expect(form.status, JSON.stringify(form.body)).toBe(200);
  const ratings = Object.fromEntries(form.body.form.criteria.map((criterion) => [criterion.key, Math.min(4, form.body.form.scale_max)]));
  const saved = await api(supervisor.token, "PUT", `/api/final-evaluations/${encodeURIComponent(student.id)}`, {
    form_id: form.body.form.id,
    ratings,
    remarks: "Steady, careful work throughout the training (end-to-end journey).",
    outcome: {},
  });
  expect([200, 201], JSON.stringify(saved.body)).toContain(saved.status);

  const saveFor = async (path: string, role: "supervisor" | "coordinator") => {
    await signIn(page, role);
    await page.goto(path);
    const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/forms/render"));
    const { text } = await savePdf(page);
    // Asked for the trainee, on the version in force.
    expect((await asked).postDataJSON()).toMatchObject({ code: "FM-AA-INT-13", version_id: fm13.id, student_id: student.id });
    expect(compact(text)).toContain("FM-AA-INT-13");
    expect(text).toContain("Demo Student");
    expect(text).not.toContain("{{");
    await expect(page.getByRole("button", { name: /Word/ })).toHaveCount(0);
  };
  await saveFor(`/supervisor/interns/${encodeURIComponent(student.id)}?tab=evaluate`, "supervisor");
  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await saveFor(`/coordinator/students/${encodeURIComponent(student.id)}?tab=evaluations`, "coordinator");
});
