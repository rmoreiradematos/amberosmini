import { env } from "../../env";

/**
 * Brand-scoped SKU matcher (ADR-002). Pure: given the raw text a supplier
 * quoted and the catalog rows, it says which SKU was meant, or why it can't.
 *
 * SKUs are `FAMILY-COLOUR-SIZE`, where FAMILY is letters + digits (`MB002`),
 * COLOUR a code (`LGR`) and SIZE one or more segments (`L`, `10`, `32-28`).
 * Matching goes: exact → case/separators → confusable characters
 * (O↔0, I/l↔1, B↔8, S↔5) and zero padding → one extra digit in the style
 * number; then colour and size narrow the candidates. It never guesses a
 * different style, and rows without a product name only ever match exactly.
 */
/** Closed set for matcher outcomes; quotes schema CHECK uses the same labels (type-equal). */
export const MATCH_STATUSES = ["exact", "corrected", "ambiguous", "unmatched"] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];
export type MatchResult = { status: MatchStatus; sku?: string; candidates?: string[]; reason: string };
export type MatchableProduct = { brand: string; sku: string; name: string | null };

type Entry = { sku: string; family: string; colour: string; size: string[] };
type Index = {
  literal: Set<string>;
  normalised: Map<string, string>;
  byFamilyKey: Map<string, Entry[]>;
};

const MAX_CANDIDATES = 20;
const CONFUSABLE: Record<string, string> = { O: "0", I: "1", L: "1", B: "8", S: "5" };

/** Uppercase, one `-` between segments, no stray separators. */
export function normaliseSku(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s_./\\|,;:–—]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Folds characters that are commonly confused into one form, so `0BS` and `OBS` compare equal. */
const skeleton = (s: string) => s.replace(/[OILBS]/g, (c) => CONFUSABLE[c] ?? c);

const familyKey = (prefix: string, digits: string) => `${skeleton(prefix)}|${Number(digits)}`;

const cache = new WeakMap<readonly MatchableProduct[], Map<string, Index>>();

function indexFor(products: readonly MatchableProduct[], brand: string): Index {
  let byBrand = cache.get(products);
  if (!byBrand) cache.set(products, (byBrand = new Map()));
  const hit = byBrand.get(brand);
  if (hit) return hit;

  const index: Index = { literal: new Set(), normalised: new Map(), byFamilyKey: new Map() };
  for (const p of products) {
    if (p.brand !== brand) continue;
    index.literal.add(p.sku);
    if (!p.name) continue; // malformed import rows: exact only
    const norm = normaliseSku(p.sku);
    index.normalised.set(norm, p.sku);
    const [family = "", colour = "", ...size] = norm.split("-");
    const parts = /^([A-Z]+)(\d+)$/.exec(family);
    if (!parts || !colour) continue;
    const key = familyKey(parts[1]!, parts[2]!);
    const list = index.byFamilyKey.get(key) ?? [];
    list.push({ sku: p.sku, family, colour, size });
    index.byFamilyKey.set(key, list);
  }
  byBrand.set(brand, index);
  return index;
}

/** Every reading of the raw family as prefix + number, with confusables folded and padding ignored. */
function familyKeys(family: string): string[] {
  const keys = new Set<string>();
  for (let k = 1; k < family.length; k++) {
    const digits = skeleton(family.slice(k));
    if (/^\d+$/.test(digits)) keys.add(familyKey(family.slice(0, k), digits));
  }
  return [...keys];
}

/** The same readings with one digit of the number dropped (a typed extra digit). */
function familyKeysWithoutExtraDigit(family: string): string[] {
  const keys = new Set<string>();
  for (let k = 1; k < family.length; k++) {
    const digits = skeleton(family.slice(k));
    if (!/^\d{2,}$/.test(digits)) continue;
    for (let i = 0; i < digits.length; i++) keys.add(familyKey(family.slice(0, k), digits.slice(0, i) + digits.slice(i + 1)));
  }
  return [...keys];
}

const sameSegments = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => skeleton(s) === skeleton(b[i]!));

/** How many segments agree character for character: breaks ties between confusable readings. */
const literalScore = (e: Entry, family: string, colour: string, size: string[]) =>
  Number(e.family === family) + Number(e.colour === colour) + e.size.filter((s, i) => s === size[i]).length;

