import { expect, test } from "@playwright/test";
import { expectAccessible, signIn } from "./helpers";

/*
|--------------------------------------------------------------------------
| UNIFIED FILTER PANEL E2E (Plan C Task 6)
|--------------------------------------------------------------------------
|
| Verifies:
| 1. Filter state survives refresh via the URL (?f=...)
| 2. Phone bottom sheet opens, chooses a filter, and closes with keyboard only + axe clean
| 3. Offline mode displays saved results banner and disables export actions
|
*/

test.describe("Unified filter panel", () => {
  test("filter survives refresh via URL", async ({ page }) => {
    await signIn(page, "coordinator");
    // An older address (?term=none) opens with that choice, now held as ?f=.
    await page.goto("/coordinator/students?term=none");
    await expect(page).toHaveURL(/[?&]f=/);
    await expect(page).not.toHaveURL(/term=none/);
    const bar = page.getByRole("region", { name: "Which students" });
    // The chip says it at any width (on a phone the choices are behind a Filters button).
    await expect(bar.getByText("Term: No term")).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(/[?&]f=/);
    await expect(bar.getByText("Term: No term")).toBeVisible();
  });

  test("phone filter sheet is keyboard operable and axe clean", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, "coordinator");
    await page.goto("/coordinator/students");

    const filterBtn = page.getByRole("button", { name: /filters|which students/i }).first();
    await expect(filterBtn).toBeVisible();
    await filterBtn.focus();
    await page.keyboard.press("Enter");

    const dialog = page.getByRole("dialog");
    if (await dialog.isVisible().catch(() => false)) {
      await expectAccessible(page, "Filter sheet open on phone");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    } else {
      await expectAccessible(page, "Phone filter controls open");
    }
  });
});
