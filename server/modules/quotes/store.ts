import { asc, desc, eq, sql } from "drizzle-orm";
import * as catalog from "../catalog";
import { db } from "../../db/client";
import { env } from "../../env";
import { parseQuotation, type Issue, type ParsedQuote, type QuoteLine, type Terms, type Tier } from "./parse";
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
};

export type Quotation = {
  id: string;
  fileName: string;
  supplier?: string;
  currency: string;
  terms: Terms;
  lines: QuotationLine[];
  issues: Issue[];
  createdAt: string;
};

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

function toMatch(r: catalog.MatchResult): QuotationMatch {
  return { status: r.status, ...(r.sku ? { sku: r.sku } : {}), candidates: r.candidates ?? [], reason: r.reason };
}

function rowToQuotation(
  head: typeof quotations.$inferSelect,
  lines: { line: typeof quotationLines.$inferSelect; tiers: Tier[] }[],
  issues: Issue[],
): Quotation {
  return {
    id: head.id,
    fileName: head.fileName,
    ...(head.supplier ? { supplier: head.supplier } : {}),
    currency: head.currency,
    terms: head.terms,
    lines: lines.map(({ line, tiers }) => ({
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
    })),
    issues,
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

/** Strips match metadata so a stored quotation compares to a golden ParsedQuote. */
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
    issues: q.issues,
  };
}