import { expect, test } from "@playwright/test";

/** Smoke: the preview (or PREVIEW_URL) is up and the shell renders. */
test("home shows New quotation", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: /new quotation/i })).toBeVisible({ timeout: 15_000 });
});

/** Card: Chief of Staff docks beside Orders without leaving the page. */
test("Orders: dock opens beside the page and closes without changing the URL", async ({ page }) => {
  await page.goto("/purchase-orders");
  await expect(page.getByRole("heading", { name: /purchase orders/i })).toBeVisible({ timeout: 15_000 });

  await page.getByRole("button", { name: "Open Chief of Staff" }).click();
  await expect(page.getByTestId("chief-dock")).toBeVisible();
  await expect(page.getByRole("heading", { name: /purchase orders/i })).toBeVisible();
  await expect(page.getByLabel("Message the Chief of Staff")).toBeVisible();
  await expect(page.getByTestId("chief-dock-page")).toHaveText("Orders");

  await page.getByRole("button", { name: "Close Chief of Staff" }).click();
  await expect(page.getByTestId("chief-dock")).toHaveCount(0);
  await expect(page).toHaveURL(/\/purchase-orders\/?$/);
});
