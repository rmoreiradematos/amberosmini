import { z } from "zod";

/** Hosted app roles. Tests and `bun dev` without a key set each MODEL_* to fake. */
const GEMINI_FLASH = "google/gemini-3-flash";
/** Production has no local Inngest dev server. `bun dev` leaves NODE_ENV unset and keeps the dev server. */
const inngestDevDefault = process.env.NODE_ENV !== "production";

/** Every setting the server reads, validated once at startup. */
const Env = z.object({
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/amberosmini"),
  PORT: z.coerce.number().default(3000),
  /** Talk to the local Inngest dev server instead of Inngest Cloud. Off in production. */
  INNGEST_DEV: z.stringbool().default(inngestDevDefault),
  /** The brand using the app. The catalog is scoped to it (ADR-002). */
  BRAND: z.string().default("valden"),
  /** Models per role: "<provider>/<model-id>" or "fake" (deterministic, no network). */
  MODEL_BRAND: z.string().default(GEMINI_FLASH),
  MODEL_SUPPLIER: z.string().default(GEMINI_FLASH),
  MODEL_PARSER: z.string().default(GEMINI_FLASH),
  MODEL_ASSISTANT: z.string().default(GEMINI_FLASH),
});

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
