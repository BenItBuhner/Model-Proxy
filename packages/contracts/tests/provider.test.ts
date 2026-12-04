import { describe, expect, test } from "bun:test";

import { ProviderTypeSchema } from "../src/schemas/provider.ts";

describe("API-first provider contracts", () => {
  test.each(["openai-compat", "anthropic", "gemini"])(
    "accepts official API transport %s",
    (type) => {
      expect(ProviderTypeSchema.parse(type)).toBe(type);
    },
  );

  test.each(["codex", "supergrok", "prism-astra", "kimi-web", "opencode"])(
    "rejects retired consumer/web transport %s",
    (type) => {
      expect(ProviderTypeSchema.safeParse(type).success).toBe(false);
    },
  );
});
