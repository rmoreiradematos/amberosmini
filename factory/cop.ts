import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * AmberCop, small: every failed check and every blocking review finding is an
 * incident with a signature (the kind of mistake, not the exact text). When
 * the same signature shows up on a second card, it becomes a rule, and rules
 * go into every coder prompt from then on. The factory learns from repeats
 * instead of making the same mistake on every ticket.
 */
export type Incident = { at: string; card: string; signature: string; summary: string };
export type Rule = { signature: string; rule: string; seen: number; cards: string[] };

/** What each kind of repeated mistake turns into, as an instruction to the coder. */
const RULE_TEXT: Record<string, string> = {
  "rewrote-test": "Never edit or delete an existing test to make it pass. If an existing test is wrong, stop and explain why in your summary.",
  "missing-test": "Every behaviour you add or change gets a test in tests/ that fails without your change.",
  "boundary-violation": "Modules talk through each other's index.ts only; never import another module's schema or internals.",
  "type-safety": "No `any`, no non-null assertions on data from outside the function, no casts to silence the compiler.",
  "scope-creep": "Change only what the card asks for. Note anything else you noticed in your summary instead of doing it.",
  "missing-migration": "When you change a Drizzle schema, run `bunx drizzle-kit generate` so the tests see it; the factory reverts drizzle/ before committing and generates the real migration at merge.",
  "destructive-migration":
    "Migrations never drop, rename or retype a table or column, or make a column NOT NULL without a default: expand first, migrate data, contract in a later card. Only when the card asks for a destructive change, add `-- destructive: <reason>` to the migration.",
  "typecheck": "Run `bun run typecheck` before you finish and fix every error.",
  "failing-test": "Run `bun run check` before you finish; don't stop while a test fails.",
};

export function ruleFor(signature: string) {
  return RULE_TEXT[signature] ?? `Avoid repeating this mistake: ${signature}.`;
}

/** A check's output → the kind of failure it is. */
export function signatureOfCheck(output: string): string {
  if (/destructive migration blocked/.test(output)) return "destructive-migration";
  if (/error TS\d+/.test(output)) return "typecheck";
  if (/\(fail\)|✗| fail\b/.test(output)) return "failing-test";
  return "check-failed";
}

export class Cop {
  constructor(private readonly dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  private get incidentsFile() {
    return `${this.dir}/incidents.jsonl`;
  }
  private get rulesFile() {
    return `${this.dir}/rules.json`;
  }

  incidents(): Incident[] {
    if (!existsSync(this.incidentsFile)) return [];
    return readFileSync(this.incidentsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Incident);
  }

  rules(): Rule[] {
    return existsSync(this.rulesFile) ? (JSON.parse(readFileSync(this.rulesFile, "utf8")) as Rule[]) : [];
  }

  /** Records an incident; returns the rule if this one just crossed the "seen on two cards" line. */
  record(card: string, signature: string, summary: string): Rule | null {
    mkdirSync(dirname(this.incidentsFile), { recursive: true });
    appendFileSync(this.incidentsFile, `${JSON.stringify({ at: new Date().toISOString(), card, signature, summary: summary.slice(0, 500) })}\n`);
    const cards = [...new Set(this.incidents().filter((i) => i.signature === signature).map((i) => i.card))];
    const rules = this.rules();
    const existing = rules.find((r) => r.signature === signature);
    if (existing) {
      existing.seen = cards.length;
      existing.cards = cards;
      writeFileSync(this.rulesFile, JSON.stringify(rules, null, 2));
      return null;
    }
    if (cards.length < 2) return null;
    const rule: Rule = { signature, rule: ruleFor(signature), seen: cards.length, cards };
    writeFileSync(this.rulesFile, JSON.stringify([...rules, rule], null, 2));
    return rule;
  }

  /** The rules as prompt text for the coder. */
  prompt(): string {
    const rules = this.rules();
    return rules.length ? `Rules learned from earlier cards (each was broken on at least two cards):\n${rules.map((r) => `- ${r.rule}`).join("\n")}` : "";
  }
}
