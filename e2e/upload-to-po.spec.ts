import { expect, test } from "@playwright/test";
import path from "node:path";

/**
 * Golden path (docs/BACKLOG.md): upload → resolve ambiguous SKU → start
 * negotiation → curveball → accept recommendation (Convert to PO) → PO list.
 *
 * Uses quotation_3.xlsx: it is the fixture with an ambiguous SKU (AP004-GLW-28)
 * and an unmatched line to exclude. quotation_1.xlsx has only exact matches, so
 * it cannot exercise the resolve step the acceptance criteria require.
 *
 * Run against a live stack with fake models:
 *   MODEL_*=fake bun dev
 *   bun run e2e
 */

const FIXTURE = path.resolve("fixtures/quotations/quotation_3.xlsx");

test("upload → resolve → negotiate → curveball → convert to PO → PO list", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /^quotes$/i })).toBeVisible({ timeout: 30_000 });

  // Upload
  await page.locator('input[type="file"]').setInputFiles(FIXTURE);
  await expect(page.getByRole("button", { name: /start negotiation/i })).toBeVisible({ timeout: 60_000 });

  // Resolve ambiguous SKU (AP004-GLW-28) and exclude the unmatched line
  const resolveSelect = page.getByLabel(/resolve ap004-glw-28/i);
  await expect(resolveSelect).toBeVisible();
  const firstSku = await resolveSelect.locator("option").nth(1).getAttribute("value");
  expect(firstSku).toBeTruthy();
  await resolveSelect.selectOption(firstSku!);

  const excludeBtn = page.getByRole("button", { name: /^exclude$/i }).first();
  await expect(excludeBtn).toBeVisible();
  await excludeBtn.click();

  await page.getByRole("button", { name: /each sku at its lower breakpoint/i }).click();
  await expect(page.getByTestId("quantity-confirmed")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: /start negotiation/i })).toBeEnabled({ timeout: 30_000 });
  await page.getByRole("button", { name: /start negotiation/i }).click();

  // Negotiation page
  await expect(page).toHaveURL(/\/negotiations\//, { timeout: 30_000 });
  await expect(page.getByText(/negotiation/i).first()).toBeVisible();

  // Curveball: wait for the capacity window after round 1
  const curveball = page.getByRole("button", { name: /supplier 2 can only fulfill 60%/i });
  await expect(curveball).toBeVisible({ timeout: 120_000 });
  await curveball.click();

  // Transcript should record the curveball
  await expect(page.getByText(/curveball/i).first()).toBeVisible({ timeout: 60_000 });

  // Accept recommendation → Convert to PO (status must be completed after curveball)
  await expect(page.getByText(/^completed$/i)).toBeVisible({ timeout: 120_000 });
  const convert = page.getByRole("button", { name: /convert to po/i });
  await expect(convert).toBeVisible({ timeout: 30_000 });
  await convert.click();

  // Lands on a PO detail (or the list); then open the PO list
  await expect(page).toHaveURL(/\/purchase-orders/, { timeout: 60_000 });
  await page.goto("/purchase-orders");
  await expect(page.getByRole("heading", { name: /^orders$/i })).toBeVisible();
  await expect(page.locator("table tbody tr").first()).toBeVisible({ timeout: 15_000 });
});
