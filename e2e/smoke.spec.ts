import { expect, test } from "@playwright/test";

/** Smoke: the preview (or PREVIEW_URL) is up and the shell renders. */
test("home shows New quotation", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: /new quotation/i })).toBeVisible({ timeout: 15_000 });
});
