import { asc, desc, eq, sql } from "drizzle-orm";
import * as catalog from "../catalog";
import { db } from "../../db/client";
import { env } from "../../env";
import * as negotiation from "../negotiation";
import { generateText } from "../../ai/llm";
import {
  ACKNOWLEDGEABLE_BLOCKING_KINDS,
  issueSeverity,
  parseQuotation,
  type Issue,
  type IssueKind,
  type IssueSeverity,
  type ParsedQuote,
  type QuoteLine,
  type Terms,
  type Tier,
} from "./parse";
import {
  classifyQuantity,
  decisionFromProposal,
  interpretQuantity,
  quantitiesInAsk,
  readingForProposal,
  textKeepsQuantities,
  tierForDecision,
  type QuantityAsk,
  type QuantityDecision,
  type QuantityProposal,
} from "./quantity";
import { readWorkbook } from "./workbook";
import { quotationIssues, quotationLines, quotationTiers, quotations } from "./schema";

export type QuotationMatch = {
  status: catalog.MatchStatus;
  sku?: string;
  candidates: string[];
  reason: string;
};

export type QuotationLine = {
  id: string;
  rawSku: string;
  description?: string;
  match: QuotationMatch;
  tiers: Tier[];
  excluded: boolean;
  /** True when another non-excluded line resolves to the same canonical catalog SKU. */
  duplicateCanonicalSku?: boolean;
};

export type QuotationIssueView = Issue & {
  severity: IssueSeverity;
  acknowledged: boolean;
  acknowledgeable: boolean;
};

export type Quotation = {
  id: string;
  fileName: string;
  supplier?: string;
  currency: string;
  terms: Terms;
  guidanceNote: string;
  lines: QuotationLine[];
  issues: QuotationIssueView[];
  /** Unresolved blocking parser/data-integrity issues that prevent negotiation. */
  blockingIssues: QuotationIssueView[];
  /** Blocking issue kinds explicitly acknowledged by the buyer. */
  acknowledgedIssues: string[];
  /** True when every line identity, quantity, duplicate, and blocking parser issue is resolved. */
  readyToNegotiate: boolean;
  /** How the buyer must choose a volume, or `none` when every line already has one quantity. */
  quantityAsk: QuantityAsk;
  /** Saved only after an explicit option or a confirmed reading of a free-text reply. */
  quantityDecision: QuantityDecision | null;
  createdAt: string;
};

export type QuantityReading = { needsConfirm: true; reading: string; proposal: QuantityProposal };

export type QuotationSummary = {
  id: string;
  fileName: string;
  supplier?: string;
  currency: string;
  lineCount: number;
  createdAt: string;
};

const MAX_BYTES = 5 * 1024 * 1024;

/** Only Open XML spreadsheets: .xlsx extension and ZIP magic bytes. */
export function assertXlsx(fileName: string, bytes: Uint8Array): void {
  if (!fileName.toLowerCase().endsWith(".xlsx")) throw new Error("Only .xlsx spreadsheet files are accepted.");
  if (bytes.length > MAX_BYTES) throw new Error("The file must be at most 5 MB.");
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("Only .xlsx spreadsheet files are accepted.");
}

const id = () => crypto.randomUUID();

/** Find canonical catalog SKUs referenced by more than one non-excluded line. */
export function findDuplicateCanonicalSkus(lines: QuotationLine[]): Map<string, QuotationLine[]> {
  const bySku = new Map<string, QuotationLine[]>();
  for (const l of lines) {
    if (l.excluded || !l.match.sku) continue;
    const list = bySku.get(l.match.sku) ?? [];
    list.push(l);
    bySku.set(l.match.sku, list);
  }
  const dups = new Map<string, QuotationLine[]>();
  for (const [sku, list] of bySku.entries()) {
    if (list.length > 1) dups.set(sku, list);
  }
  return dups;
}

/**
 * Negotiation can start only when:
 * - No included line is ambiguous or unmatched
 * - No included line still has an unconfirmed missing quantity
 * - No two included lines resolve to the same canonical SKU
 * - No unresolved blocking parser issue remains unacknowledged
 */
