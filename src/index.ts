/**
 * Production entry for the app host. The host imports the default Hono app
 * (API + built UI). Running this file directly also listens on PORT, which is
 * how the local production preview starts. `bun dev` is unchanged.
 */
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../server/app";
import { initDb } from "../server/db/client";
import { env } from "../server/env";
import * as catalog from "../server/modules/catalog";
import { loadCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";
import * as suppliers from "../server/modules/suppliers";

const PUBLIC_DIR = join(process.cwd(), "public");

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

function databaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";
  if (url !== "") return url;
  if (published) throw new Error("DATABASE_URL is not set");
  return "pglite://.pglite";
}

let ready: Promise<void> | undefined;

function ensureReady(): Promise<void> {
  ready ??= (async () => {
    await initDb(databaseUrl());
    await suppliers.seed();
    if ((await catalog.count()) === 0) {
      try {
        const n = await loadCatalogCsv(await readCatalogFixture());
        console.log(`catalog: seeded ${n} products`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : "catalog fixture unavailable");
      }
    }
  })().catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  return ready;
}

function publicFile(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.split("/").includes("..")) return null;
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (rel === "") return join(PUBLIC_DIR, "index.html");
  const full = normalize(join(PUBLIC_DIR, rel));
  const root = normalize(PUBLIC_DIR);
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

async function serveUi(pathname: string): Promise<Response> {
  const file = publicFile(pathname);
  if (!file) return new Response("Bad path", { status: 400 });
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(file);
    const ext = extname(file).toLowerCase();
    const cache = ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable";
    return new Response(body, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": cache } });
  } catch {
    const leaf = pathname.split("/").pop() ?? "";
    if (leaf.includes(".")) return new Response("Not found", { status: 404 });
    const index = join(PUBLIC_DIR, "index.html");
    if (!existsSync(index)) return new Response("UI is not built", { status: 503 });
    const html = await readFile(index);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  }
}

const api = createApp();

const app = new Hono();

app.use("/api/*", async (_c, next) => {
  await ensureReady();
  await next();
});

app.all("/api/*", (c) => api.fetch(c.req.raw));

const ui = (c: { req: { url: string } }) => serveUi(new URL(c.req.url).pathname);
app.get("*", ui);
app.on("HEAD", "*", ui);

app.onError((err, c) => {
  const message = err instanceof Error ? err.message : "Request failed";
  const safe = /postgres:\/\/|GOOGLE_|API_KEY|api[_-]?key|secret|password|Bearer |AIza/i.test(message) ? "Request failed" : message.slice(0, 500);
  console.error(safe);
  return c.json({ error: safe }, 500);
});

export default app;

function shouldListen(): boolean {
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return false;
  if (import.meta.main) return true;
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (shouldListen()) {
  await ensureReady();
  // Bun serves a default-exported fetch handler itself. Node needs an explicit listener.
  if (typeof Bun === "undefined") {
    serve({ fetch: app.fetch, port: env.PORT, hostname: "0.0.0.0" }, (info) => {
      console.log(`http://127.0.0.1:${info.port}`);
    });
  }
}
