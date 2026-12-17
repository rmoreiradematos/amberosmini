const hits = new Map<string, number[]>();

/** Drops the in-memory windows. Tests use this so files do not share a budget. */
export function resetRateLimits(): void {
  hits.clear();
}

/**
 * True when this caller may proceed. `max` calls are allowed per `windowMs`.
 * A missing caller shares the "local" bucket, which is what the test runner uses.
 */
export function allow(bucket: string, caller: string, max: number, windowMs = 10 * 60_000): boolean {
  const key = `${bucket}:${caller || "local"}`;
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  return true;
}

export function callerOf(header: (name: string) => string | undefined): string {
  return header("x-forwarded-for")?.split(",")[0]?.trim() || header("x-real-ip")?.trim() || "local";
}

export function uploadBudget(): number {
  const n = Number(process.env.QUOTE_UPLOAD_LIMIT ?? 30);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

export function modelBudget(): number {
  const n = Number(process.env.MODEL_CALL_LIMIT ?? 40);
  return Number.isFinite(n) && n > 0 ? n : 40;
}
