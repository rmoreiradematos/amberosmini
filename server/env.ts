import { z } from "zod";

/** Every setting the server reads, validated once at startup. */
const Env = z.object({
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/amberosmini"),
  PORT: z.coerce.number().default(3000),
  /** Talk to the local Inngest dev server instead of Inngest Cloud. Off only in production. */
  INNGEST_DEV: z.stringbool().default(true),
  /** The brand using the app. The catalog is scoped to it (ADR-002). */
  BRAND: z.string().default("valden"),
  /** Models per role: "<provider>/<model-id>" or "fake" (deterministic, no network). */
  MODEL_BRAND: z.string().default("fake"),
  MODEL_SUPPLIER: z.string().default("fake"),
  MODEL_PARSER: z.string().default("fake"),
  MODEL_ASSISTANT: z.string().default("fake"),
});

export type Env = z.infer<typeof Env>;
export const env: Env = Env.parse(process.env);
