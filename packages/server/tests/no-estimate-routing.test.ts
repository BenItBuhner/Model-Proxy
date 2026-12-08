import { rmWithRetry } from "./support.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import type {
  AnthropicCallArgs,
  BaseProvider,
  OpenAICallArgs,
  ProviderCallContext,
} from "../src/providers/base.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { streamErrorFromChunk } from "../src/providers/stream-error.ts";
import { FallbackRouter } from "../src/routing/fallback.ts";
import { isContextLengthError, resolveErrorAction } from "../src/routing/error-classification.ts";
import { analyzeRequestForRouting } from "../src/routing/request-analysis.ts";
import { normalizeUsageFromResponse } from "../src/observability/usage.ts";
import {
  recentRequestLogs,
  recordRequestFinish,
  recordRequestStart,
  resetRequestLogForTests,
  stripEstimatedUsage,
} from "../src/server/request-log.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import type { Principal } from "../src/storage/identity-store.ts";
import { resetLimitStoreForTests } from "../src/storage/limit-store.ts";

const tmpRoot = join(tmpdir(), `mp-no-estimate-${process.pid}-${Date.now()}`);
const PROVIDERS = ["noest-a", "noest-b", "noest-paid", "noest-vision"];

const owner: Principal = {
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

class Scripted implements BaseProvider {
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: Array<{ provider: string; args: OpenAICallArgs }> = [];
  static calls2: string[] = [];
  static plan: Record<string, Array<Record<string, unknown> | Error | string[]>> = {};
  constructor(readonly providerName: string) {}
  private next(): Record<string, unknown> | Error | string[] {
    const q = Scripted.plan[this.providerName] ?? [];
    const n = q.shift();
    if (n === undefined) throw new Error(`no script for ${this.providerName}`);
    return n;
  }
  async callOpenAI(
    args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    Scripted.calls.push({ provider: this.providerName, args });
    const n = this.next();
    if (n instanceof Error) throw n;
    if (Array.isArray(n)) throw new Error("stream script used for call");
    return n;
  }
  async *streamOpenAI(
    args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    Scripted.calls.push({ provider: this.providerName, args });
    const n = this.next();
    if (n instanceof Error) throw n;
    if (!Array.isArray(n)) throw new Error("call script used for stream");
    for (const c of n) yield c;
  }
  async callAnthropic(
    _a: AnthropicCallArgs,
    _c: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("not implemented");
  }
}

const ok = (id: string) => ({
  id,
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: id }, finish_reason: "stop" }],
});
const chunk = (text: string) =>
  `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
const DONE = "data: [DONE]\n\n";
const free = { user_cost: { input_per_1m: 0, output_per_1m: 0 } };
const paid = { user_cost: { input_per_1m: 1, output_per_1m: 2 } };
const imageRequest = (model: string) => ({
  model,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,abc" } },
      ],
    },
  ],
});

function writeModel(name: string, routes: Array<Record<string, unknown>>): void {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 0,
      model_routings: routes,
    }),
  );
}

const router = () => new FallbackRouter({ principal: owner });

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  setPrimaryConfigDirForTests(tmpRoot);
  setStorageRootForTests(join(tmpRoot, ".storage"));
  providerConfigLoader.clearCache();
  for (const p of PROVIDERS) {
    writeFileSync(
      join(tmpRoot, "providers", `${p}.json`),
      JSON.stringify({
        name: p,
        display_name: p,
        enabled: true,
        api_keys: { env_var_patterns: ["NOEST_API_KEY"] },
        endpoints: {
          base_url: "https://noest.local/v1",
          completions: "/chat/completions",
          compatible_format: "openai",
        },
        authentication: {
          type: "bearer",
          header_name: "Authorization",
          header_format: "Bearer {api_key}",
        },
      }),
    );
    providerRegistry.registerProvider(p, () => new Scripted(p));
  }
  // Tiny declared windows: a heuristic gate would have skipped route A.
  writeModel("noest-ctx", [
    {
      provider: "noest-a",
      model: "a-backend",
      wire_protocol: "openai",
      context_window: 4,
      pricing: free,
    },
    {
      provider: "noest-b",
      model: "b-backend",
      wire_protocol: "openai",
      context_window: 8,
      pricing: free,
    },
  ]);
  writeModel("noest-ctx-paid", [
    { provider: "noest-a", model: "a-backend", wire_protocol: "openai", pricing: free },
    { provider: "noest-paid", model: "paid-backend", wire_protocol: "openai", pricing: paid },
  ]);
  writeModel("noest-vision-chain", [
    {
      provider: "noest-a",
      model: "text-only",
      wire_protocol: "openai",
      capabilities: { multimodal: false },
    },
    {
      provider: "noest-vision",
      model: "vision",
      wire_protocol: "openai",
      capabilities: { multimodal: true },
    },
  ]);
  writeModel("noest-text-only", [
    {
      provider: "noest-a",
      model: "text-only",
      wire_protocol: "openai",
      capabilities: { multimodal: false },
    },
  ]);
  process.env.NOEST_API_KEY = "noest-key";
});

afterAll(() => {
  for (const p of PROVIDERS) {
    providerRegistry.unregisterProvider(p);
    resetKeyState(p);
  }
  delete process.env.NOEST_API_KEY;
  setStorageRootForTests(undefined);
  setPrimaryConfigDirForTests(undefined);
  providerConfigLoader.clearCache();
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  Scripted.calls = [];
  Scripted.plan = {};
  for (const p of PROVIDERS) resetKeyState(p);
  delete process.env.MODEL_PROXY_IMAGE_DESCRIPTION_AUTO;
  delete process.env.MODEL_PROXY_IMAGE_DESCRIPTION_MODEL;
});

// ------------------------------------------------------------------ (d)
describe("(d) no heuristic context gate; real context-length errors fall back", () => {
  test("routing analysis carries no token estimate", () => {
    const analysis = analyzeRequestForRouting({
      model: "x",
      messages: [{ role: "user", content: "x".repeat(50_000) }],
    });
    expect(Object.keys(analysis)).toEqual(["hasMultimodalContent"]);
  });

  test("a large request is still sent to a route with a tiny declared context_window", async () => {
    Scripted.plan["noest-a"] = [ok("a-answered")];
    const res = await router().callWithFallback({
      logicalModel: "noest-ctx",
      requestData: {
        model: "noest-ctx",
        messages: [{ role: "user", content: "word ".repeat(5000) }],
      },
      targetProtocol: "openai",
    });
    expect(res["id"]).toBe("a-answered");
    expect(Scripted.calls.map((c) => c.provider)).toEqual(["noest-a"]);
  });

  test("HTTP 400 context-length error maps as context-length and falls back", async () => {
    const err = new ProviderAPIError("noest-a API error 400", 400, {
      body: '{"error":{"message":"This model\'s maximum context length is 4 tokens","code":"context_length_exceeded"}}',
    });
    expect(isContextLengthError(err)).toBe(true);
    expect(resolveErrorAction("noest-a", err).action).toBe("fallback_no_cooldown");
    Scripted.plan["noest-a"] = [err];
    Scripted.plan["noest-b"] = [ok("b-answered")];
    const res = await router().callWithFallback({
      logicalModel: "noest-ctx",
      requestData: { model: "noest-ctx", messages: [{ role: "user", content: "hi" }] },
      targetProtocol: "openai",
    });
    expect(res["id"]).toBe("b-answered");
    expect(Scripted.calls.map((c) => c.provider)).toEqual(["noest-a", "noest-b"]);
  });

  test("context-length error inside a 200 stream (before content) falls back", async () => {
    const frame =
      'data: {"error":{"message":"Input is too long: prompt exceeds the context window","type":"invalid_request_error"}}\n\n';
    expect(streamErrorFromChunk(frame, "noest-a")?.status).toBe(400);
    Scripted.plan["noest-a"] = [[frame]];
    Scripted.plan["noest-b"] = [[chunk("b-streamed"), DONE]];
    const out: string[] = [];
    for await (const c of router().streamWithFallback({
      logicalModel: "noest-ctx",
      requestData: {
        model: "noest-ctx",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      },
      targetProtocol: "openai",
    }))
      out.push(c);
    expect(out.join("")).toContain("b-streamed");
    expect(Scripted.calls.map((c) => c.provider)).toEqual(["noest-a", "noest-b"]);
  });

  test("throughput limits are not treated as context overflow", () => {
    const tpm = new ProviderAPIError("x", 429, {
      body: "Rate limit reached: too many tokens per minute",
    });
    expect(isContextLengthError(tpm)).toBe(false);
    const tpm400 = new ProviderAPIError("x", 400, { body: "too many tokens per minute (TPM)" });
    expect(isContextLengthError(tpm400)).toBe(false);
  });

  test("a real context overflow never escalates to a paid route; surfaces a 400", async () => {
    Scripted.plan["noest-a"] = [
      new ProviderAPIError("noest-a API error 400", 400, {
        body: "prompt is too long: 300000 tokens > 262144 maximum",
      }),
    ];
    Scripted.plan["noest-paid"] = [ok("paid-should-not-run")];
    let caught: unknown;
    try {
      await router().callWithFallback({
        logicalModel: "noest-ctx-paid",
        requestData: { model: "noest-ctx-paid", messages: [{ role: "user", content: "hi" }] },
        targetProtocol: "openai",
      });
    } catch (e) {
      caught = e;
    }
    expect(Scripted.calls.map((c) => c.provider)).toEqual(["noest-a"]);
    const dominant = (
      caught as { dominantError: () => { status: number; code?: string } | undefined }
    ).dominantError();
    expect(dominant?.status).toBe(400);
    expect(dominant?.code).toBe("context_length_exceeded");
  });
});

// ------------------------------------------------------------------ (e)
describe("(e) only upstream usage is recorded", () => {
  test("stripEstimatedUsage drops anything flagged estimated", () => {
    const out = stripEstimatedUsage({
      promptTokens: 100,
      promptTokensEstimated: true,
      completionTokens: 7,
      completionTokensEstimated: false,
      totalTokens: 107,
      cacheReadTokens: undefined,
      cacheCreationTokens: undefined,
      cachedTokens: undefined,
    });
    expect(out.promptTokens).toBeUndefined();
    expect(out.totalTokens).toBeUndefined();
    expect(out.completionTokens).toBe(7);
    expect(out.promptTokensEstimated).toBe(false);
  });

  test("a provider usage block marked estimated is ignored", () => {
    const usage = normalizeUsageFromResponse("openai", {
      usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, estimated: true },
    });
    expect(usage.promptTokens).toBeUndefined();
    expect(usage.completionTokens).toBeUndefined();
  });

  test("request log: no usage -> null tokens and zero cost; real usage is kept", () => {
    resetRequestLogForTests();
    resetLimitStoreForTests();
    recordRequestStart({
      requestId: "noest-1",
      endpoint: "/v1/chat/completions",
      method: "POST",
      requestedModel: "m",
      isStreaming: true,
      enforceMode: false,
    });
    recordRequestFinish({ requestId: "noest-1", responseStatus: 200, responseTimeMs: 5 });
    recordRequestStart({
      requestId: "noest-2",
      endpoint: "/v1/chat/completions",
      method: "POST",
      requestedModel: "m",
      wireProtocol: "openai",
      isStreaming: false,
      enforceMode: false,
    });
    recordRequestFinish({
      requestId: "noest-2",
      responseStatus: 200,
      responseTimeMs: 5,
      responseBody: {
        usage: { prompt_tokens: 142577, completion_tokens: 12, total_tokens: 142589 },
      },
    });
    const logs = recentRequestLogs(10);
    const none = logs.find((r) => r.requestId === "noest-1")!;
    expect(none.promptTokens).toBeUndefined();
    expect(none.completionTokens).toBeUndefined();
    expect(none.totalTokens).toBeUndefined();
    expect(none.promptTokensEstimated).toBe(false);
    expect(none.completionTokensEstimated).toBe(false);
    const real = logs.find((r) => r.requestId === "noest-2")!;
    expect(real.promptTokens).toBe(142577);
    expect(real.completionTokens).toBe(12);
    expect(real.totalTokens).toBe(142589);
    resetRequestLogForTests();
    resetLimitStoreForTests();
  });

  test("no proxy-side estimator module remains", () => {
    const src = resolve(import.meta.dir, "../src/observability/context-estimate.ts");
    expect(() => readFileSync(src)).toThrow();
  });
});

// ------------------------------------------------------------------ (g)
describe("(g) image requests never reach text-only routes", () => {
  test("skips a text-only route and uses the vision route", async () => {
    Scripted.plan["noest-vision"] = [ok("seen")];
    const res = await router().callWithFallback({
      logicalModel: "noest-vision-chain",
      requestData: imageRequest("noest-vision-chain"),
      targetProtocol: "openai",
    });
    expect(res["id"]).toBe("seen");
    expect(Scripted.calls.map((c) => c.provider)).toEqual(["noest-vision"]);
  });

  test("text-only requests still use the text-only route first", async () => {
    Scripted.plan["noest-a"] = [ok("text")];
    const res = await router().callWithFallback({
      logicalModel: "noest-vision-chain",
      requestData: { model: "noest-vision-chain", messages: [{ role: "user", content: "hi" }] },
      targetProtocol: "openai",
    });
    expect(res["id"]).toBe("text");
  });

  test("only text-only routes -> clear 400, nothing sent upstream", async () => {
    let caught: unknown;
    try {
      await router().callWithFallback({
        logicalModel: "noest-text-only",
        requestData: imageRequest("noest-text-only"),
        targetProtocol: "openai",
      });
    } catch (e) {
      caught = e;
    }
    expect(Scripted.calls).toEqual([]);
    const dominant = (
      caught as {
        dominantError: () => { status: number; code?: string; message: string } | undefined;
      }
    ).dominantError();
    expect(dominant?.status).toBe(400);
    expect(dominant?.code).toBe("image_input_unsupported");
    expect(dominant?.message).toContain("cannot accept image input");
  });

  test("streaming image request to only text-only routes -> 400 before any upstream call", async () => {
    let caught: unknown;
    try {
      for await (const _ of router().streamWithFallback({
        logicalModel: "noest-text-only",
        requestData: { ...imageRequest("noest-text-only"), stream: true },
        targetProtocol: "openai",
      })) {
        // no-op
      }
    } catch (e) {
      caught = e;
    }
    expect(Scripted.calls).toEqual([]);
    expect(
      (caught as { dominantError: () => { status: number } | undefined }).dominantError()?.status,
    ).toBe(400);
  });

  test("hermetic model config preserves an explicit text-only capability", () => {
    const cfg = JSON.parse(
      readFileSync(resolve(tmpRoot, "models", "noest-text-only.json"), "utf8"),
    ) as {
      model_routings: Array<{
        provider: string;
        model: string;
        capabilities?: { multimodal?: boolean };
      }>;
    };
    const route = cfg.model_routings.find(
      (candidate) => candidate.provider === "noest-a" && candidate.model === "text-only",
    );
    expect(route?.capabilities?.multimodal).toBe(false);
  });
});
