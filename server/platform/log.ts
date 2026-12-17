import { env } from "../env";

/** One JSON object per line on stdout (ADR-027). Prompts, completions and keys never go here. */
export type Level = "debug" | "info" | "warn" | "error";

const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogFields = Record<string, string | number | boolean | null>;

let min: Level = env.LOG_LEVEL;
let write: (line: string) => void = (line) => {
  process.stdout.write(`${line}\n`);
};

export function setLogLevel(level: Level) {
  min = level;
}

/** Tests capture lines instead of stdout. Pass null to restore stdout. */
export function setLogWriter(fn: ((line: string) => void) | null) {
  write = fn ?? ((line) => process.stdout.write(`${line}\n`));
}

const pending: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Same line, to OpenObserve, when OPENOBSERVE_URL is set. A down collector never breaks the request. */
function ship(line: string) {
  const url = env.OPENOBSERVE_URL?.replace(/\/$/, "");
  if (!url || !env.OPENOBSERVE_PASSWORD) return;
  pending.push(line);
  if (pending.length >= 20) {
    void flush(url);
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flush(url);
  }, 400);
}

async function flush(url: string) {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const batch = pending.splice(0, 50);
  if (!batch.length) return;
  const records = batch.map((line) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      return { msg: line };
    }
  });
  const token = btoa(`${env.OPENOBSERVE_USER}:${env.OPENOBSERVE_PASSWORD}`);
  try {
    await fetch(`${url}/api/${env.OPENOBSERVE_ORG}/${env.OPENOBSERVE_STREAM}/_json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${token}` },
      body: JSON.stringify(records),
    });
  } catch {
    // stdout already has the line
  }
}

export function log(level: Level, msg: string, fields: LogFields = {}) {
  if (RANK[level] < RANK[min]) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  write(line);
  ship(line);
}

/** Function-boundary log. Do not pass step results through here; that would bust Inngest memoisation. */
export async function traceInngest<T>(functionId: string, event: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    const value = await fn();
    log("info", "inngest function finished", { functionId, event, ok: true, durationMs: Math.round(performance.now() - started) });
    return value;
  } catch (err) {
    log("error", "inngest function failed", { functionId, event, ok: false, durationMs: Math.round(performance.now() - started) });
    throw err;
  }
}
