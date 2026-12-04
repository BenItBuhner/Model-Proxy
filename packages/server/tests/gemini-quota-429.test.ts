import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type {
  AnthropicCallArgs,
  BaseProvider,
  OpenAICallArgs,
  ProviderCallContext,
} from "../src/providers/base.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { FallbackRouter } from "../src/routing/fallback.ts";
import {
  GEMINI_QUOTA_429_DEFAULT_COOLDOWN_SECONDS,
  classifyGeminiQuota429,
  resolveErrorAction,
} from "../src/routing/error-classification.ts";
import { parseRetryAfterFromErrorBody } from "../src/providers/upstream-fetch.ts";
import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const tmpRoot = join(tmpdir(), `mp-gemini-quota-429-${process.pid}-${Date.now()}`);

const ownerPrincipal: Principal = {
  id: "test-owner",
  userId: "test-owner",
  apiKeyId: undefined,
  email: "owner@example.test",
  role: "owner",
  isOwner: true,
  scopes: ["*"],
  authMethod: "no-auth",
  ownerBypass: true,
  completionLoggingEnabled: false,
};

const KEY_ONE = "gemini-test-key-one";
const KEY_TWO = "gemini-test-key-two";

const GOOGLE_429_BODY = JSON.stringify({
  error: {
    code: 429,
    message:
      "You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 250000, model: gemini-4-hydrogen\nPlease retry in 12.4s.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "RATE_LIMIT_EXCEEDED",
      },
      {
        "@type": "type.googleapis.com/google.rpc.RetryInfo",
        retryDelay: "12.4s",
      },
    ],
  },
});

class GeminiFakeProvider implements BaseProvider {
  readonly providerName = "gemini";
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];

  static calls: Array<{ args: OpenAICallArgs; ctx: ProviderCallContext }> = [];
  static responses: Array<Record<string, unknown> | Error> = [];

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    GeminiFakeProvider.calls.push({ args, ctx });
    const next = GeminiFakeProvider.responses.shift();
    if (next === undefined) throw new Error("No response queued");
    if (next instanceof Error) throw next;
    return next;
  }

  async *streamOpenAI(
    _args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    yield* [];
    throw new Error("not implemented");
  }

  async callAnthropic(
    _args: AnthropicCallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("not implemented");
  }
}

const savedGeminiKeys = new Map<string, string>();

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });

  writeFileSync(
    join(tmpRoot, "providers", "gemini.json"),
    JSON.stringify({
      name: "gemini",
      display_name: "Gemini",
      type: "gemini",
      enabled: true,
      api_keys: { env_var_patterns: ["GEMINI_API_KEY", "GEMINI_API_KEY_{INDEX}"] },
      endpoints: {
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai/",
        completions: "chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "api_key",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      request_config: { timeout_seconds: 60, max_retries: 0 },
      rate_limiting: { enabled: false, cooldown_seconds: 600 },
      error_handling: {
        "401": { action: "global_key_failure" },
        "429": { action: "model_key_failure" },
      },
    }),
  );

  writeFileSync(
    join(tmpRoot, "models", "gemini-4-hydrogen.json"),
    JSON.stringify({
      logical_name: "gemini-4-hydrogen",
      timeout_seconds: 5,
      default_cooldown_seconds: 1,
      model_routings: [
        {
          wire_protocol: "openai",
          provider: "gemini",
          model: "gemini-4-hydrogen",
          context_window: 1048576,
        },
      ],
      fallback_model_routings: [],
    }),
  );

  setPrimaryConfigDirForTests(tmpRoot);
  providerConfigLoader.clearCache();
  providerRegistry.registerProvider("gemini", () => new GeminiFakeProvider());

  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GEMINI_API_KEY(_\d+)?$/.test(key) || value === undefined) continue;
    savedGeminiKeys.set(key, value);
    delete process.env[key];
  }
  process.env.GEMINI_API_KEY_1 = KEY_ONE;
  process.env.GEMINI_API_KEY_2 = KEY_TWO;
  resetKeyState("gemini");
});

