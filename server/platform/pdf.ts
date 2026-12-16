/**
 * A small PDF writer with no dependencies: pages, Helvetica text, rectangles,
 * lines and arcs. Enough for reports and tables; vector output, so charts stay
 * sharp when printed. Text is WinAnsi (Latin-1); other characters are mapped
 * to close ASCII equivalents.
 */

// Helvetica advance widths (1/1000 em) for ASCII 32–126, from the standard AFM.
const W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const MAP: Record<string, string> = { "→": "->", "←": "<-", "≤": "<=", "≥": ">=", "≠": "!=", "“": '"', "”": '"', "‘": "'", "’": "'", "—": "-", "–": "-", "…": "...", "·": "·", "•": "·", "×": "x", "±": "+/-", "€": "EUR " };

export function clean(s: string) {
  return [...String(s)].map((c) => MAP[c] ?? (c.charCodeAt(0) < 256 ? c : "?")).join("");
}

export function textWidth(s: string, size: number, bold = false) {
  let w = 0;
  for (const c of clean(s)) {
    const code = c.charCodeAt(0);
    w += code >= 32 && code <= 126 ? W[code - 32]! : 556;
  }
  return (w / 1000) * size * (bold ? 1.06 : 1);
}

/** Cut to fit a width, with an ellipsis. */
export function fit(s: string, width: number, size: number, bold = false) {
  if (textWidth(s, size, bold) <= width) return s;
  let out = clean(s);
  while (out.length > 1 && textWidth(`${out}...`, size, bold) > width) out = out.slice(0, -1);
  return `${out}...`;
}

/** Word-wrap into lines no wider than `width`. */
export function wrap(s: string, width: number, size: number, bold = false) {
  const lines: string[] = [];
  let line = "";
  for (const word of clean(s).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, bold) > width && line) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

export type RGB = [number, number, number];
export const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const n = (v: number) => (Math.round(v * 100) / 100).toString();
const esc = (s: string) => clean(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

export class Pdf {
  readonly width: number;
  readonly height: number;
  private pages: string[][] = [];
  private ops: string[] = [];

  constructor(orientation: "portrait" | "landscape" = "portrait") {
    [this.width, this.height] = orientation === "portrait" ? [595.28, 841.89] : [841.89, 595.28];
    this.addPage();
  }

  addPage() {
    this.ops = [];
    this.pages.push(this.ops);
    return this;
  }

  /** y is measured from the top of the page, like the screen. */
  text(s: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: RGB; align?: "left" | "right" | "center" } = {}) {
    const size = o.size ?? 10;
    const w = textWidth(s, size, o.bold);
    const dx = o.align === "right" ? -w : o.align === "center" ? -w / 2 : 0;
    const [r, g, b] = o.color ?? [0.1, 0.1, 0.11];
    this.ops.push(`BT /${o.bold ? "F2" : "F1"} ${n(size)} Tf ${n(r)} ${n(g)} ${n(b)} rg ${n(x + dx)} ${n(this.height - y)} Td (${esc(s)}) Tj ET`);
    return this;
  }

  rect(x: number, y: number, w: number, h: number, o: { fill?: RGB; stroke?: RGB; lineWidth?: number; radius?: number } = {}) {
    const top = this.height - y - h;
    const parts: string[] = ["q"];
    if (o.fill) parts.push(`${o.fill.map(n).join(" ")} rg`);
    if (o.stroke) parts.push(`${o.stroke.map(n).join(" ")} RG ${n(o.lineWidth ?? 0.6)} w`);
    const r = Math.min(o.radius ?? 0, w / 2, h / 2);
    if (r > 0) {
      const k = r * 0.5523;
      const [x0, y0, x1, y1] = [x, top, x + w, top + h];
      parts.push(
        `${n(x0 + r)} ${n(y0)} m ${n(x1 - r)} ${n(y0)} l ${n(x1 - r + k)} ${n(y0)} ${n(x1)} ${n(y0 + r - k)} ${n(x1)} ${n(y0 + r)} c ${n(x1)} ${n(y1 - r)} l ${n(x1)} ${n(y1 - r + k)} ${n(x1 - r + k)} ${n(y1)} ${n(x1 - r)} ${n(y1)} c ${n(x0 + r)} ${n(y1)} l ${n(x0 + r - k)} ${n(y1)} ${n(x0)} ${n(y1 - r + k)} ${n(x0)} ${n(y1 - r)} c ${n(x0)} ${n(y0 + r)} l ${n(x0)} ${n(y0 + r - k)} ${n(x0 + r - k)} ${n(y0)} ${n(x0 + r)} ${n(y0)} c h`,
      );
    } else parts.push(`${n(x)} ${n(top)} ${n(w)} ${n(h)} re`);
    parts.push(o.fill && o.stroke ? "B" : o.fill ? "f" : "S", "Q");
    this.ops.push(parts.join(" "));
    return this;
  }

  line(x1: number, y1: number, x2: number, y2: number, color: RGB = [0.88, 0.89, 0.91], width = 0.6) {
    this.ops.push(`q ${color.map(n).join(" ")} RG ${n(width)} w ${n(x1)} ${n(this.height - y1)} m ${n(x2)} ${n(this.height - y2)} l S Q`);
    return this;
  }

  /** A stroked arc (for donuts). Angles in degrees, clockwise from 12 o'clock. */
  arc(cx: number, cy: number, r: number, from: number, to: number, color: RGB, width: number) {
    if (to - from <= 0) return this;
    const pt = (deg: number) => {
      const a = ((deg - 90) * Math.PI) / 180;
      return [cx + r * Math.cos(a), this.height - (cy + r * Math.sin(a))] as const;
    };
    const segs = Math.ceil((to - from) / 90);
    const step = (to - from) / segs;
    const [sx, sy] = pt(from);
    const path = [`${n(sx)} ${n(sy)} m`];
    for (let i = 0; i < segs; i++) {
      const a0 = from + i * step;
      const a1 = a0 + step;
      const k = (4 / 3) * Math.tan((step * Math.PI) / 720) * r;
      const r0 = ((a0 - 90) * Math.PI) / 180;
      const r1 = ((a1 - 90) * Math.PI) / 180;
      const [x0, y0] = pt(a0);
      const [x1, y1] = pt(a1);
      // tangents (screen coordinates flipped in y)
      const c1 = [x0 - k * Math.sin(r0), y0 - k * Math.cos(r0)];
      const c2 = [x1 + k * Math.sin(r1), y1 + k * Math.cos(r1)];
      path.push(`${n(c1[0]!)} ${n(c1[1]!)} ${n(c2[0]!)} ${n(c2[1]!)} ${n(x1)} ${n(y1)} c`);
    }
    this.ops.push(`q ${color.map(n).join(" ")} RG ${n(width)} w 0 J ${path.join(" ")} S Q`);
    return this;
  }

  pageCount() {
    return this.pages.length;
  }

  /** Draw on every page (footers), then return to the last one. */
  eachPage(fn: (index: number, total: number) => void) {
    const last = this.ops;
    this.pages.forEach((ops, i) => {
      this.ops = ops;
      fn(i, this.pages.length);
    });
    this.ops = last;
    return this;
  }

  toBytes(meta: { title?: string } = {}) {
    const objs: string[] = [];
    const add = (s: string) => objs.push(s) - 1 + 1; // 1-based object numbers
    const catalog = add("");
    const pagesObj = add("");
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const kids: number[] = [];
    for (const ops of this.pages) {
      const body = ops.join("\n");
      const content = add(`<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${n(this.width)} ${n(this.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`));
    }
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const info = add(`<< /Title (${esc(meta.title ?? "Report")}) /Producer (AmberOS mini) >>`);
    let out = "%PDF-1.4\n%âãÏÓ\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(out, "latin1");
  }
}

