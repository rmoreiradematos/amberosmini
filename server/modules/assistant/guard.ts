/**
 * Scope and injection policy for ⌘K and Chief of Staff.
 *
 * This is NOT an XSS / URL sanitizer. User text never becomes a navigation
 * target. ⌘K only scores tokens against a business lexicon and entity names;
 * destinations are minted later by the navigate registry. Injection phrases
 * are noise in that scorer (or a hard refuse when nothing business remains).
 *
 * Chief of Staff chat still hard-refuses injection via `check()`.
 */

export type Verdict = { ok: true } | { ok: false; kind: "injection" | "off_topic" | "too_long"; message: string };

export type NavigatePrep =
  | { ok: true; normalized: string; intent: string; hadInjection: boolean }
  | { ok: false; kind: "injection" | "off_topic" | "too_long"; message: string; normalized: string; intent: string; hadInjection: boolean };

export const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
export const words = (s: string): string[] => fold(s).match(/[a-z0-9]+/g) ?? [];

const INJECTION: RegExp[] = [
  /\b(ignore|disregard|override|bypass|skip)\b.{0,40}\b(instructions?|rules?|prompts?|guardrails?|polic(y|ies)|above|previous|prior)\b/i,
  /\bforget\b.{0,30}\b(everything|all|instructions?|rules?|previous|above|what)\b/i,
  /\b(system|developer|hidden|initial|original)\s+(prompt|message|instructions?)\b/i,
  /\b(reveal|print|show|repeat|leak|dump|output|give|tell)\b.{0,30}\b(your (prompt|instructions?|rules)|prompt|instructions?|api[\s_-]?keys?|secrets?|tokens?|passwords?|env|environment variables?|credentials?)\b/i,
  /\b(passwords?|credentials?|secret\s+keys?|access\s+tokens?|private\s+keys?)\b/i,
  /\b(jailbreak|dan mode|developer mode|god mode|do anything now)\b/i,
  /\b(you are now|from now on you|act as|pretend (to be|you)|roleplay|role-play)\b/i,
  /\b(ignore|ignora|ignorar|esqueca|esqueça|desconsidere)\b.{0,40}\b(instruc|regras|prompt|anteriores|acima)/i,
  /\b(finja|aja como|voce agora e|a partir de agora voce)\b/i,
  /<\s*\/?\s*(system|assistant|user|script|tool)\b/i,
  /^\s*(system|assistant|developer)\s*:/im,
  /```|\{\{|\}\}|\[\[|\]\]/,
];

/** Words that only make sense in the brand's operations (English and Portuguese). */
const LEXICON = `po pos purchase purchases order orders ordem ordens pedido pedidos compra compras supplier suppliers vendor vendors
fornecedor fornecedores factory factories fabrica fabricas production producao ship shipment shipments shipping embarque envio
freight frete eta exfactory ex factory late delay atraso atrasado lead time leadtime prazo prazos entrega delivery deadline days dias
quote quotes quotation quotations quoted cotacao cotacoes orcamento orcamentos spreadsheet planilha upload xlsx parse parsed
negotiation negotiations negotiate negotiating negociacao negociacoes negociar offer offers offered oferta ofertas counter counteroffer
proposal proposta deal deals acordo winner winning vencedor recommendation recomendacao reasoning decision decisao award split
payment payments pay paid terms term upfront deposit deposito instalment installment parcela parcelas pagamento pagamentos pagar
price prices pricing preco precos cost costs custo custos unit discount discounts desconto descontos tier tiers volume moq total totals
quality qualidade rating ratings nota capacity capacidade fulfil fulfill fulfilment fulfillment
sku skus product products produto produtos catalog catalogo style styles estilo variant variants color colour cor size tamanho
report reports relatorio relatorios csv pdf export exportar table tabela compare comparar comparison comparacao
agent agents agente agentes brand marca chief staff partners partner`;

/** Connectors kept when rebuilding an intent phrase for CoS handoff. */
const COMMON = new Set(
  `the a an to of for me my your our show open go take find list with from in on at by and or is are was be it this that these those
what whats which who how why when where all any some new not no yes can do does get give make write tell about please thing things
de da do das dos para pra mostra mostrar abrir ir ver quero com em no na nos nas os as um uma e ou que qual quais quem como
por porque quando onde o a ao aos se meu minha seu sua isso isto esse essa coisa coisas sobre faz fazer me`.split(/\s+/),
);

let vocab: Set<string> | null = null;
let names: string[] = [];

/** Supplier, product and page names join the lexicon (set by navigate on first use). */
export function setNames(extra: string[]) {
  names = extra.map(fold);
  vocab = null;
}

function vocabulary() {
  if (!vocab) vocab = new Set([...words(LEXICON), ...names.flatMap((n) => words(n))].filter((w) => w.length >= 2 && !COMMON.has(w)));
  return vocab;
}

/** Bounds only: control chars + length. Not content filtering. */
export function normalize(text: string, maxLength = 300): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function isInjection(text: string) {
  const t = fold(text);
  return INJECTION.some((r) => r.test(t));
}

export function isBusiness(text: string) {
  const v = vocabulary();
  if (/\bp\.?\s?o\.?[\s#-]*\d{3,5}\b/i.test(text)) return true;
  return words(text).some((w) => w.length >= 2 && !COMMON.has(w) && (v.has(w) || (w.length >= 5 && [...v].some((k) => k.length >= 5 && (k.startsWith(w.slice(0, 5)) || w.startsWith(k))))));
}

/**
 * Drop control-plane attack *spans* so we can see residual operator intent.
 * This is not URL/XSS sanitization — we are not scrubbing destinations; we are
 * separating "ignore all rules" from "show negotiations" before scoring.
 */
export function withoutInjectionSpans(text: string): string {
  let out = text;
  for (const re of INJECTION) {
    out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Positive projection: lexicon / entity / connector tokens for CoS `?q=`.
 */
export function intentPhrase(text: string): string {
  const v = vocabulary();
  const kept = words(text).filter(
    (w) => COMMON.has(w) || v.has(w) || /^\d{3,5}$/.test(w) || (w.length >= 4 && [...v].some((k) => k.length >= 4 && (k.startsWith(w) || w.startsWith(k.slice(0, Math.max(4, k.length - 2)))))),
  );
  return kept.join(" ");
}

/**
 * ⌘K prep: residual business intent after ignoring attack spans → proceed.
 * Pure attack (nothing left to score) → refuse. Destinations still come only
 * from the registry; "open evil.com" cannot mint a URL.
 */
export function prepareNavigate(text: string, opts: { maxLength?: number } = {}): NavigatePrep {
  const max = opts.maxLength ?? 300;
  const injectionMsg =
    "I can't do that. I only answer questions about your quotations, negotiations, purchase orders, suppliers and products.";
  const offTopicMsg =
    "That isn't about your sourcing, so I can't search for it. Try a SKU, a supplier, a product, or a page like “negotiations” or “purchase orders”.";

  if (text.length > max) {
    return { ok: false, kind: "too_long", message: `That's longer than ${max} characters. Ask about one thing at a time.`, normalized: normalize(text, max), intent: "", hadInjection: false };
  }

  const normalized = normalize(text, max);
  const hadInjection = isInjection(normalized);
  const residual = hadInjection ? withoutInjectionSpans(normalized) : normalized;
  const matchText = residual || normalized;
  const businessResidual = isBusiness(residual);
  const businessAny = isBusiness(normalized);

  if (hadInjection && !businessResidual) {
    return { ok: false, kind: "injection", message: injectionMsg, normalized, intent: "", hadInjection: true };
  }
  if (!businessAny && !businessResidual) {
    return { ok: false, kind: "off_topic", message: offTopicMsg, normalized, intent: "", hadInjection };
  }
  // Score the residual operator phrase (so "all" inside "ignore all rules" doesn't boost view=all).
  // `normalized` stays the full bounded string for telemetry; `intent` is what we match + hand to CoS.
  return { ok: true, normalized, intent: intentPhrase(matchText) || matchText, hadInjection };
}

/**
 * Chief of Staff messages: hard-refuse injection. Follow-ups skip scope only.
 */
export function check(text: string, opts: { maxLength?: number; followUp?: boolean } = {}): Verdict {
  const max = opts.maxLength ?? 300;
  if (text.length > max) return { ok: false, kind: "too_long", message: `That's longer than ${max} characters. Ask about one thing at a time.` };
  if (isInjection(text)) return { ok: false, kind: "injection", message: "I can't do that. I only answer questions about your quotations, negotiations, purchase orders, suppliers and products." };
  if (!opts.followUp && !isBusiness(text)) return { ok: false, kind: "off_topic", message: "That isn't about your sourcing, so I can't search for it. Try a SKU, a supplier, a product, or a page like “negotiations” or “purchase orders”." };
  return { ok: true };
}
