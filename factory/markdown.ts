/**
 * Markdown → Notion blocks, for what our docs and reports use: headings,
 * paragraphs, bullets, numbered lists, quotes, code fences, tables, dividers,
 * and inline **bold**, `code` and [links](url). Anything else stays text.
 */
const LIMIT = 1900; // Notion caps one rich-text object at 2,000 characters.

type Annotations = { bold?: boolean; code?: boolean };
export type RichText = { type: "text"; text: { content: string; link?: { url: string } | null }; annotations?: Annotations };

function piece(content: string, annotations: Annotations = {}, url?: string): RichText[] {
  const out: RichText[] = [];
  for (let i = 0; i < content.length || (i === 0 && !content.length); i += LIMIT) {
    out.push({ type: "text", text: { content: content.slice(i, i + LIMIT), ...(url ? { link: { url } } : {}) }, ...(Object.keys(annotations).length ? { annotations } : {}) });
    if (!content.length) break;
  }
  return out;
}

/** Inline markdown → rich text. Relative links become plain text (Notion only accepts absolute URLs). */
export function inline(text: string): RichText[] {
  const out: RichText[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(...piece(text.slice(last, m.index)));
    if (m[1] !== undefined) out.push(...piece(m[1], { bold: true }));
    else if (m[2] !== undefined) out.push(...piece(m[2], { code: true }));
    else out.push(...piece(m[3]!, {}, /^https?:\/\//.test(m[4]!) ? m[4] : undefined));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...piece(text.slice(last)));
  return out.length ? out : piece("");
}

const block = (type: string, body: object) => ({ object: "block", type, [type]: body });
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

export function markdownToBlocks(markdown: string): object[] {
  const blocks: object[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (line.startsWith("```")) {
      const code: string[] = [];
      while (++i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i]!);
      blocks.push(block("code", { language: "plain text", rich_text: piece(code.join("\n")) }));
    } else if (/^#{1,3} /.test(line)) {
      const level = line.match(/^#+/)![0].length;
      blocks.push(block(`heading_${level}`, { rich_text: inline(line.slice(level + 1)) }));
    } else if (/^---+$/.test(line.trim())) blocks.push(block("divider", {}));
    else if (/^\s*[-*] /.test(line)) blocks.push(block("bulleted_list_item", { rich_text: inline(line.replace(/^\s*[-*] /, "")) }));
    else if (/^\s*\d+\. /.test(line)) blocks.push(block("numbered_list_item", { rich_text: inline(line.replace(/^\s*\d+\. /, "")) }));
    else if (line.startsWith(">")) blocks.push(block("quote", { rich_text: inline(line.replace(/^>\s?/, "")) }));
    else if (line.trim().startsWith("|") && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "")) {
      const head = cells(line);
      const rows: string[][] = [];
      i++; // separator
      while (i + 1 < lines.length && lines[i + 1]!.trim().startsWith("|")) rows.push(cells(lines[++i]!));
      const width = head.length;
      blocks.push(
        block("table", {
          table_width: width,
          has_column_header: true,
          has_row_header: false,
          children: [head, ...rows].map((r) => block("table_row", { cells: Array.from({ length: width }, (_, c) => inline(r[c] ?? "")) })),
        }),
      );
    } else {
      // A paragraph runs until a blank line or another block starts.
      const para = [line.trim()];
      while (i + 1 < lines.length && lines[i + 1]!.trim() && !/^(#{1,3} |```|\s*[-*] |\s*\d+\. |>|\||---+$)/.test(lines[i + 1]!)) para.push(lines[++i]!.trim());
      blocks.push(block("paragraph", { rich_text: inline(para.join(" ")) }));
    }
  }
  return blocks;
}
