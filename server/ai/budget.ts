import { AsyncLocalStorage } from "node:async_hooks";

/** The signed-in caller for this request. Background work has no store. */
export const callerContext = new AsyncLocalStorage<string>();

const hits = new Map<string, number[]>();

function take(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  return true;
}

function callerKey(): string {
  return callerContext.getStore() ?? "background";
}

/** Paid model calls are capped per caller and per process. Fake models are free. */
export function chargePaidModel(spec: string): void {
  if (spec === "fake") return;
  const caller = callerKey();
  if (!take(`${caller}:model`, 20, 60_000) || !take("process:model", 60, 60_000)) {
    throw Object.assign(new Error("Too many model calls. Wait a minute and try again."), { status: 429 });
  }
}

/** Starts of durable work (negotiation, ping) are capped per caller. */
export function chargeWorkflow(kind: string): void {
  if (!take(`${callerKey()}:${kind}`, 8, 10 * 60_000)) {
    throw Object.assign(new Error("Too many requests. Wait a few minutes and try again."), { status: 429 });
  }
}
