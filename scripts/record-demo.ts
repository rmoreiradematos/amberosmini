/**
 * Reproducible Playwright walkthrough recorder for AmberOS mini.
 *
 * Usage:
 *   bun run demo:record
 *
 * Runs the real stack locally in deterministic fake-model mode (MODEL_*=fake,
 * zero external/paid API calls), drives all 18 steps of the happy path at
 * 1920x1080 with natural pacing and smooth scrolling, and exports:
 *   artifacts/demo/amberos-happy-path.mp4 (falls back to .webm if ffmpeg is absent)
 */
import { chromium, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { env as baseEnv } from "../server/env";

const ROOT = path.resolve(import.meta.dir, "..");
const ARTIFACTS_DIR = path.join(ROOT, "artifacts", "demo");
const MP4_OUT = path.join(ARTIFACTS_DIR, "amberos-happy-path.mp4");
const WEBM_OUT = path.join(ARTIFACTS_DIR, "amberos-happy-path.webm");
const FIXTURE = path.join(ROOT, "fixtures", "quotations", "quotation_3.xlsx");
const GUIDANCE = "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.";

const API_PORT = Number(process.env.DEMO_API_PORT ?? 3099);
const INNGEST_PORT = Number(process.env.DEMO_INNGEST_PORT ?? 8292);
const WEB_PORT = Number(process.env.DEMO_WEB_PORT ?? 5199);

const DEMO_DB_NAME = "amberos_demo_tmp";
const DEMO_DB_URL = (() => {
  const u = new URL(baseEnv.DATABASE_URL);
  u.pathname = `/${DEMO_DB_NAME}`;
  return u.toString();
})();

const FAKE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: DEMO_DB_URL,
  PORT: String(API_PORT),
  API_PORT: String(API_PORT),
  MODEL_BRAND: "fake",
  MODEL_SUPPLIER: "fake",
  MODEL_PARSER: "fake",
  MODEL_ASSISTANT: "fake",
  INNGEST_DEV: "1",
  INNGEST_BASE_URL: `http://127.0.0.1:${INNGEST_PORT}`,
  WEB_PORT: String(WEB_PORT),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForUrl(url: string, timeoutMs = 45_000, predicate?: (body: string) => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        const text = await res.text();
        if (!predicate || predicate(text)) return;
      }
    } catch {
      /* not up yet */
    }
    await sleep(350);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function smoothScrollTo(page: Page, y: number, durationMs = 900): Promise<void> {
  await page.evaluate(
    async ({ targetY, duration }) => {
      const scroller =
        document.querySelector("main") ?? document.scrollingElement ?? document.documentElement;
      const startY = scroller.scrollTop;
      const delta = targetY - startY;
      const start = performance.now();
      await new Promise<void>((resolve) => {
        function frame(now: number) {
          const t = Math.min(1, (now - start) / duration);
          const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          scroller.scrollTop = startY + delta * eased;
          if (t < 1) requestAnimationFrame(frame);
          else resolve();
        }
        requestAnimationFrame(frame);
      });
    },
    { targetY: y, duration: durationMs },
  );
}

async function smoothScrollIntoView(page: Page, selector: string, durationMs = 800): Promise<void> {
  const targetY = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const scroller = document.querySelector("main") ?? document.scrollingElement ?? document.documentElement;
    if (!el || !scroller) return null;
    const elRect = el.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    return Math.max(0, scroller.scrollTop + (elRect.top - scrollerRect.top) - 96);
  }, selector);
  if (targetY !== null) {
    await smoothScrollTo(page, targetY, durationMs);
  }
}

async function ensureDatabaseReady(): Promise<void> {
  console.log(`[demo] Provisioning isolated disposable Postgres database (${DEMO_DB_NAME})...`);
  const adminUrl = new URL(baseEnv.DATABASE_URL);
  adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DEMO_DB_NAME}' AND pid <> pg_backend_pid()`);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${DEMO_DB_NAME}"`);
    await admin.unsafe(`CREATE DATABASE "${DEMO_DB_NAME}"`);
  } finally {
    await admin.end();
  }
  const seed = spawnSync("bun", ["scripts/seed-catalog.ts"], {
    cwd: ROOT,
    env: FAKE_ENV,
    stdio: "inherit",
  });
  if (seed.status !== 0) {
    throw new Error("Failed to seed catalog before demo recording.");
  }
}

function startService(name: string, cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(cmd, args, {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line && !line.includes("ExperimentalWarning")) {
      // Never print secrets or full env; only short operational messages.
      if (process.env.DEMO_VERBOSE === "1") console.error(`[${name}] ${line}`);
    }
  });
  return child;
}