export function readyToNegotiate(
  lines: QuotationLine[],
  blockingIssues: QuotationIssueView[] = [],
): boolean {
  const activeLines = lines.filter((l) => !l.excluded);
  if (!activeLines.length) return false;
  const lineBlocking = activeLines.some(
    (l) =>
      l.match.status === "ambiguous" ||
      l.match.status === "unmatched" ||
      l.duplicateCanonicalSku ||
      l.tiers.some((t) => t.missingQty),
  );
  if (lineBlocking) return false;
  return blockingIssues.length === 0;
}

function rowToQuotation(
  head: typeof quotations.$inferSelect,
  lines: { line: typeof quotationLines.$inferSelect; tiers: Tier[] }[],
  storedIssues: Issue[],
): Quotation {
  const mapped: QuotationLine[] = lines.map(({ line, tiers }) => ({
    id: line.id,
    rawSku: line.rawSku,
    ...(line.description ? { description: line.description } : {}),
    match: {
      status: line.matchStatus,
      ...(line.matchedSku ? { sku: line.matchedSku } : {}),
      candidates: line.matchCandidates,
      reason: line.matchReason,
    },
    tiers,
    excluded: line.excluded,
  }));

  // Detect duplicate canonical SKUs across non-excluded lines (including after manual resolution).
  const dupMap = findDuplicateCanonicalSkus(mapped);
  for (const l of mapped) {
    if (!l.excluded && l.match.sku && dupMap.has(l.match.sku)) {
      l.duplicateCanonicalSku = true;
    }
  }

  const acknowledgedSet = new Set(head.acknowledgedIssues ?? []);
  const hasAnyMissingQtyLine = mapped.some((l) => !l.excluded && l.tiers.some((t) => t.missingQty));

  // Filter out resolved `missing-quantity` issues once every included line has an explicit quantity.
  const activeIssues: Issue[] = storedIssues.filter((i) => {
    if (i.kind === "missing-quantity" && !hasAnyMissingQtyLine) return false;
    return true;
  });

  // Add live `duplicate-canonical-sku` blocking issues for any canonical SKU collision.
  for (const [canonicalSku, colliding] of dupMap.entries()) {
    activeIssues.push({
      kind: "duplicate-canonical-sku",
      message: `Multiple quotation lines (${colliding.map((l) => l.rawSku).join(", ")}) resolve to canonical SKU ${canonicalSku}. Exclude duplicate rows so only one commercial baseline remains.`,
    });
  }

  const issueViews: QuotationIssueView[] = activeIssues.map((i) => {
    const severity = issueSeverity(i.kind);
    const acknowledgeable = severity === "blocking" && ACKNOWLEDGEABLE_BLOCKING_KINDS.has(i.kind);
    const acknowledged = acknowledgeable && acknowledgedSet.has(i.kind);
    return { ...i, severity, acknowledged, acknowledgeable };
  });

  const blockingIssues = issueViews.filter((i) => i.severity === "blocking" && !i.acknowledged);

  const quantityAsk = classifyQuantity(
    mapped.map((l) => ({
      sku: l.rawSku,
      ...(l.description ? { description: l.description } : {}),
      tiers: l.tiers,
      included: !l.excluded,
    })),
  );
  return {
    id: head.id,
    fileName: head.fileName,
    ...(head.supplier ? { supplier: head.supplier } : {}),
    currency: head.currency,
    terms: head.terms,
    guidanceNote: head.guidanceNote,
    lines: mapped,
    issues: issueViews,
    blockingIssues,
    acknowledgedIssues: head.acknowledgedIssues ?? [],
    readyToNegotiate: readyToNegotiate(mapped, blockingIssues),
    quantityAsk,
    quantityDecision: head.quantityDecision ?? null,
    createdAt: head.createdAt.toISOString(),
  };
}

