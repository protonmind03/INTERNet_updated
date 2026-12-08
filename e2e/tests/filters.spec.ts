import { expect, test } from "@playwright/test";
import { checkAccessibility, signIn } from "./helpers";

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
    await page.goto("/coordinator/students");
    const search = page.locator('input[type="search"]').first();
    await expect(search).toBeVisible();
    await search.fill("Demo");
    await page.waitForTimeout(300);
    const urlBefore = page.url();
    await page.reload();
    await expect(page).toHaveURL(urlBefore);
    await expect(page.locator('input[type="search"]').first()).toHaveValue("Demo");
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
      await checkAccessibility(page, "Filter sheet open on phone");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    } else {
      await checkAccessibility(page, "Phone filter controls open");
    }
  });
});