afterAll(() => {
  providerRegistry.unregisterProvider("gemini");
  resetKeyState("gemini");
  delete process.env.GEMINI_API_KEY_1;
  delete process.env.GEMINI_API_KEY_2;
  for (const [key, value] of savedGeminiKeys) process.env[key] = value;
  setPrimaryConfigDirForTests(undefined);
  providerConfigLoader.clearCache();
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

describe("parseRetryAfterFromErrorBody (Gemini)", () => {
  test("reads google.rpc.RetryInfo retryDelay and rounds up", () => {
    expect(parseRetryAfterFromErrorBody(GOOGLE_429_BODY)).toBe(13);
  });

  test("reads a bare error.retryDelay duration", () => {
    expect(
      parseRetryAfterFromErrorBody(JSON.stringify({ error: { retryDelay: "60s" } })),
    ).toBe(60);
  });

  test("reads 'Please retry in Ns' when RetryInfo is absent", () => {
    const body = JSON.stringify({
      error: {
        status: "RESOURCE_EXHAUSTED",
        message: "Quota exceeded. Please retry in 5.123s.",
      },
    });
    expect(parseRetryAfterFromErrorBody(body)).toBe(6);
  });

  test("still reads FreeUsageLimitError metadata.retryAfter", () => {
    const body = JSON.stringify({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "limit exceeded" },
      metadata: { retryAfter: 3600 },
    });
    expect(parseRetryAfterFromErrorBody(body)).toBe(3600);
  });

  test("returns undefined for unrelated errors", () => {
    expect(parseRetryAfterFromErrorBody('{"error":"nope"}')).toBeUndefined();
  });
});

describe("classifyGeminiQuota429 / resolveErrorAction", () => {
  test("benches the Gemini key for the model, honors retryDelay, and stops key rotation", () => {
    const err = new ProviderAPIError("gemini API error 429", 429, {
      provider: "gemini",
      body: GOOGLE_429_BODY,
    });
    const classified = classifyGeminiQuota429("gemini", err);
    expect(classified).toBeDefined();
    expect(classified).toEqual({
      action: "model_key_failure",
      cooldownSeconds: 13,
      stopKeyRotation: true,
    });
    expect(resolveErrorAction("gemini", err)).toEqual({
      action: "model_key_failure",
      cooldownSeconds: 13,
      stopKeyRotation: true,
    });
  });

  test("defaults to 60s when no retryDelay or Retry-After is present", () => {
    const err = new ProviderAPIError("gemini API error 429: RESOURCE_EXHAUSTED", 429, {
      provider: "gemini",
      body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota" } }),
    });
    const action = resolveErrorAction("gemini", err);
    expect(action.action).toBe("model_key_failure");
    expect(action.cooldownSeconds).toBe(GEMINI_QUOTA_429_DEFAULT_COOLDOWN_SECONDS);
    expect(action.stopKeyRotation).toBe(true);
  });

  test("honors retryAfterSeconds on the error (Retry-After header)", () => {
    const err = new ProviderAPIError("gemini API error 429", 429, {
      provider: "gemini",
      body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }),
      retryAfterSeconds: 8,
    });
    expect(resolveErrorAction("gemini", err).cooldownSeconds).toBe(8);
  });

  test("does not treat a Groq 429 as a Gemini quota stop", () => {
    const err = new ProviderAPIError("groq API error 429", 429, { provider: "groq" });
    expect(classifyGeminiQuota429("groq", err)).toBeUndefined();
    const action = resolveErrorAction("groq", err);
    expect(action.stopKeyRotation).toBeUndefined();
    expect(action.action).toBe("model_key_failure");
  });
});

describe("FallbackRouter Gemini quota 429", () => {
  test("benches only the limited key and does not retry the rest of the pool", async () => {
    GeminiFakeProvider.calls = [];
    GeminiFakeProvider.responses = [
      new ProviderAPIError("gemini API error 429", 429, {
        provider: "gemini",
        body: GOOGLE_429_BODY,
      }),
      // Would succeed if the router incorrectly rotated to the second key.
      {
        id: "should-not-be-used",
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
      },
    ];
    resetKeyState("gemini");
    providerConfigLoader.clearCache();

    const router = new FallbackRouter({ principal: ownerPrincipal });
    let caught: unknown;
    try {
      await router.callWithFallback({
        logicalModel: "gemini-4-hydrogen",
        requestData: {
          model: "gemini-4-hydrogen",
          messages: [{ role: "user", content: "hi" }],
        },
        targetProtocol: "openai",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RoutingError);
    expect(GeminiFakeProvider.calls).toHaveLength(1);
    expect(GeminiFakeProvider.calls[0]?.ctx.apiKey).toBe(KEY_ONE);

    // A follow-up request should skip the benched key and use the other one.
    GeminiFakeProvider.calls = [];
    GeminiFakeProvider.responses = [
      {
        id: "from-key-two",
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
      },
    ];
    const result = await router.callWithFallback({
      logicalModel: "gemini-4-hydrogen",
      requestData: {
        model: "gemini-4-hydrogen",
        messages: [{ role: "user", content: "hi" }],
      },
      targetProtocol: "openai",
    });
    expect(result["id"]).toBe("from-key-two");
    expect(GeminiFakeProvider.calls).toHaveLength(1);
    expect(GeminiFakeProvider.calls[0]?.ctx.apiKey).toBe(KEY_TWO);
  });
});