async function loadLines(quotationId: string) {
  const rows = await db()
    .select()
    .from(quotationLines)
    .where(eq(quotationLines.quotationId, quotationId))
    .orderBy(asc(quotationLines.seq));
  const out: { line: typeof quotationLines.$inferSelect; tiers: Tier[] }[] = [];
  for (const line of rows) {
    const tiers = await db()
      .select()
      .from(quotationTiers)
      .where(eq(quotationTiers.lineId, line.id))
      .orderBy(asc(quotationTiers.minQty));
    out.push({
      line,
      tiers: tiers.map((t) => ({
        minQty: t.minQty,
        unitPrice: t.unitPrice,
        ...(t.discountPct != null ? { discountPct: t.discountPct } : {}),
        ...(t.discountIncluded ? { discountIncluded: true } : {}),
        ...(t.missingQty ? { missingQty: true } : {}),
      })),
    });
  }
  return out;
}

async function loadIssues(quotationId: string): Promise<Issue[]> {
  const rows = await db()
    .select()
    .from(quotationIssues)
    .where(eq(quotationIssues.quotationId, quotationId))
    .orderBy(asc(quotationIssues.seq));
  return rows.map((i) => ({
    kind: i.kind,
    message: i.message,
    ...(i.sheet ? { sheet: i.sheet } : {}),
    ...(i.cell ? { cell: i.cell } : {}),
    ...(i.field ? { field: i.field } : {}),
  }));
}

/** Parses the XLSX, matches every line to the catalog and persists the quotation. */
export async function createFromXlsx(fileName: string, bytes: Uint8Array): Promise<Quotation> {
  assertXlsx(fileName, bytes);
  const parsed = await parseQuotation(await readWorkbook(bytes));
  const products = await catalog.matchableProducts();
  const quotationId = id();
  const matched = parsed.lines.map((line) => ({ line, match: catalog.match(line.rawSku, products, env.BRAND) }));

  await db().transaction(async (tx) => {
    await tx.insert(quotations).values({
      id: quotationId,
      fileName,
      supplier: parsed.supplier,
      currency: parsed.currency,
      terms: parsed.terms,
    });
    for (const [seq, { line, match }] of matched.entries()) {
      const lineId = id();
      await tx.insert(quotationLines).values({
        id: lineId,
        quotationId,
        seq,
        rawSku: line.rawSku,
        description: line.description,
        matchStatus: match.status,
        matchedSku: match.sku,
        matchReason: match.reason,
        matchCandidates: match.candidates ?? [],
      });
      for (const tier of line.tiers) {
        await tx.insert(quotationTiers).values({
          id: id(),
          lineId,
          minQty: tier.minQty,
          unitPrice: tier.unitPrice,
          discountPct: tier.discountPct,
          discountIncluded: Boolean(tier.discountIncluded),
          missingQty: Boolean(tier.missingQty),
        });
      }
    }
    for (const [seq, issue] of parsed.issues.entries()) {
      await tx.insert(quotationIssues).values({
        id: id(),
        quotationId,
        seq,
        kind: issue.kind,
        message: issue.message,
        sheet: issue.sheet,
        cell: issue.cell,
        field: issue.field,
      });
    }
  });

  const head = await getHead(quotationId);
  if (!head) throw new Error("Quotation was not saved.");
  return rowToQuotation(head, await loadLines(quotationId), await loadIssues(quotationId));
}

async function getHead(quotationId: string) {
  const [head] = await db().select().from(quotations).where(eq(quotations.id, quotationId));
  return head;
}

