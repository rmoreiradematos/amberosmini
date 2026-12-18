import { expect, test } from "@playwright/test";
import path from "node:path";

/**
 * Full challenge compliance E2E golden path:
 * 1. Upload quotation_3.xlsx
 * 2. Resolve ambiguous SKU (AP004-GLW-28)
 * 3. Exclude unmatched SKU
 * 4. Confirm purchase quantities
 * 5. Set guidance note
 * 6. Start negotiation
 * 7. Verify bilateral participation of all 3 suppliers
 * 8. Trigger Supplier 2 capacity reduction to 60%
 * 9. Wait for final recommendation
 * 10. Capture recommended suppliers, quantities & commercial terms
 * 11. Confirm and convert recommendation into Purchase Order(s)
 * 12. Verify persisted Purchase Orders via API & UI
 * 13. Verify Supplier 2 does not exceed 60% capacity on any SKU
 * 14. Verify exact quantity conservation per SKU
 * 15. Verify POs match FinalRecommendation exactly
 * 16. Verify PO list and navigation back to source negotiation
 *
 * Run against a live stack in deterministic fake mode:
 *   MODEL_BRAND=fake MODEL_SUPPLIER=fake MODEL_PARSER=fake bun dev
 *   bun run e2e
 */

const FIXTURE = path.resolve("fixtures/quotations/quotation_3.xlsx");
const GUIDANCE = "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.";

type NegotiationDetailApi = {
  id: string;
  status: string;
  currency: string;
  guidanceNote: string;
  baseline: Array<{ sku: string; quantity: number; unitPrice: number; listUnitPrice?: number; discountPct?: number }>;
  supplierCapacities: Record<string, number>;
  offers: Array<{ supplierId: string; speaker: string; round: number }>;
  transcriptBySupplier: Record<string, Array<{ speaker: string }>>;
  finalRecommendation: {
    recommendationId: string;
    version: number;
    status: "feasible" | "no_feasible_award";
    kind: "single" | "split" | "none";
    currency: string;
    totalCost: number;
    reasoning: string;
    awards: Array<{
      supplierId: string;
      supplierName: string;
      sharePct: number;
      leadTimeDays: number;
      paymentTerms: string;
      total: number;
      lines: Array<{ sku: string; quantity: number; unitPrice: number }>;
    }>;
  } | null;
};

type PurchaseOrderApi = {
  id: string;
  negotiationId: string;
  supplierId: string;
  status: string;
  leadTimeDays: number;
  paymentTerms: string;
  total: number;
  sharePct: number;
  currency: string;
  recommendationId: string | null;
  lines: Array<{ sku: string; quantity: number; unitPrice: number }>;
};

