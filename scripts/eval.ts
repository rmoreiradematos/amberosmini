/**
 * `bun run eval` — golden prompt evals against models from .env (or EVAL_MODEL).
 * Not part of `bun run check`; needs API keys and network for non-fake models.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { env } from "../server/env";
import { formatEvalTable, resolveEvalModels, runPromptEvals, writeEvalResults } from "../server/eval";
import { initDb } from "../server/db/client";
import { navigate } from "../server/modules/assistant";
import { loadCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";
import * as suppliers from "../server/modules/suppliers";

const outDir = join(import.meta.dir, "..", "eval-results");

async function main() {
  // Catalog/suppliers for ⌘K name loading; PGlite is enough for the harness.
  await initDb(process.env.DATABASE_URL?.startsWith("postgres") ? process.env.DATABASE_URL : "pglite://memory");
  await suppliers.seed();
  try {
    await loadCatalogCsv(await readCatalogFixture());
  } catch {
    // Catalog fixture may be missing locally; ⌘K still works on pages.
  }
  navigate.resetNames();

  const models = resolveEvalModels({
    evalModel: process.env.EVAL_MODEL,
    envModels: {
      MODEL_PARSER: env.MODEL_PARSER,
      MODEL_ASSISTANT: env.MODEL_ASSISTANT,
      MODEL_BRAND: env.MODEL_BRAND,
      MODEL_SUPPLIER: env.MODEL_SUPPLIER,
    },
  });

  console.log("Prompt evals");
  console.log(
    `  models: parser=${models.parser} assistant=${models.assistant} brand=${models.brand} supplier=${models.supplier}`,
  );
  if (process.env.EVAL_MODEL) console.log(`  EVAL_MODEL override: ${process.env.EVAL_MODEL}`);

  mkdirSync(outDir, { recursive: true });
  const report = await runPromptEvals({ models, outDir });
  const table = formatEvalTable(report);
  console.log("");
  console.log(table);

  const failed = report.cases.filter((c) => !c.pass);
  if (failed.length) {
    console.log(`Failed cases (${failed.length}):`);
    for (const f of failed) {
      console.log(`  - ${f.prompt}/${f.caseId} [${f.model}]: ${f.reason ?? "fail"}`);
    }
  }

  const written = writeEvalResults(report, outDir);
  console.log(`Wrote ${written.tablePath}`);
  console.log(`Wrote ${written.jsonPath}`);

  const allPass = report.cases.every((c) => c.pass);
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
