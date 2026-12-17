import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultFakeResponder, setFakeResponder } from "../server/ai/fake-model";
import { env } from "../server/env";
import {
  formatEvalTable,
  gradeBrandCounter,
  gradeCmdkIndex,
  gradeCosPlan,
  gradeExplanationNumbers,
  gradeParserMappings,
  gradeSupplierOffer,
  runPromptEvals,
  writeEvalResults,
  type EvalReport,
} from "../server/eval";
import { freshDb } from "./helpers";

/**
 * Prompt-eval harness (graders + runner) on the fake model — no network.
 * Real-model golden runs are `bun run eval` (needs API keys).
 */

beforeAll(freshDb);

afterEach(() => setFakeResponder(null));

const prevModels = {
  MODEL_BRAND: env.MODEL_BRAND,
  MODEL_SUPPLIER: env.MODEL_SUPPLIER,
  MODEL_PARSER: env.MODEL_PARSER,
  MODEL_ASSISTANT: env.MODEL_ASSISTANT,
};

afterEach(() => {
  Object.assign(env, prevModels);
});

describe("prompt eval graders", () => {
  test("parser grader passes when mapped fields match the expected labels", () => {
    const result = gradeParserMappings({
      expected: { "Cód.": "sku", Qtde: "quantity", "Vlr. Unitário": "unitPrice" },
      mapped: [
        { header: "Cód.", field: "sku" },
        { header: "Qtde", field: "quantity" },
        { header: "Vlr. Unitário", field: "unitPrice" },
      ],
    });
    expect(result.pass).toBe(true);
    expect(gradeParserMappings({
      expected: { "Cód.": "sku" },
      mapped: [{ header: "Cód.", field: "quantity" }],
    }).pass).toBe(false);
  });

  test("CoS planner grader accepts the expected tools and rejects tools outside the allowlist", () => {
    expect(
      gradeCosPlan({
        expectedTools: ["suppliers"],
        actualTools: ["suppliers"],
        allowedTools: ["find_products", "suppliers", "catalog_summary", "export_csv"],
      }).pass,
    ).toBe(true);
    expect(
      gradeCosPlan({
        expectedTools: ["suppliers"],
        actualTools: ["suppliers", "delete_database"],
        allowedTools: ["find_products", "suppliers", "catalog_summary", "export_csv"],
      }).pass,
    ).toBe(false);
  });

  test("⌘K grader accepts the expected destination URL or -1", () => {
    expect(gradeCmdkIndex({ expected: "/purchase-orders", index: 2, options: [{ url: "/" }, { url: "/products" }, { url: "/purchase-orders" }] }).pass).toBe(true);
    expect(gradeCmdkIndex({ expected: -1, index: -1, options: [{ url: "/" }] }).pass).toBe(true);
    expect(gradeCmdkIndex({ expected: "/products", index: 0, options: [{ url: "/" }] }).pass).toBe(false);
  });

  test("supplier grader requires submit_offer, baseline SKUs/qtys, and floor respect", () => {
    const baseline = [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 }];
    const ok = {
      calledSubmitOffer: true,
      offer: {
        supplierId: "sup_1" as const,
        leadTimeDays: 50,
        paymentTerms: "33/33/33",
        instalments: [{ pct: 100, when: "order" as const }],
        lines: [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 }],
      },
      baseline,
      floorBySku: { "PHS001-OBS-XL": 6.3 },
    };
    expect(gradeSupplierOffer(ok).pass).toBe(true);
    expect(gradeSupplierOffer({ ...ok, calledSubmitOffer: false }).pass).toBe(false);
    expect(
      gradeSupplierOffer({
        ...ok,
        offer: { ...ok.offer, lines: [{ sku: "INVENTED", quantity: 5000, unitPrice: 7 }] },
      }).pass,
    ).toBe(false);
    expect(
      gradeSupplierOffer({
        ...ok,
        offer: { ...ok.offer, lines: [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 1 }] },
      }).pass,
    ).toBe(false);
  });

  test("brand grader requires counter_offer; favour-lead-time asks shorter lead than price guidance", () => {
    const base = {
      calledCounterOffer: true,
      leadTimeGuidanceAskDays: 20,
      priceGuidanceAskDays: 40,
      supplierLeadTimeDays: 50,
    };
    expect(gradeBrandCounter(base).pass).toBe(true);
    expect(gradeBrandCounter({ ...base, calledCounterOffer: false }).pass).toBe(false);
    expect(gradeBrandCounter({ ...base, leadTimeGuidanceAskDays: 45 }).pass).toBe(false);
  });

  test("explanation grader requires every number in the text to appear in the recommendation input", () => {
    const input = "landedCostPerUnit=12.5 leadTimeDays=15 quality=4.7 share 60% weight 25.0%";
    expect(gradeExplanationNumbers({ text: "Award 60% at 15 days; landed $12.5; quality 4.7.", input }).pass).toBe(true);
    expect(gradeExplanationNumbers({ text: "Award 60% at 15 days; secret total 999.", input }).pass).toBe(false);
  });
});

