import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { fakeModel } from "./fake-model";

/**
 * The provider seam (ADR-007). Application code asks for a role, never for a
 * vendor: the model behind each role is configuration.
 *
 *   "anthropic/claude-sonnet-5-5"  → Anthropic
 *   "google/gemini-3-flash"        → Google
 *   "fake"                         → deterministic, no network (tests, demos without a key)
 */
export function resolveModel(spec: string): LanguageModelV4 {
  if (spec === "fake") return fakeModel();
  const [provider, ...rest] = spec.split("/");
  const id = rest.join("/");
  if (!id) throw new Error(`Model "${spec}" must look like "<provider>/<model-id>" or "fake"`);
  switch (provider) {
    case "anthropic":
      return anthropic(id) as LanguageModelV4;
    case "google":
      return google(id) as LanguageModelV4;
    default:
      throw new Error(`Unknown model provider "${provider}" in "${spec}"`);
  }
}
