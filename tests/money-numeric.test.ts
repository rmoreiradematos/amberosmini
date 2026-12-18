import { beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { db } from "../server/db/client";
import { purchaseOrders } from "../server/db/schema";
import { create as createNegotiation } from "../server/modules/negotiation";
import { totalFromLines } from "../server/modules/purchasing";
import { freshDb } from "./helpers";

type Col = {
  column_name: string;
  data_type: string;
  numeric_precision: number | null;
  numeric_scale: number | null;
};

async function columns(schema: string, table: string, names: string[]): Promise<Map<string, Col>> {
  const r = await db().execute(sql`
    select column_name, data_type, numeric_precision, numeric_scale
    from information_schema.columns
    where table_schema = ${schema}
      and table_name = ${table}
      and column_name in (${sql.join(
        names.map((n) => sql`${n}`),
        sql`, `,
      )})
  `);
  const rows = (r as unknown as { rows: Col[] }).rows;
  return new Map(rows.map((row) => [row.column_name, row]));
}

beforeAll(freshDb);

describe("money and percentages are numeric, not real", () => {
  test("purchase_orders.total and share_pct use numeric with money/percent precision", async () => {
    const cols = await columns("purchasing", "purchase_orders", ["total", "share_pct"]);
    expect(cols.get("total")).toMatchObject({
      data_type: "numeric",
      numeric_precision: 14,
      numeric_scale: 2,
    });
    expect(cols.get("share_pct")).toMatchObject({
      data_type: "numeric",
      numeric_precision: 5,
      numeric_scale: 2,
    });
  });

  test("quotation_tiers prices and discounts are numeric; min_qty is integer", async () => {
    const cols = await columns("quotes", "quotation_tiers", ["min_qty", "unit_price", "discount_pct"]);
    expect(cols.get("min_qty")).toMatchObject({ data_type: "integer" });
    expect(cols.get("unit_price")).toMatchObject({
      data_type: "numeric",
      numeric_precision: 14,
      numeric_scale: 4,
    });
    expect(cols.get("discount_pct")).toMatchObject({
      data_type: "numeric",
      numeric_precision: 5,
      numeric_scale: 2,
    });
  });

  test("PO totals sum in integer cents so 0.1 + 0.2 is exact 0.3", () => {
    // Classic IEEE float trap: summing floats loses cents; cents math must not.
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(
      totalFromLines([
        { sku: "A", quantity: 1, unitPrice: 0.1 },
        { sku: "B", quantity: 1, unitPrice: 0.2 },
      ]),
    ).toBe(0.3);
  });

  test("purchase_orders.total stores exact cents from totalFromLines", async () => {
    const n = await createNegotiation({
      baseline: [{ sku: "PHS001-OBS-XL", quantity: 1, unitPrice: 0.1 }],
      emit: false,
    });
    const lines = [
      { sku: "PHS001-OBS-XL", quantity: 1, unitPrice: 0.1 },
      { sku: "OPP017-LGR-28-28", quantity: 1, unitPrice: 0.2 },
    ];
    const poId = "po_cents_check";
    const total = totalFromLines(lines);
    await db().insert(purchaseOrders).values({
      id: poId,
      negotiationId: n.id,
      supplierId: "sup_1",
      status: "issued",
      leadTimeDays: 50,
      paymentTerms: "33/33/33",
      instalments: [
        { pct: 33.34, when: "order" },
        { pct: 33.33, when: "production" },
        { pct: 33.33, when: "shipment" },
      ],
      lines,
      total,
      sharePct: 100,
    });

    expect(total).toBe(0.3);

    const r = await db().execute(sql`select total from purchasing.purchase_orders where id = ${poId}`);
    const [row] = (r as unknown as { rows: { total: string | number }[] }).rows;
    expect(Number(row!.total)).toBe(0.3);
  });
});
