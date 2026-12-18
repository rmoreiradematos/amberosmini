import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";
import { parseModelSpec } from "../server/ai/model-spec";
import { parseEnv } from "../server/env";

function envIssueMessages(run: () => unknown): string[] {
  try {
    run();
    throw new Error("expected parseEnv to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(ZodError);
    return (err as ZodError).issues.map((i) => i.message);
  }
}

describe("parseModelSpec", () => {
  test("accepts fake and known provider/model-id specs", () => {
    expect(parseModelSpec("fake")).toEqual({ kind: "fake" });
    expect(parseModelSpec("anthropic/claude-sonnet-5-5")).toEqual({
      kind: "model",
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
    });
    expect(parseModelSpec("google/gemini-3-flash")).toEqual({
      kind: "model",
      provider: "google",
      modelId: "gemini-3-flash",
    });
  });

  test("rejects an unknown provider", () => {
    expect(() => parseModelSpec("anthropc/claude-sonnet-5-5")).toThrow(/Unknown model provider "anthropc"/);
  });

  test("rejects a missing model id", () => {
    expect(() => parseModelSpec("anthropic")).toThrow(/must look like "<provider>\/<model-id>" or "fake"/);
    expect(() => parseModelSpec("anthropic/")).toThrow(/must look like "<provider>\/<model-id>" or "fake"/);
  });
});

describe("parseEnv model settings", () => {
  test("defaults all role models to deterministic offline fake mode", () => {
    const env = parseEnv({});
    expect(env.MODEL_BRAND).toBe("fake");
    expect(env.MODEL_SUPPLIER).toBe("fake");
    expect(env.MODEL_PARSER).toBe("fake");
  });

  test("accepts valid MODEL_* specs when the provider key is set", () => {
    const env = parseEnv({
      MODEL_BRAND: "anthropic/claude-sonnet-5-5",
      MODEL_SUPPLIER: "google/gemini-3-flash",
      MODEL_PARSER: "fake",
      ANTHROPIC_API_KEY: "sk-test",
      GOOGLE_GENERATIVE_AI_API_KEY: "ga-test",
    });
    expect(env.MODEL_BRAND).toBe("anthropic/claude-sonnet-5-5");
    expect(env.MODEL_SUPPLIER).toBe("google/gemini-3-flash");
  });

  test("fails when a real provider is set without its API key", () => {
    const anthropic = envIssueMessages(() =>
      parseEnv({
        MODEL_BRAND: "anthropic/claude-sonnet-5-5",
        MODEL_SUPPLIER: "fake",
        MODEL_PARSER: "fake",
      }),
    );
    expect(anthropic.some((m) => m.includes("ANTHROPIC_API_KEY"))).toBe(true);

    const google = envIssueMessages(() =>
      parseEnv({
        MODEL_BRAND: "fake",
        MODEL_SUPPLIER: "google/gemini-3-flash",
        MODEL_PARSER: "fake",
        GOOGLE_GENERATIVE_AI_API_KEY: "",
      }),
    );
    expect(google.some((m) => m.includes("GOOGLE_GENERATIVE_AI_API_KEY"))).toBe(true);
  });

  test("fails on a bad MODEL_* provider or missing id at parse time", () => {
    const badProvider = envIssueMessages(() =>
      parseEnv({
        MODEL_PARSER: "anthropc/claude-haiku-5-5",
        MODEL_BRAND: "fake",
        MODEL_SUPPLIER: "fake",
      }),
    );
    expect(badProvider.some((m) => m.includes('Unknown model provider "anthropc"'))).toBe(true);

    const missingId = envIssueMessages(() =>
      parseEnv({
        MODEL_BRAND: "anthropic",
        MODEL_SUPPLIER: "fake",
        MODEL_PARSER: "fake",
      }),
    );
    expect(missingId.some((m) => m.includes('must look like "<provider>/<model-id>" or "fake"'))).toBe(true);
  });
});