describe("prompt eval runner (fake model)", () => {
  test("runs the golden set, prints a table, and writes eval-results/", async () => {
    Object.assign(env, {
      MODEL_BRAND: "fake",
      MODEL_SUPPLIER: "fake",
      MODEL_PARSER: "fake",
      MODEL_ASSISTANT: "fake",
    });

    let parserCalls = 0;
    let cosCalls = 0;
    let cmdkCalls = 0;
    const cmdkPrompts: string[] = [];
    setFakeResponder((call) => {
      if (/map the columns/i.test(call.system)) parserCalls++;
      if (/route a sourcing manager/i.test(call.system)) cosCalls++;
      if (/Pick the single destination/i.test(call.system)) {
        cmdkCalls++;
        cmdkPrompts.push(call.prompt);
      }
      return defaultFakeResponder(call);
    });

    const outDir = mkdtempSync(join(tmpdir(), "eval-results-"));
    try {
      const report: EvalReport = await runPromptEvals({
        outDir,
        models: {
          parser: "fake",
          assistant: "fake",
          brand: "fake",
          supplier: "fake",
        },
      });

      expect(parserCalls).toBeGreaterThan(0);
      expect(cosCalls).toBeGreaterThan(0);
      expect(cmdkCalls).toBeGreaterThan(0);
      expect(report.cases.length).toBeGreaterThan(10);
      expect(report.rows.length).toBe(6);
      expect(report.rows.every((r) => typeof r.passRate === "number")).toBe(true);
      expect(report.rows.every((r) => typeof r.latencyMs === "number")).toBe(true);
      expect(report.rows.every((r) => typeof r.costUsd === "number")).toBe(true);

      // Golden set must all pass on the fake model (don't wait for bun run eval).
      const failed = report.cases.filter((c) => !c.pass);
      expect(failed).toEqual([]);

      // not-a-place must send the original query into <typed>, not the stripped intent.
      expect(cmdkPrompts.some((p) => /sing a song about negotiations/i.test(p))).toBe(true);

      // Parser fallback must record real usage (not hard-coded zeros).
      const parserCases = report.cases.filter((c) => c.prompt === "parser-header-fallback");
      expect(parserCases.length).toBeGreaterThan(0);
      expect(parserCases.every((c) => c.inputTokens > 0 && c.outputTokens > 0)).toBe(true);

      const table = formatEvalTable(report);
      expect(table).toMatch(/prompt/i);
      expect(table).toMatch(/pass/i);
      expect(table).toMatch(/latency/i);

      const written = writeEvalResults(report, outDir);
      expect(readFileSync(written.tablePath, "utf8")).toContain("pass");
      expect(readFileSync(written.jsonPath, "utf8")).toContain("rows");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