function describeFixes(e: Entry, family: string, colour: string, size: string[], extraDigit: boolean): string {
  const fixes: string[] = [];
  if (extraDigit) fixes.push(`style ${family} has an extra digit, read as ${e.family}`);
  else if (e.family !== family) fixes.push(`style ${family} → ${e.family}`);
  if (e.colour !== colour) fixes.push(`colour ${colour} → ${e.colour}`);
  const rawSize = size.join("-");
  const fullSize = e.size.join("-");
  if (rawSize !== fullSize) fixes.push(size.length < e.size.length ? `size ${rawSize || "(none)"} completed to ${fullSize}` : `size ${rawSize} → ${fullSize}`);
  return fixes.length ? fixes.join("; ") : "case and separators normalised";
}

const unmatched = (reason: string): MatchResult => ({ status: "unmatched", reason });

function ambiguous(raw: string, entries: Entry[], brand: string, why: string): MatchResult {
  const all = entries.map((e) => e.sku).sort();
  const more = all.length > MAX_CANDIDATES ? ` (first ${MAX_CANDIDATES} shown)` : "";
  return {
    status: "ambiguous",
    candidates: all.slice(0, MAX_CANDIDATES),
    reason: `"${raw}" fits ${all.length} SKUs in the ${brand} catalog: ${why}${more}. Pick one.`,
  };
}

/** Matches one quoted SKU against the brand's catalog. Brand defaults to the brand using the app. */
export function match(raw: string, products: readonly MatchableProduct[], brand: string = env.BRAND): MatchResult {
  const text = raw.trim();
  if (!text) return unmatched("Empty SKU.");
  const index = indexFor(products, brand);

  if (index.literal.has(text)) return { status: "exact", sku: text, reason: `Exact match in the ${brand} catalog.` };

  const norm = normaliseSku(text);
  const sameButCase = index.normalised.get(norm);
  if (sameButCase) return { status: "corrected", sku: sameButCase, reason: `Read "${text}" as ${sameButCase}: case and separators normalised.` };

  const [family = "", colour = "", ...size] = norm.split("-");
  let extraDigit = false;
  let entries = familyKeys(family).flatMap((k) => index.byFamilyKey.get(k) ?? []);
  if (!entries.length) {
    entries = familyKeysWithoutExtraDigit(family).flatMap((k) => index.byFamilyKey.get(k) ?? []);
    extraDigit = entries.length > 0;
  }
  entries = [...new Map(entries.map((e) => [e.sku, e])).values()];
  if (!entries.length) return unmatched(`No style matching ${family} in the ${brand} catalog.`);
  const styles = [...new Set(entries.map((e) => e.family))].join(", ");

  if (!colour) return ambiguous(text, entries, brand, `no colour or size given for ${styles}`);
  entries = entries.filter((e) => skeleton(e.colour) === skeleton(colour));
  if (!entries.length) return unmatched(`${styles} does not come in colour ${colour} in the ${brand} catalog.`);

  const full = entries.filter((e) => sameSegments(e.size, size));
  if (full.length) {
    const scored = full.map((e) => ({ e, score: literalScore(e, family, colour, size) })).sort((a, b) => b.score - a.score);
    const best = scored[0]!;
    if (scored.length > 1 && scored[1]!.score === best.score) return ambiguous(text, full, brand, "several SKUs read the same once confusable characters are folded");
    return {
      status: "corrected",
      sku: best.e.sku,
      reason: `Read "${text}" as ${best.e.sku}: ${describeFixes(best.e, family, colour, size, extraDigit)}.`,
    };
  }

  const partial = entries.filter((e) => e.size.length > size.length && sameSegments(e.size.slice(0, size.length), size));
  if (partial.length === 1) {
    const e = partial[0]!;
    return { status: "corrected", sku: e.sku, reason: `Read "${text}" as ${e.sku}: ${describeFixes(e, family, colour, size, extraDigit)}.` };
  }
  if (partial.length > 1) return ambiguous(text, partial, brand, `size ${size.join("-") || "(none)"} is incomplete`);

  return unmatched(`${styles} in colour ${colour} has no size ${size.join("-") || "(none)"} in the ${brand} catalog.`);
}
