import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test.describe("Announcement audience builder (Plan C Task 7)", () => {
  test("coordinator previews audience and sees frozen recipient count", async ({ page }) => {
    await signIn(page, "coordinator");
    await page.goto("/coordinator/announcements");

    await expect(page.getByRole("heading", { name: "New announcement" })).toBeVisible();
    const previewBtn = page.getByRole("button", { name: /preview audience/i });
    await expect(previewBtn).toBeVisible();
    await previewBtn.click();

    await expect(page.getByText(/recipients? matched/i)).toBeVisible({ timeout: 10_000 });
  });
});
