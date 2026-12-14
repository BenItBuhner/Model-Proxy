import { describe, expect, test } from "bun:test";

import { LEGACY_PROVIDER_TYPES, ProviderTypeSchema } from "../src/schemas/provider.ts";

describe("provider contracts", () => {
  test.each(["openai-compat", "anthropic", "gemini"])(
    "accepts official API transport %s",
    (type) => {
      expect(ProviderTypeSchema.parse(type)).toBe(type);
    },
  );

  test.each([...LEGACY_PROVIDER_TYPES])("accepts opt-out legacy transport %s", (type) => {
    expect(ProviderTypeSchema.parse(type)).toBe(type);
  });

  test("rejects unknown transports", () => {
    expect(ProviderTypeSchema.safeParse("not-a-transport").success).toBe(false);
  });

  test("claude-subscription is a legacy (switchable) transport", () => {
    expect(LEGACY_PROVIDER_TYPES).toContain("claude-subscription");
  });

  test.each(["codex-oauth"])("rejects retired transport %s", (type) => {
    expect(ProviderTypeSchema.safeParse(type).success).toBe(false);
  });
});
