import { z } from "zod";
import { parseModelSpec, PROVIDER_API_KEY } from "./ai/model-spec";

const MODEL_VARS = ["MODEL_BRAND", "MODEL_SUPPLIER", "MODEL_PARSER", "MODEL_ASSISTANT"] as const;

/** Every setting the server reads, validated once at startup. */
const EnvSchema = z
  .object({
    DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/amberosmini"),
    PORT: z.coerce.number().default(3000),
    /** Talk to the local Inngest dev server instead of Inngest Cloud. Off only in production. */
    INNGEST_DEV: z.stringbool().default(true),
    /** The brand using the app. The catalog is scoped to it (ADR-002). */
    BRAND: z.string().default("valden"),
    /** Stdout JSON logs: debug, info, warn, error. */
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
    /** When set, the same JSON lines are posted to a local OpenObserve. Empty means stdout only. */
    OPENOBSERVE_URL: z.string().optional(),
    OPENOBSERVE_USER: z.string().default("root@example.com"),
    OPENOBSERVE_PASSWORD: z.string().optional(),
    OPENOBSERVE_ORG: z.string().default("default"),
    OPENOBSERVE_STREAM: z.string().default("amberosmini"),
    /** Models per role: "<provider>/<model-id>" or "fake" (deterministic, no network). */
    MODEL_BRAND: z.string().default("fake"),
    MODEL_SUPPLIER: z.string().default("fake"),
    MODEL_PARSER: z.string().default("fake"),
    MODEL_ASSISTANT: z.string().default("fake"),
    /** Present so startup can require the key when a MODEL_* uses that provider. */
    ANTHROPIC_API_KEY: z.string().optional(),
    GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    for (const name of MODEL_VARS) {
      let parsed;
      try {
        parsed = parseModelSpec(data[name]);
      } catch (err) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (parsed.kind !== "model") continue;
      const keyVar = PROVIDER_API_KEY[parsed.provider];
      const keyVal = data[keyVar];
      if (!keyVal?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: `${name}=${data[name]} requires ${keyVar} to be set`,
        });
      }
    }
  });

export type Env = Omit<z.infer<typeof EnvSchema>, "ANTHROPIC_API_KEY" | "GOOGLE_GENERATIVE_AI_API_KEY">;

/** Parse and validate env (used at startup and in unit tests). */
export function parseEnv(raw: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.parse(raw);
  const { ANTHROPIC_API_KEY: _a, GOOGLE_GENERATIVE_AI_API_KEY: _g, ...env } = parsed;
  return env;
}

export const env: Env = parseEnv();
