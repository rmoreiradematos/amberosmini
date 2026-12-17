/**
 * Browser side of server/platform/log.ts. There is no second logger:
 * every event is posted to /api/logs and written by that function.
 * LOG_LEVEL on the server decides which lines reach stdout.
 */

export type Level = "debug" | "info" | "warn" | "error";
export type Fields = Record<string, string | number | boolean | null>;
export type ClientEvent = { time: string; level: Level; msg: string; fields: Fields };

const SECRET = /prompt|content|text|body|file|bytes|key|token|secret|password|authorization|completion/i;
const buffer: ClientEvent[] = [];
const listeners = new Set<() => void>();
let pending: ClientEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function clean(fields: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SECRET.test(key)) continue;
    out[key] = typeof value === "string" ? value.slice(0, 200) : value;
  }
  return out;
}

export function clientLog(level: Level, msg: string, fields: Fields = {}) {
  const event: ClientEvent = { time: new Date().toISOString(), level, msg: msg.slice(0, 160), fields: clean(fields) };
  buffer.push(event);
  if (buffer.length > 80) buffer.shift();
  for (const listener of listeners) listener();
  pending.push(event);
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const batch = pending.splice(0, 20);
    if (!batch.length) return;
    void fetch("/api/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch.map(({ level, msg, fields }) => ({ level, msg, fields })) }),
    }).catch(() => {});
  }, 400);
}

export function recentLogs(): ClientEvent[] {
  return buffer;
}

export function subscribeLogs(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Page label for the activity line. Detail routes stay distinct from their lists. */
export function pageLabel(path: string): string {
  if (path === "/") return "Quotes";
  if (path.startsWith("/quotations/")) return "Quote";
  if (path.startsWith("/negotiations/")) return "Negotiation";
  if (path.startsWith("/negotiations")) return "Negotiations";
  if (path.startsWith("/purchase-orders/")) return "Order";
  if (path.startsWith("/purchase-orders")) return "Orders";
  if (path.startsWith("/products")) return "Products";
  if (path.startsWith("/suppliers")) return "Partners";
  if (path.startsWith("/ask")) return "Chief of Staff";
  return path;
}
