import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { fakeModel } from "./fake-model";
import { parseModelSpec } from "./model-spec";

export { KNOWN_PROVIDERS, parseModelSpec, PROVIDER_API_KEY, type KnownProvider, type ModelSpec } from "./model-spec";

/**
 * The provider seam (ADR-007). Application code asks for a role, never for a
 * vendor: the model behind each role is configuration.
 *
 *   "anthropic/claude-sonnet-5-5"  → Anthropic
 *   "google/gemini-3-flash"        → Google
 *   "fake"                         → deterministic, no network (tests, demos without a key)
 */
export function resolveModel(spec: string): LanguageModelV4 {
  const parsed = parseModelSpec(spec);
  if (parsed.kind === "fake") return fakeModel();
  switch (parsed.provider) {
    case "anthropic":
      return anthropic(parsed.modelId) as LanguageModelV4;
    case "google":
      return google(parsed.modelId) as LanguageModelV4;
  }
}
