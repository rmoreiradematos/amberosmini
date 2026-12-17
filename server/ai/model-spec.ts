/**
 * Model setting shape shared by startup env validation and resolveModel
 * (ADR-007). Kept free of provider SDKs so importing it from env.ts stays cheap.
 */

/** Providers the app knows how to construct. */
export const KNOWN_PROVIDERS = ["anthropic", "google"] as const;
export type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

/** Env var that must be set when a MODEL_* points at this provider. */
export const PROVIDER_API_KEY = {
  anthropic: "ANTHROPIC_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
} as const satisfies Record<KnownProvider, string>;

export type ModelSpec =
  | { kind: "fake" }
  | { kind: "model"; provider: KnownProvider; modelId: string };

/**
 * Parse a model setting: "fake" or "<provider>/<model-id>".
 * One source of truth for format and known providers.
 */
export function parseModelSpec(spec: string): ModelSpec {
  if (spec === "fake") return { kind: "fake" };
  const [provider, ...rest] = spec.split("/");
  const modelId = rest.join("/");
  if (!provider || !modelId) throw new Error(`Model "${spec}" must look like "<provider>/<model-id>" or "fake"`);
  if (!(KNOWN_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Unknown model provider "${provider}" in "${spec}"`);
  }
  return { kind: "model", provider: provider as KnownProvider, modelId };
}
