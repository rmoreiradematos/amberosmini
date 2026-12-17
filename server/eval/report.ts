import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalCaseResult, EvalReport, EvalRow } from "./types";

export function aggregateRows(cases: EvalCaseResult[]): EvalRow[] {
  const byKey = new Map<string, EvalCaseResult[]>();
  for (const c of cases) {
    const key = `${c.prompt}\0${c.model}`;
    const list = byKey.get(key) ?? [];
    list.push(c);
    byKey.set(key, list);
  }
  const rows: EvalRow[] = [];
  for (const [, list] of byKey) {
    const first = list[0]!;
    const passed = list.filter((c) => c.pass).length;
    rows.push({
      prompt: first.prompt,
      model: first.model,
      passRate: list.length ? passed / list.length : 0,
      passed,
      total: list.length,
      latencyMs: avg(list.map((c) => c.latencyMs)),
      costUsd: sum(list.map((c) => c.costUsd)),
      inputTokens: sum(list.map((c) => c.inputTokens)),
      outputTokens: sum(list.map((c) => c.outputTokens)),
    });
  }
  return rows.sort((a, b) => a.prompt.localeCompare(b.prompt) || a.model.localeCompare(b.model));
}

export function formatEvalTable(report: EvalReport): string {
  const header = ["prompt", "model", "pass", "latency_ms", "cost_usd", "tokens_in", "tokens_out"];
  const lines = [header.join("\t")];
  for (const r of report.rows) {
    lines.push(
      [
        r.prompt,
        r.model,
        `${(r.passRate * 100).toFixed(0)}% (${r.passed}/${r.total})`,
        r.latencyMs.toFixed(0),
        r.costUsd.toFixed(4),
        String(r.inputTokens),
        String(r.outputTokens),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function writeEvalResults(report: EvalReport, outDir: string): { tablePath: string; jsonPath: string } {
  mkdirSync(outDir, { recursive: true });
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const tablePath = join(outDir, `eval-${stamp}.txt`);
  const jsonPath = join(outDir, `eval-${stamp}.json`);
  writeFileSync(tablePath, formatEvalTable(report));
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  // Stable names for the latest run (handy in PRs).
  writeFileSync(join(outDir, "latest.txt"), formatEvalTable(report));
  writeFileSync(join(outDir, "latest.json"), `${JSON.stringify(report, null, 2)}\n`);
  return { tablePath, jsonPath };
}

function avg(ns: number[]): number {
  return ns.length ? sum(ns) / ns.length : 0;
}

function sum(ns: number[]): number {
  return ns.reduce((a, b) => a + b, 0);
}