export async function list(): Promise<QuotationSummary[]> {
  const rows = await db()
    .select({
      id: quotations.id,
      fileName: quotations.fileName,
      supplier: quotations.supplier,
      currency: quotations.currency,
      createdAt: quotations.createdAt,
      lineCount: sql<number>`count(${quotationLines.id})::int`,
    })
    .from(quotations)
    .leftJoin(quotationLines, eq(quotationLines.quotationId, quotations.id))
    .groupBy(quotations.id)
    .orderBy(desc(quotations.createdAt));
  return rows.map((r) => ({
    id: r.id,
    fileName: r.fileName,
    ...(r.supplier ? { supplier: r.supplier } : {}),
    currency: r.currency,
    lineCount: r.lineCount,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function get(quotationId: string): Promise<Quotation | null> {
  const head = await getHead(quotationId);
  if (!head) return null;
  return rowToQuotation(head, await loadLines(quotationId), await loadIssues(quotationId));
}

async function requireQuotation(quotationId: string): Promise<Quotation> {
  const q = await get(quotationId);
  if (!q) throw Object.assign(new Error("quotation not found"), { status: 404 });
  return q;
}

/** Saves the free-text guidance the brand wants the negotiation to honour. */
export async function updateGuidance(quotationId: string, guidanceNote: string): Promise<Quotation> {
  await requireQuotation(quotationId);
  await db().update(quotations).set({ guidanceNote }).where(eq(quotations.id, quotationId));
  return requireQuotation(quotationId);
}

/** Picks one catalog candidate for an ambiguous line. */
export async function resolveLine(quotationId: string, lineId: string, sku: string): Promise<Quotation> {
  const q = await requireQuotation(quotationId);
  const line = q.lines.find((l) => l.id === lineId);
  if (!line) throw Object.assign(new Error("line not found"), { status: 404 });
  if (line.match.status !== "ambiguous") throw Object.assign(new Error("Only ambiguous lines can be resolved by picking a candidate."), { status: 400 });
  if (!line.match.candidates.includes(sku)) throw Object.assign(new Error("That SKU is not one of the candidates for this line."), { status: 400 });

  await db()
    .update(quotationLines)
    .set({
      matchStatus: "corrected",
      matchedSku: sku,
      matchReason: `Resolved by user to ${sku}`,
      matchCandidates: line.match.candidates,
      excluded: false,
    })
    .where(eq(quotationLines.id, lineId));
  return requireQuotation(quotationId);
}

/** Drops an unmatched, duplicate-SKU, or missing-quantity line from the negotiation set. */
export async function excludeLine(quotationId: string, lineId: string): Promise<Quotation> {
  const q = await requireQuotation(quotationId);
  const line = q.lines.find((l) => l.id === lineId);
  if (!line) throw Object.assign(new Error("line not found"), { status: 404 });
  const canExclude =
    line.match.status === "unmatched" ||
    Boolean(line.duplicateCanonicalSku) ||
    line.tiers.some((t) => t.missingQty);
  if (!canExclude) {
    throw Object.assign(new Error("Only unmatched, duplicate-SKU, or missing-quantity lines can be excluded."), { status: 400 });
  }

  await db().update(quotationLines).set({ excluded: true }).where(eq(quotationLines.id, lineId));
  return requireQuotation(quotationId);
}

/** Explicitly sets and confirms a line's purchase quantity (resolving `missing-quantity`). */
export async function setLineQuantity(quotationId: string, lineId: string, quantity: number): Promise<Quotation> {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw Object.assign(new Error("Quantity must be a positive whole number."), { status: 400 });
  }
  const q = await requireQuotation(quotationId);
  const line = q.lines.find((l) => l.id === lineId);
  if (!line) throw Object.assign(new Error("line not found"), { status: 404 });

  await db()
    .update(quotationTiers)
    .set({ minQty: quantity, missingQty: false })
    .where(eq(quotationTiers.lineId, lineId));
  return requireQuotation(quotationId);
}

/** Explicitly acknowledges a reviewable blocking parser issue (e.g. conflicting-tier, total-mismatch). */
export async function acknowledgeIssue(quotationId: string, kind: IssueKind): Promise<Quotation> {
  if (!ACKNOWLEDGEABLE_BLOCKING_KINDS.has(kind)) {
    throw Object.assign(
      new Error(`Issue "${kind}" cannot be bypassed by acknowledgement and must be resolved directly.`),
      { status: 400 },
    );
  }
  const q = await requireQuotation(quotationId);
  const next = [...new Set([...q.acknowledgedIssues, kind])];
  await db().update(quotations).set({ acknowledgedIssues: next }).where(eq(quotations.id, quotationId));
  return requireQuotation(quotationId);
}

/** Net unit price after discount (without double-applying when spreadsheet total proves discount is already included). */
export function netUnitPrice(tier: Tier): number {
  const pct = tier.discountPct ?? 0;
  if (pct > 0 && !tier.discountIncluded) {
    return Number((tier.unitPrice * (1 - pct / 100)).toFixed(4));
  }
  return Number(tier.unitPrice.toFixed(4));
}

/** Quantities the buyer confirmed, with net unit prices after discount and preserved list/discount metadata. */
export function baselineFromQuotation(q: Quotation): negotiation.BaselineLine[] {
  const lines: negotiation.BaselineLine[] = [];
  const seen = new Set<string>();
  for (const line of q.lines) {
    if (line.excluded || !line.match.sku || line.tiers.length === 0) continue;
    if (seen.has(line.match.sku)) {
      throw new Error(`Duplicate canonical SKU ${line.match.sku} must be resolved before negotiating.`);
    }
    seen.add(line.match.sku);
    const tier = tierForDecision(line.tiers, q.quantityAsk, q.quantityDecision) as Tier;
    if (tier.missingQty) {
      throw new Error(`Line ${line.rawSku} is missing a confirmed purchase quantity.`);
    }
    const effectivePrice = netUnitPrice(tier);
    if (effectivePrice <= 0) {
      throw new Error(`Line ${line.rawSku} has an invalid net unit price (${effectivePrice}).`);
    }
    lines.push({
      sku: line.match.sku,
      quantity: tier.minQty,
      unitPrice: effectivePrice,
      ...(tier.discountPct != null && tier.discountPct > 0
        ? { listUnitPrice: tier.unitPrice, discountPct: tier.discountPct }
        : {}),
    });
  }
  return lines;
}

function proposalMatches(ask: QuantityAsk, proposal: QuantityProposal) {
  if (ask.kind === "order-tier" && proposal.kind === "order-tier") return ask.options.some((o) => o.minQty === proposal.minQty);
  if (ask.kind === "per-line" && proposal.kind === "per-line") return proposal.bound === "lower" || proposal.bound === "upper";
  return false;
}

/**
 * An option click is saved immediately. Free text returns a reading and is
 * saved only when the same proposal comes back with confirm: true.
 */
export async function confirmQuantity(
  quotationId: string,
  body: { kind: "text"; text: string } | (QuantityProposal & { source: "option" | "text"; confirm?: boolean }),
): Promise<Quotation | QuantityReading> {
  const q = await requireQuotation(quotationId);
  if (q.quantityAsk.kind === "none") {
    throw Object.assign(new Error("This quotation already has one quantity per line."), { status: 400 });
  }
  const lines = q.lines.filter((l) => !l.excluded).map((l) => ({ sku: l.rawSku, tiers: l.tiers }));
  if (body.kind === "text") {
    const read = interpretQuantity(q.quantityAsk, body.text, lines);
    if ("error" in read) throw Object.assign(new Error(read.error), { status: 400 });
    return { needsConfirm: true, reading: read.proposal.reading, proposal: read.proposal };
  }
  if (body.source === "text" && body.confirm !== true) {
    throw Object.assign(new Error("Confirm the reading before it is saved."), { status: 400 });
  }
  if (body.source === "option") {
    const phrase = body.kind === "order-tier" ? String(body.minQty) : `${body.bound} breakpoint`;
    const read = interpretQuantity(q.quantityAsk, phrase, lines);
    if ("error" in read) throw Object.assign(new Error(read.error), { status: 400 });
    body = { ...read.proposal, source: "option", confirm: true };
  }
  if (!proposalMatches(q.quantityAsk, body)) {
    throw Object.assign(new Error("That quantity is not one of the options on this quotation."), { status: 400 });
  }
  const proposal = { ...body, reading: readingForProposal(q.quantityAsk, body) };
  const decision = decisionFromProposal(proposal, body.source, new Date().toISOString());
  await db().update(quotations).set({ quantityDecision: decision }).where(eq(quotations.id, quotationId));
  return requireQuotation(quotationId);
}

/** Mastra may rephrase the question. A rewrite that drops a breakpoint is discarded. */
export async function voiceQuantityQuestion(quotationId: string): Promise<{ prompt: string }> {
  const q = await requireQuotation(quotationId);
  const base = q.quantityAsk.prompt;
  if (!base || env.MODEL_BRAND === "fake") return { prompt: base };
  try {
    const text = (
      await generateText({
        model: env.MODEL_BRAND,
        system:
          "You rewrite a buyer's quantity question in two or three sentences. Keep every number exactly as written. Do not choose a volume.",
        prompt: base,
      })
    ).trim();
    const kept = textKeepsQuantities(text, quantitiesInAsk(q.quantityAsk));
    return { prompt: kept ? text : base };
  } catch {
    return { prompt: base };
  }
}

/**
 * Gates the review checklist (lines, quantities, duplicates, blocking parser issues),
 * persists any latest guidanceNote atomically to prevent onBlur/click race conditions,
 * then creates a negotiation preserving currency and net baseline.
 */
export async function startNegotiation(
  quotationId: string,
  opts: { guidanceNote?: string } = {},
): Promise<{ ok: true; negotiationId: string }> {
  let q = await requireQuotation(quotationId);
  if (typeof opts.guidanceNote === "string" && opts.guidanceNote !== q.guidanceNote) {
    q = await updateGuidance(quotationId, opts.guidanceNote);
  }
  if (!q.readyToNegotiate) {
    const ambiguous = q.lines.filter((l) => !l.excluded && l.match.status === "ambiguous").length;
    const unmatched = q.lines.filter((l) => !l.excluded && l.match.status === "unmatched").length;
    const missingQty = q.lines.filter((l) => !l.excluded && l.tiers.some((t) => t.missingQty)).length;
    const duplicates = q.lines.filter((l) => !l.excluded && l.duplicateCanonicalSku).length;
    const parts = [
      ambiguous ? `${ambiguous} ambiguous line${ambiguous === 1 ? "" : "s"}` : null,
      unmatched ? `${unmatched} unmatched line${unmatched === 1 ? "" : "s"}` : null,
      missingQty ? `${missingQty} line${missingQty === 1 ? "" : "s"} missing confirmed quantity` : null,
      duplicates ? `${duplicates} duplicate canonical SKU line${duplicates === 1 ? "" : "s"}` : null,
      q.blockingIssues.length
        ? `${q.blockingIssues.length} blocking parser issue${q.blockingIssues.length === 1 ? "" : "s"} (${[...new Set(q.blockingIssues.map((i) => i.kind))].join(", ")})`
        : null,
    ].filter(Boolean);
    throw Object.assign(new Error(`Resolve blocking quotation issues before negotiating (${parts.join("; ")}).`), { status: 400 });
  }
  if (q.quantityAsk.kind !== "none" && (!q.quantityDecision || !proposalMatches(q.quantityAsk, q.quantityDecision))) {
    throw Object.assign(new Error("Confirm the purchase quantity before negotiating."), { status: 400 });
  }
  let baseline: negotiation.BaselineLine[];
  try {
    baseline = baselineFromQuotation(q);
  } catch (err) {
    throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { status: 400 });
  }
  if (!baseline.length) {
    throw Object.assign(new Error("No negotiable lines with a price tier remain on this quotation."), { status: 400 });
  }
  const created = await negotiation.create({
    baseline,
    guidanceNote: q.guidanceNote,
    quotationId: q.id,
    currency: q.currency,
  });
  return { ok: true, negotiationId: created.id };
}

/** Strips match metadata and view-only flags so a stored quotation compares to a golden ParsedQuote. */
export function parsedShape(q: Quotation): ParsedQuote {
  const lines: QuoteLine[] = q.lines.map((l) => ({
    rawSku: l.rawSku,
    ...(l.description ? { description: l.description } : {}),
    tiers: l.tiers,
  }));
  return {
    ...(q.supplier ? { supplier: q.supplier } : {}),
    currency: q.currency,
    lines,
    terms: q.terms,
    issues: q.issues
      .filter((i) => i.kind !== "duplicate-canonical-sku")
      .map(({ severity: _s, acknowledged: _a, acknowledgeable: _k, ...issue }) => issue),
  };
}
