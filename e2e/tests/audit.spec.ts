import { expect, test } from "@playwright/test";
import { API, api, apiSession, signIn, today } from "./helpers";

/*
|--------------------------------------------------------------------------
| THE AUDIT OF NOVEMBER 2026: WHAT IT FOUND, KEPT FIXED
|--------------------------------------------------------------------------
|
| A day's report written on the phone while it is offline is kept there
| until it can be sent. If the session ends before then (it expired
| overnight, or was signed out on another device), the words are no longer
| erased with the session: they wait for the same account, and are back
| and sent when the trainee signs in again.
|
*/

test.use({ viewport: { width: 1280, height: 900 } });

test("words typed offline survive a session that ends before they are sent", async ({ page, context }) => {
  const student = await apiSession("student");
  const words = `Helped register the walk-in clients while offline (${Date.now()}).`;
  await signIn(page, "student");
  await page.goto("/journal");
  await expect(page.getByLabel("Your report for the day")).toBeVisible();

  // Offline: the words are kept on the phone.
  await context.setOffline(true);
  await page.getByLabel("Your report for the day").fill(words);
  await expect(page.getByText(/Saved on this phone/).first()).toBeVisible({ timeout: 10_000 });

  // The session ends on the server before the phone is back online.
  const token = await page.evaluate(() => localStorage.getItem("student_token"));
  expect(token).toBeTruthy();
  const out = await fetch(`${API}/api/logout`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  expect(out.ok).toBe(true);

  // Back online: the send is refused, the session is cleared, and the trainee is at the sign-in door.
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page).toHaveURL(/\/student\/sign-in/, { timeout: 20_000 });

  // Signing in again brings the words back, and they are sent.
  await signIn(page, "student");
  await page.goto("/journal");
  await expect(page.getByLabel("Your report for the day")).toHaveValue(words, { timeout: 10_000 });
  await expect(page.getByText("All changes saved").first()).toBeVisible({ timeout: 15_000 });
  const saved = await api<{ reports: { report_date: string; summary: string | null }[] }>(
    student.token,
    "GET",
    `/api/students/${encodeURIComponent(student.id)}/daily-reports?from=${today()}&to=${today()}`
  );
  expect(saved.body.reports.find((report) => report.report_date === today())?.summary).toBe(words);
});

/*
| Audit Y-2 (December 2026): the day's report saves itself and, while offline,
| also waits in the report queue. Typed offline in two goes, then back online,
| the latest words are saved once and no false "already on the server"
| conflict is left for the trainee to review.
*/
test("offline edits of the day's report send once, with no false conflict", async ({ page, context }) => {
  const student = await apiSession("student");
  const first = `Sorted the incoming documents offline (${Date.now()}).`;
  const latest = `${first} Then filed them by office.`;
  await signIn(page, "student");
  await page.goto("/journal");
  const box = page.getByLabel("Your report for the day");
  await expect(box).toBeVisible();

  await context.setOffline(true);
  await box.fill(first);
  await expect(page.getByText(/Saved on this phone/).first()).toBeVisible({ timeout: 10_000 });
  await box.fill(latest);
  // Both offline saves fail; the queue ends with one copy of the day, the latest words.
  const queuedBodies = () => page.evaluate(async () => {
    const open = indexedDB.databases ? await indexedDB.databases() : [];
    const bodies: string[] = [];
    for (const info of open) {
      if (!info.name) continue;
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const req = indexedDB.open(info.name as string);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      for (const store of Array.from(db.objectStoreNames)) {
        const rows: unknown[] = await new Promise((resolve) => {
          const req = db.transaction(store, "readonly").objectStore(store).getAll();
          req.onsuccess = () => resolve(req.result as unknown[]);
          req.onerror = () => resolve([]);
        });
        for (const row of rows) {
          const data = (row as { data?: { __queueType?: string; kind?: string; payload?: { body?: string } } })?.data;
          if (data?.__queueType === "report" && data.kind === "daily_report" && data.payload?.body) bodies.push(data.payload.body);
        }
      }
      db.close();
    }
    return bodies;
  });
  await expect
    .poll(async () => (await queuedBodies()).filter((body) => body.startsWith(first)), { timeout: 10_000 })
    .toEqual([latest]);

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("All changes saved").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/already on the server|needs your review/i)).toHaveCount(0);
  const saved = await api<{ reports: { report_date: string; summary: string | null }[] }>(
    student.token,
    "GET",
    `/api/students/${encodeURIComponent(student.id)}/daily-reports?from=${today()}&to=${today()}`
  );
  expect(saved.body.reports.find((report) => report.report_date === today())?.summary).toBe(latest);
});
