import { describe, expect, test } from "bun:test";
import { resolveErrorAction } from "../src/routing/error-classification.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";

describe("resolveErrorAction WAF / free-slug retirement", () => {
  test("Cloudflare browser_signature_banned 403 cooldowns provider, does not burn keys", () => {
    const err = new ProviderAPIError(
      "groq API error 403",
      403,
      {
        provider: "groq",
        body: JSON.stringify({
          error_code: 1010,
          error_name: "browser_signature_banned",
          cloudflare_error: true,
          detail: "Access denied",
        }),
      },
    );
    const action = resolveErrorAction("groq", err);
    expect(action.action).toBe("provider_cooldown");
    expect(action.cooldownSeconds).toBe(30);
  });

  test("OpenRouter unavailable-for-free 404 fails the route without key cycling cooldown", () => {
    const err = new ProviderAPIError(
      "openrouter API error 404",
      404,
      {
        provider: "openrouter",
        body: JSON.stringify({
          error: {
            message: "This model is unavailable for free. The paid version is available now - use this slug instead: tencent/hy3",
            code: 404,
          },
        }),
      },
    );
    const action = resolveErrorAction("openrouter", err);
    expect(action.action).toBe("fallback_no_cooldown");
  });
});