// ── Generic table document ──────────────────────────────────────────────────

const INK: RGB = [0.1, 0.1, 0.11];
const MUTED: RGB = hex("#6b6c72");
const EDGE: RGB = hex("#e2e3e8");

/** Any table as a paginated PDF: header on every page, columns sized to content. */
export function tablePdf(title: string, subtitle: string, columns: string[], rows: (string | number)[][]) {
  const landscape = columns.length > 6;
  const pdf = new Pdf(landscape ? "landscape" : "portrait");
  const M = 40;
  const usable = pdf.width - M * 2;
  const size = 8.5;
  // width per column: header and up to 200 rows, capped, then scaled to fit
  const natural = columns.map((c, i) => Math.min(220, Math.max(textWidth(c, size, true), ...rows.slice(0, 200).map((r) => textWidth(String(r[i] ?? ""), size, i === 0))) + 16));
  const scale = Math.min(1, usable / natural.reduce((s, w) => s + w, 0));
  const widths = natural.map((w) => w * scale);
  const numeric = columns.map((_, i) => rows.length > 0 && rows.every((r) => typeof r[i] === "number" || /^[-+$]?[\d,.]+%?$/.test(String(r[i] ?? "")) || r[i] === "—"));
  let y = M;
  const header = (first: boolean) => {
    if (first) {
      pdf.text(title, M, y + 14, { size: 16, bold: true });
      pdf.text(subtitle, M, y + 30, { size: 9, color: MUTED });
      y += 46;
    }
    pdf.rect(M, y, usable, 18, { fill: hex("#f4f4f6") });
    let x = M;
    columns.forEach((c, i) => {
      pdf.text(fit(c, widths[i]! - 8, size, true), numeric[i] ? x + widths[i]! - 6 : x + 6, y + 12, { size, bold: true, color: MUTED, align: numeric[i] ? "right" : "left" });
      x += widths[i]!;
    });
    y += 18;
  };
  header(true);
  rows.forEach((r) => {
    if (y + 16 > pdf.height - M - 14) {
      pdf.addPage();
      y = M;
      header(false);
    }
    let x = M;
    r.forEach((v, i) => {
      pdf.text(fit(String(v ?? ""), widths[i]! - 10, size, i === 0), numeric[i] ? x + widths[i]! - 6 : x + 6, y + 11, { size, bold: i === 0, color: INK, align: numeric[i] ? "right" : "left" });
      x += widths[i]!;
    });
    y += 16;
    pdf.line(M, y, M + usable, y, EDGE, 0.4);
  });
  footer(pdf, title);
  return pdf.toBytes({ title });
}

export function footer(pdf: Pdf, title: string) {
  pdf.eachPage((i, total) => pdf.text(`${title} · AmberOS mini (prototype) · page ${i + 1} of ${total}`, 40, pdf.height - 22, { size: 7.5, color: MUTED }));
}

/** Minimal CSV reader for files we wrote ourselves (quotes, commas, newlines in quotes). */
export function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}
