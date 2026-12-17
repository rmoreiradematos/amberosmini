import { beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../server/app";
import { parsedShape, type Quotation } from "../server/modules/quotes";
import { freshDb } from "./helpers";

const fixture = async (n: number) => {
  const file = Bun.file(new URL(`../fixtures/quotations/quotation_${n}.xlsx`, import.meta.url));
  if (!(await file.exists())) throw new Error(`fixtures/quotations/quotation_${n}.xlsx is missing.`);
  return file;
};

async function postQuotation(file: Bun.BunFile, name?: string) {
  const form = new FormData();
  const base = name ?? file.name?.split("/").pop() ?? "quotation.xlsx";
  form.append("file", new File([await file.arrayBuffer()], base.endsWith(".xlsx") ? base : `${base}.xlsx`));
  return createApp().request("/api/quotations", { method: "POST", body: form });
}

let uploaded: Quotation[] = [];

beforeAll(async () => {
  await freshDb();
  uploaded = [];
  for (const n of [1, 2, 3, 4]) {
    const res = await postQuotation(await fixture(n));
    if (res.status !== 201) throw new Error(`quotation_${n}: ${res.status} ${await res.text()}`);
    uploaded.push((await res.json()) as Quotation);
  }
});

describe("POST /api/quotations", () => {
  test("rejects a non-XLSX file with a clear error", async () => {
    const form = new FormData();
    form.append("file", new File(["not a spreadsheet"], "notes.txt", { type: "text/plain" }));
    const res = await createApp().request("/api/quotations", { method: "POST", body: form });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(".xlsx");
  });

  for (const n of [1, 2, 3, 4]) {
    test(`quotation_${n}.xlsx matches tests/fixtures/quotation_${n}.json`, async () => {
      const body = uploaded[n - 1]!;
      const golden = (await Bun.file(new URL(`./fixtures/quotation_${n}.json`, import.meta.url)).json()) as ReturnType<typeof parsedShape>;
      expect(parsedShape(body)).toEqual(golden);

      const byId = await createApp().request(`/api/quotations/${body.id}`);
      expect(byId.status).toBe(200);
      expect(parsedShape((await byId.json()) as Quotation)).toEqual(golden);
    });
  }

  test("catalog matching flags corrections, ambiguity and unmatched SKUs", () => {
    const q3 = uploaded[2]!;
    const mb013 = q3.lines.find((l) => l.rawSku === "MB013-0BS-XL");
    expect(mb013?.match).toEqual({ status: "corrected", sku: "MB013-OBS-XL", candidates: [], reason: expect.stringContaining("MB013-OBS-XL") });

    const ap004 = q3.lines.find((l) => l.rawSku === "AP004-GLW-28");
    expect(ap004?.match.status).toBe("ambiguous");
    expect(ap004?.match.candidates!.length).toBeGreaterThan(1);

    const aq009 = q3.lines.find((l) => l.rawSku === "AQ009-0BS-XS");
    expect(aq009?.match.status).toBe("unmatched");
  });

  test("GET /api/quotations lists every upload", async () => {
    const res = await createApp().request("/api/quotations");
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { id: string; fileName: string; lineCount: number }[];
    expect(rows.length).toBe(4);
    expect(rows.every((r) => r.lineCount > 0)).toBe(true);
  });

  test("GET /api/quotations/:id returns 404 for an unknown id", async () => {
    const res = await createApp().request("/api/quotations/does-not-exist");
    expect(res.status).toBe(404);
  });
});