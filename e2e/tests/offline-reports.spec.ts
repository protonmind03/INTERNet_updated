import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| OFFLINE REPORTS & SAFE UPDATE E2E (Plan E Tasks 2 & 3)
|--------------------------------------------------------------------------
*/

test.describe("Offline weekly report queue", () => {
  test("student goes offline mid-journal, queues report, and sends once when back online", async ({ page, context }) => {
    await signIn(page, "student");
    await page.goto("/student/journal");

    const writeBtn = page.getByRole("button", { name: /^write$/i }).first();
    if (!(await writeBtn.isVisible().catch(() => false))) {
      test.skip(true, "Current week journal already submitted for demo student");
      return;
    }

    await writeBtn.click();
    await page.locator("#journal-activities").fill("Configured test lab switches and documented VLAN assignments while offline.");
    await page.locator("#journal-learnings").fill("Learned how to verify trunk ports and maintain offline work logs.");

    // Go offline before submitting
    await context.setOffline(true);
    await page.getByRole("button", { name: /send|save/i }).first().click();

    await expect(page.getByText(/waiting to send/i).first()).toBeVisible({ timeout: 10_000 });

    // Reconnect -> queue flushes automatically
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText(/waiting to send/i)).toBeHidden({ timeout: 15_000 });
  });
});