test("upload → resolve → guidance → bilateral negotiate → 60% curveball → commercial PO verification → PO list & trace back", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /^quotations$/i })).toBeVisible({ timeout: 30_000 });

  // 1. Upload quotation_3.xlsx
  await page.locator('input[type="file"]').setInputFiles(FIXTURE);
  await expect(page.getByRole("button", { name: /start negotiation/i })).toBeVisible({ timeout: 60_000 });

  // 2. Resolve ambiguous SKU (AP004-GLW-28)
  const resolveSelect = page.getByLabel(/resolve ap004-glw-28/i);
  await expect(resolveSelect).toBeVisible();
  const firstSku = await resolveSelect.locator("option").nth(1).getAttribute("value");
  expect(firstSku).toBeTruthy();
  await resolveSelect.selectOption(firstSku!);

  // 3. Exclude unmatched SKU
  const excludeBtn = page.getByRole("button", { name: /^exclude$/i }).first();
  await expect(excludeBtn).toBeVisible();
  await excludeBtn.click();

  // 3b. Explicitly acknowledge blocking conflicting-tier notice on quotation_3
  const ackBtn = page.getByRole("button", { name: /acknowledge conflicting-tier/i });
  await expect(ackBtn).toBeVisible({ timeout: 15_000 });
  await ackBtn.click();

  // 4. Confirm purchase quantities
  await page.getByRole("button", { name: /each sku at its lower breakpoint/i }).click();
  await expect(page.getByTestId("quantity-confirmed")).toBeVisible({ timeout: 30_000 });

  // 5. Set guidance note
  const guidanceInput = page.locator("textarea").first();
  await expect(guidanceInput).toBeVisible();
  await guidanceInput.fill(GUIDANCE);

  // 6. Start negotiation (saves guidance atomically without onBlur race)
  const startBtn = page.getByRole("button", { name: /start negotiation/i });
  await expect(startBtn).toBeEnabled({ timeout: 30_000 });
  await startBtn.click();

  // Negotiation page
  await expect(page).toHaveURL(/\/negotiations\/([a-f0-9-]+)/, { timeout: 30_000 });
  const negotiationId = page.url().match(/\/negotiations\/([^/?#]+)/)?.[1];
  expect(negotiationId).toBeTruthy();

  // 8. Verify both explicit Round-1 decision actions exist, then trigger Supplier 2 capacity reduction to 60%
  const curveball = page.getByRole("button", { name: /supplier 2 can only fulfill 60%/i });
  const continueBtn = page.getByRole("button", { name: /continue without capacity changes/i });
  await expect(curveball).toBeVisible({ timeout: 120_000 });
  await expect(continueBtn).toBeVisible();
  await curveball.click();

  // Curveball recorded & negotiation completes
  await expect(page.getByText(/curveball/i).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^completed$/i)).toBeVisible({ timeout: 120_000 });

  // 9. Final Recommendation card visible with explanation and trade-offs
  const recCard = page.getByTestId("final-recommendation");
  await expect(recCard).toBeVisible({ timeout: 30_000 });

  // 7 & 10. Verify via API: all 3 suppliers participated bilaterally, baseline uses net price (42.75), and FinalRecommendation respects 60%
  const negRes = await request.get(`/api/negotiations/${negotiationId}`);
  expect(negRes.ok()).toBe(true);
  const negDetail = (await negRes.json()) as NegotiationDetailApi;

  expect(negDetail.guidanceNote).toBe(GUIDANCE);
  expect(negDetail.supplierCapacities.sup_2).toBe(60);

  // Verify net discounted baseline for OPP017-LGR-28-28 (45.00 - 5% = 42.75)
  const oppBaseline = negDetail.baseline.find((l) => l.sku === "OPP017-LGR-28-28");
  expect(oppBaseline).toBeDefined();
  expect(oppBaseline!.unitPrice).toBe(42.75);

  // Verify all 3 suppliers participated bilaterally (opening + brand counter + round-2 revision)
  for (const supId of ["sup_1", "sup_2", "sup_3"]) {
    const supOffers = negDetail.offers.filter((o) => o.supplierId === supId);
    expect(supOffers.some((e) => e.speaker === "supplier" && e.round === 1)).toBe(true);
    expect(supOffers.some((e) => e.speaker === "brand" && e.round === 1)).toBe(true);
    expect(supOffers.some((e) => e.speaker === "supplier" && e.round === 2)).toBe(true);
    expect((negDetail.transcriptBySupplier[supId] ?? []).length).toBeGreaterThanOrEqual(3);
  }

  const rec = negDetail.finalRecommendation!;
  expect(rec).not.toBeNull();
  expect(rec.status).toBe("feasible");
  expect(rec.reasoning.length).toBeGreaterThan(20);
  const recS2 = rec.awards.find((a) => a.supplierId === "sup_2");
  if (recS2) {
    expect(recS2.sharePct).toBeLessThanOrEqual(60);
  }

  // 11. Convert recommendation into Purchase Order via confirmation modal
  const convert = page.getByRole("button", { name: /convert to po/i });
  await expect(convert).toBeVisible({ timeout: 30_000 });
  await convert.click();

  const dialog = page.getByTestId("po-confirm-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: /confirm & issue po/i }).click();

  // Lands on issued PO detail page
  await expect(page).toHaveURL(/\/purchase-orders\/[^/]+$/, { timeout: 60_000 });
  await expect(page.getByText(/purchase order/i).first()).toBeVisible();

  // 12, 13, 14, 15. Verify persisted Purchase Orders commercially via API
  const allPosRes = await request.get("/api/purchase-orders");
  expect(allPosRes.ok()).toBe(true);
  const allPos = (await allPosRes.json()) as PurchaseOrderApi[];
  const issuedPos = allPos.filter((p) => p.negotiationId === negotiationId);

  expect(issuedPos).toHaveLength(rec.awards.length);

  // Every PO matches its FinalRecommendation award exactly
  for (const award of rec.awards) {
    const po = issuedPos.find((p) => p.supplierId === award.supplierId);
    expect(po).toBeDefined();
    expect(po!.status).toBe("issued");
    expect(po!.sharePct).toBe(award.sharePct);
    expect(po!.leadTimeDays).toBe(award.leadTimeDays);
    expect(po!.paymentTerms).toBe(award.paymentTerms);
    expect(po!.currency).toBe(rec.currency);
    expect(po!.recommendationId).toBe(rec.recommendationId);
    expect(po!.total).toBe(award.total);
    expect(po!.lines).toEqual(award.lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })));
  }

  // Supplier 2 NEVER exceeds 60% capacity on any SKU, and total allocated quantities === baseline demand exactly
  const s2Po = issuedPos.find((p) => p.supplierId === "sup_2");
  for (const base of negDetail.baseline) {
    const s2Qty = s2Po?.lines.find((l) => l.sku === base.sku)?.quantity ?? 0;
    expect(s2Qty).toBeLessThanOrEqual(Math.floor(base.quantity * 0.6));

    const totalAllocated = issuedPos.reduce(
      (sum, po) => sum + (po.lines.find((l) => l.sku === base.sku)?.quantity ?? 0),
      0,
    );
    expect(totalAllocated).toBe(base.quantity);
  }

  // 16. Verify PO list and navigate back to source negotiation
  await page.getByRole("link", { name: /all orders/i }).click();
  await expect(page).toHaveURL(/\/purchase-orders$/);
  await expect(page.getByRole("heading", { name: /^purchase orders$/i })).toBeVisible();
  await expect(page.locator("table tbody tr").first()).toBeVisible({ timeout: 15_000 });

  // Open first issued PO from list and click back to source negotiation
  await page.goto(`/purchase-orders/${issuedPos[0]!.id}`);
  await page.getByRole("link", { name: /back to source negotiation/i }).click();
  await expect(page).toHaveURL(new RegExp(`/negotiations/${negotiationId}$`), { timeout: 15_000 });
  await expect(page.getByText(/^converted$/i)).toBeVisible({ timeout: 15_000 });
});