async function main(): Promise<void> {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const rawVideoDir = path.join(ARTIFACTS_DIR, ".raw");
  fs.rmSync(rawVideoDir, { recursive: true, force: true });
  fs.mkdirSync(rawVideoDir, { recursive: true });

  const children: ChildProcess[] = [];
  const externalUrl = process.env.DEMO_URL;
  let baseUrl = externalUrl ?? `http://127.0.0.1:${WEB_PORT}`;

  try {
    if (!externalUrl) {
      await ensureDatabaseReady();

      console.log(`[demo] Starting API (:${API_PORT}), Inngest Dev (:${INNGEST_PORT}), and Vite (:${WEB_PORT}) in MODEL_*=fake mode...`);
      children.push(startService("api", "bun", ["server/index.ts"], FAKE_ENV));
      await waitForUrl(
        `http://127.0.0.1:${API_PORT}/api/health`,
        45_000,
        (body) => body.includes('"ok":true') && body.includes('"modelMode":"fake"'),
      );

      children.push(
        startService(
          "inngest",
          "bunx",
          [
            "inngest-cli",
            "dev",
            "-p",
            String(INNGEST_PORT),
            "--connect-gateway-port",
            String(INNGEST_PORT + 1),
            "-u",
            `http://127.0.0.1:${API_PORT}/api/inngest`,
            "--no-discovery",
          ],
          FAKE_ENV,
        ),
      );
      await waitForUrl(`http://127.0.0.1:${INNGEST_PORT}/`, 45_000);

      children.push(
        startService(
          "web",
          "bunx",
          ["vite", "--config", "web/vite.config.ts", "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort", "--bypass-lock"],
          FAKE_ENV,
        ),
      );
      await waitForUrl(`http://127.0.0.1:${WEB_PORT}/`, 45_000);
      // Give Inngest a brief beat to finish initial app sync.
      await sleep(1500);
    } else {
      console.log(`[demo] Using external app at ${externalUrl}`);
      await waitForUrl(`${externalUrl}/api/health`, 30_000, (body) => body.includes('"ok":true'));
    }

    console.log("[demo] Launching Chromium at 1920x1080 and recording walkthrough...");
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      recordVideo: { dir: rawVideoDir, size: { width: 1920, height: 1080 } },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);

    // 1. Open application
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /^quotes$/i }).waitFor({ state: "visible" });
    await sleep(1800);

    // 2. Upload quotation_3.xlsx
    await page.locator('input[type="file"]').setInputFiles(FIXTURE);
    await page.getByRole("button", { name: /start negotiation/i }).waitFor({ state: "visible", timeout: 60_000 });
    await sleep(2000);

    // 3. View extracted products, net discounted prices, and catalog matching issues
    await smoothScrollTo(page, 280, 900);
    await sleep(2000);
    await smoothScrollTo(page, 0, 700);
    await sleep(1000);

    // 4. Resolve ambiguous SKU (AP004-GLW-28)
    const resolveSelect = page.getByLabel(/resolve ap004-glw-28/i);
    await resolveSelect.waitFor({ state: "visible" });
    await resolveSelect.scrollIntoViewIfNeeded();
    await sleep(1000);
    const firstSku = await resolveSelect.locator("option").nth(1).getAttribute("value");
    if (!firstSku) throw new Error("No candidate SKU found for AP004-GLW-28");
    await resolveSelect.selectOption(firstSku);
    await sleep(1500);

    // 5. Exclude unmatched product
    const excludeBtn = page.getByRole("button", { name: /^exclude$/i }).first();
    await excludeBtn.waitFor({ state: "visible" });
    await excludeBtn.scrollIntoViewIfNeeded();
    await sleep(900);
    await excludeBtn.click();
    await sleep(1500);

    // 6. Confirm purchase quantities
    const qtyBtn = page.getByRole("button", { name: /each sku at its lower breakpoint/i });
    await qtyBtn.waitFor({ state: "visible" });
    await qtyBtn.scrollIntoViewIfNeeded();
    await sleep(1000);
    await qtyBtn.click();
    await page.getByTestId("quantity-confirmed").waitFor({ state: "visible", timeout: 30_000 });
    await sleep(1800);

    // 7. Enter guidance note at natural typing speed
    const textarea = page.locator("textarea").first();
    await textarea.scrollIntoViewIfNeeded();
    await textarea.click();
    await sleep(500);
    await textarea.pressSequentially(GUIDANCE, { delay: 32 });
    await textarea.blur();
    await sleep(2000);

    // 8. Start negotiation
    await smoothScrollTo(page, 0, 800);
    await sleep(800);
    const startBtn = page.getByRole("button", { name: /start negotiation/i });
    await startBtn.waitFor({ state: "visible" });
    await startBtn.click();
    await page.waitForURL(/\/negotiations\/[^/]+$/, { timeout: 30_000 });
    const negotiationUrl = page.url();
    await sleep(1500);

    // 9 & 10. Wait for Round 1 bilateral offers + Brand Agent counter-offers across all 3 suppliers
    const curveballBtn = page.getByRole("button", { name: /supplier 2 can only fulfill 60%/i });
    await curveballBtn.waitFor({ state: "visible", timeout: 120_000 });
    await sleep(1600);

    // Inspect each supplier's Round 1 bilateral thread (opening offer + Brand Agent counter-offer)
    await smoothScrollTo(page, 300, 800);
    for (const supLabel of [/supplier 1/i, /supplier 2/i, /supplier 3/i]) {
      const tab = page.getByRole("tab", { name: supLabel });
      if (await tab.isVisible()) {
        await tab.click();
        await sleep(1800);
      }
    }

    // 11. Apply Supplier 2 60% capacity curveball
    await smoothScrollTo(page, 0, 800);
    await sleep(1200);
    await curveballBtn.click();

    // 12. Re-evaluation & Round 2 adaptive negotiation
    await page.getByText(/curveball/i).first().waitFor({ state: "visible", timeout: 60_000 });
    await sleep(1800);
    await page.getByText(/^completed$/i).waitFor({ state: "visible", timeout: 120_000 });
    await sleep(2000);

    // 13 & 14. Present Final Recommendation, multi-criteria score table, SKU allocations, explanation & trade-offs
    await page.getByTestId("final-recommendation").waitFor({ state: "visible", timeout: 30_000 });
    await smoothScrollIntoView(page, '[data-testid="final-recommendation"]', 900);
    await sleep(3500);
    await smoothScrollTo(page, 620, 1000);
    await sleep(3000);

    // Briefly show updated Round 2 bilateral transcripts for Supplier 2 (60% cap) and Supplier 3 (40% absorption)
    await smoothScrollTo(page, 1050, 900);
    for (const supLabel of [/supplier 2/i, /supplier 3/i]) {
      const tab = page.getByRole("tab", { name: supLabel });
      if (await tab.isVisible()) {
        await tab.click();
        await sleep(2200);
      }
    }

    // 15. Confirm and convert to Purchase Order
    await smoothScrollTo(page, 0, 900);
    await sleep(1000);
    await page.getByRole("button", { name: /convert to po/i }).click();
    await page.getByTestId("po-confirm-dialog").waitFor({ state: "visible", timeout: 15_000 });
    await sleep(3000);
    await page.getByRole("button", { name: /confirm & issue po/i }).click();

    // 16. View issued Purchase Order detail
    await page.waitForURL(/\/purchase-orders\/[^/]+$/, { timeout: 60_000 });
    await page.getByText(/purchase order/i).first().waitFor({ state: "visible" });
    await sleep(2500);
    await smoothScrollTo(page, 360, 900);
    await sleep(2200);
    await smoothScrollTo(page, 0, 700);
    await sleep(1000);

    // 17. List all Purchase Orders
    await page.getByRole("link", { name: /all orders/i }).click();
    await page.waitForURL(/\/purchase-orders$/, { timeout: 15_000 });
    await page.getByRole("heading", { name: /^orders$/i }).waitFor({ state: "visible" });
    await sleep(2500);

    // 18. Open the second split PO from the list and navigate back to source negotiation
    const orderLinks = page.locator('table tbody tr a[href^="/purchase-orders/"]');
    const count = await orderLinks.count();
    await (count > 1 ? orderLinks.nth(1) : orderLinks.first()).click();
    await page.waitForURL(/\/purchase-orders\/[^/]+$/, { timeout: 15_000 });
    await sleep(1800);
    await page.getByRole("link", { name: /back to source negotiation/i }).click();
    await page.waitForURL(negotiationUrl, { timeout: 15_000 });
    await page.getByText(/^converted$/i).waitFor({ state: "visible", timeout: 15_000 });
    await sleep(2500);

    const video = page.video();
    await context.close();
    await browser.close();

    if (!video) throw new Error("Playwright did not produce a video handle.");
    const recordedWebm = await video.path();
    if (!fs.existsSync(recordedWebm)) throw new Error(`Recorded WebM missing at ${recordedWebm}`);

    // Convert to MP4 (H.264, yuv420p, faststart) if ffmpeg is available; otherwise keep WebM.
    const ffmpegCheck = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
    let finalPath = WEBM_OUT;
    if (ffmpegCheck.status === 0) {
      console.log("[demo] Encoding MP4 (H.264 1920x1080 yuv420p)...");
      const conv = spawnSync(
        "ffmpeg",
        [
          "-y",
          "-i",
          recordedWebm,
          "-c:v",
          "libx264",
          "-preset",
          "medium",
          "-crf",
          "20",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          MP4_OUT,
        ],
        { stdio: "inherit" },
      );
      if (conv.status !== 0) throw new Error("ffmpeg failed while encoding MP4.");
      finalPath = MP4_OUT;
    } else {
      fs.copyFileSync(recordedWebm, WEBM_OUT);
      finalPath = WEBM_OUT;
    }

    fs.rmSync(rawVideoDir, { recursive: true, force: true });

    const stat = fs.statSync(finalPath);
    console.log(`[demo] Saved video: ${finalPath} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);

    const probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,codec_name:format=duration",
        "-of",
        "default=noprint_wrappers=1",
        finalPath,
      ],
      { encoding: "utf8" },
    );
    if (probe.status === 0) {
      console.log(`[demo] Video metadata:\n${probe.stdout.trim()}`);
    }
  } finally {
    for (const child of children) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
    }
  }
}

main().catch((err) => {
  console.error("[demo] Recording failed:", err);
  process.exit(1);
});
