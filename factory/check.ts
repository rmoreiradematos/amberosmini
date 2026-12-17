import { withPendingMigration } from "./migrations";
import type { Check } from "./pipeline";

/**
 * `bun run check` in a worktree, with the fake models. A card branch carries no
 * migration, so its pending one is generated for the run and removed after.
 */
export const bunCheck: Check = (dir) =>
  withPendingMigration(dir, async () => {
    const p = Bun.spawn(["bun", "run", "check"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, MODEL_BRAND: "fake", MODEL_SUPPLIER: "fake", MODEL_PARSER: "fake", MODEL_ASSISTANT: "fake", INNGEST_DEV: "true" } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: code === 0, output: `${out}\n${err}` };
  });
