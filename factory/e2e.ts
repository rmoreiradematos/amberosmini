/**
 * Run Playwright against a preview URL. Used by the factory after a card's
 * preview comes up, and by `bun run e2e` with PREVIEW_URL set (local preview,
 * Cursor cloud preview, or any deployed URL).
 */
export type E2eResult = { ok: boolean; output: string };

export async function runPreviewE2e(opts: {
  url: string;
  cwd: string;
  /** Extra env for the Playwright process. */
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<E2eResult> {
  const p = Bun.spawn(["bunx", "playwright", "test", "e2e/smoke.spec.ts", "--reporter=line"], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env, PREVIEW_URL: opts.url },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        try {
          p.kill();
        } catch {}
      }, opts.timeoutMs)
    : undefined;
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (timer) clearTimeout(timer);
  const output = [out, err].filter(Boolean).join("\n").trim();
  return { ok: code === 0, output: output.slice(-4000) };
}
