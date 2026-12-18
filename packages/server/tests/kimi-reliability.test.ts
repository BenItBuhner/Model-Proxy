import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { modelConfigLoader } from "../src/config/model-loader.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import type {
  AnthropicCallArgs,
  BaseProvider,
  OpenAICallArgs,
  ProviderCallContext,
} from "../src/providers/base.ts";
import { ProviderAPIError, ProviderTimeoutError } from "../src/providers/errors.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { KeyCycleTracker, resetKeyState } from "../src/providers/api-key-manager.ts";
import { FallbackRouter, MidStreamRouteError } from "../src/routing/fallback.ts";
import { isTransientRouteError, resolveErrorAction } from "../src/routing/error-classification.ts";
import { routeBodyDefaultsFor } from "../src/routing/executor.ts";
import {
  resetRouteBreakers,
  routeBreakerOpenReason,
  tripRouteBreaker,
} from "../src/routing/route-breaker.ts";
import { retiredModelInfo, retiredModelMessage } from "../src/config/retired-models.ts";
import { OpenAIProvider } from "../src/providers/openai-provider.ts";
import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const tmpRoot = join(tmpdir(), `mp-kimi-rel-${process.pid}-${Date.now()}`);
const owner: Principal = {
  id: "o",
  userId: "o",
  apiKeyId: undefined,
  email: "o@example.test",
  role: "owner",
  isOwner: true,
  scopes: ["*"],
  authMethod: "no-auth",
  ownerBypass: true,
  completionLoggingEnabled: false,
};
const router = () => new FallbackRouter({ principal: owner, random: () => 0.5 });

type Step = Record<string, unknown> | Error;
type StreamStep = string[] | Error | { chunks: string[]; thenThrow: Error };

class OvProvider implements BaseProvider {
  readonly providerName = "ovfake";
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: Array<{
    model: string;
    key: string;
    maxTokens?: unknown;
    maxCompletion?: unknown;
  }> = [];
  static byModel = new Map<string, Step[]>();
  static streams: StreamStep[] = [];

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    OvProvider.calls.push({
      model: args.model,
      key: ctx.apiKey,
      maxTokens: args.max_tokens,
      maxCompletion: args.max_completion_tokens,
    });
    const q = OvProvider.byModel.get(args.model) ?? [];
    const next = q.shift();
    if (next === undefined) return ok("default");
    if (next instanceof Error) throw next;
    return next;
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    OvProvider.calls.push({ model: args.model, key: ctx.apiKey });
    const next = OvProvider.streams.shift();
    if (next === undefined) throw new Error("no stream queued");
    if (next instanceof Error) throw next;
    const chunks = Array.isArray(next) ? next : next.chunks;
    for (const c of chunks) yield c;
    if (!Array.isArray(next)) throw next.thenThrow;
  }

  async callAnthropic(
    _a: AnthropicCallArgs,
    _c: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("n/a");
  }
}

function ok(text: string): Record<string, unknown> {
  return {
    id: "x",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  };
}
const overloaded = () =>
  new ProviderAPIError("nvidia API error 503: Service temporarily overloaded", 503, {
    provider: "ovfake",
    body: JSON.stringify({
      message: "Service temporarily overloaded",
      type: "Overloaded",
      code: 503,
    }),
  });
const queueLimit = () =>
  new ProviderAPIError("ovfake API error 503", 503, {
    provider: "ovfake",
    body: JSON.stringify({ detail: "queue max_wait_ms limit reached" }),
  });
const rateLimited = () =>
  new ProviderAPIError("ovfake API error 429: Too Many Requests", 429, {
    provider: "ovfake",
    body: '{"status":429}',
  });
const chunk = (content: string, finish?: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

function model(name: string, route: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 1,
      model_routings: [{ provider: "ovfake", wire_protocol: "openai", ...route }],
      ...extra,
    }),
  );
}

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  writeFileSync(
    join(tmpRoot, "providers", "ovfake.json"),
    JSON.stringify({
      name: "ovfake",
      display_name: "Overload Fake",
      enabled: true,
      api_keys: { env_var_patterns: ["OVFAKE_API_KEY_{INDEX}"] },
      endpoints: {
        base_url: "https://ovfake.local/v1",
        completions: "/chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      rate_limiting: { enabled: false, cooldown_seconds: 180 },
      // The live NVIDIA config used to bench the whole provider on any 429.
      error_handling: {
        "429": { action: "provider_cooldown" },
        "503": { action: "model_key_failure" },
      },
    }),
  );
  writeFileSync(
    join(tmpRoot, "retired-models.json"),
    JSON.stringify({
      _comment: "ignored",
      "old-kimi": {
        retired_at: "2026-12-03",
        reason: "NVIDIA NIM removed moonshotai/kimi-k3 (410 Gone).",
        replacement: "kimi-k3.1-pro",
      },
    }),
  );
  const retry = { max_total_seconds: 3, base_delay_seconds: 0.01, max_delay_seconds: 0.02 };
  model("ov-retry", { model: "ov-kimi", overload_retry: retry });
  model("ov-budget", { model: "ov-budget", overload_retry: { ...retry, max_total_seconds: 1.5 } });
  model("ov-plain", { model: "ov-plain" });
  model("ov-other", { model: "ov-other" });
  model("ov-stream", { model: "ov-stream", overload_retry: retry });
  model("ov-circuit", { model: "ov-circuit", overload_retry: retry });
  model(
    "ov-multi",
    { model: "ov-multi-a" },
    {
      fallback_model_routings: [],
      model_routings: [
        { provider: "ovfake", wire_protocol: "openai", model: "ov-multi-a" },
        { provider: "ovfake", wire_protocol: "openai", model: "ov-multi-b" },
      ],
    },
  );
  model("ov-defaults", {
    model: "ov-def",
    openai_body_defaults: { max_tokens: 32768, temperature: 0.2 },
  });
  setPrimaryConfigDirForTests(tmpRoot);
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  providerRegistry.registerProvider("ovfake", () => new OvProvider());
  process.env.OVFAKE_API_KEY_1 = "ov-key-1111";
  process.env.OVFAKE_API_KEY_2 = "ov-key-2222";
  process.env.OVFAKE_API_KEY_3 = "ov-key-3333";
});

afterAll(() => {
  setPrimaryConfigDirForTests(undefined);
  providerRegistry.unregisterProvider("ovfake");
  resetKeyState("ovfake");
  delete process.env.OVFAKE_API_KEY_1;
  delete process.env.OVFAKE_API_KEY_2;
  delete process.env.OVFAKE_API_KEY_3;
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetKeyState("ovfake");
  resetRouteBreakers();
  OvProvider.calls = [];
  OvProvider.byModel = new Map();
  OvProvider.streams = [];
});

const req = { model: "x", messages: [{ role: "user", content: "hi" }] };

describe("transient classification", () => {
  test("503 overloaded, queue limit, 429, timeouts and pre-output stream drops are transient", () => {
    expect(isTransientRouteError(overloaded())).toBe(true);
    expect(isTransientRouteError(queueLimit())).toBe(true);
    expect(isTransientRouteError(rateLimited())).toBe(true);
    expect(isTransientRouteError(new ProviderTimeoutError("timed out", 1000))).toBe(true);
    expect(
      isTransientRouteError(
        new ProviderAPIError("x stream closed without finish_reason or [DONE]", 502),
      ),
    ).toBe(true);
  });
  test("request-shaped failures are not transient", () => {
    expect(isTransientRouteError(new ProviderAPIError("bad", 400, { body: "{}" }))).toBe(false);
    expect(isTransientRouteError(new ProviderAPIError("gone", 410, { body: "{}" }))).toBe(false);
    expect(isTransientRouteError(new ProviderAPIError("auth", 401, { body: "{}" }))).toBe(false);
    expect(
      isTransientRouteError(
        new ProviderAPIError("ctx", 400, { body: "maximum context length is 1000 tokens" }),
      ),
    ).toBe(false);
  });
});

describe("429 is scoped to (model, key)", () => {
  test("a configured provider_cooldown 429 becomes a model+key bench with a 60 s default", () => {
    const a = resolveErrorAction("ovfake", rateLimited());
    expect(a.action).toBe("model_key_failure");
    expect(a.cooldownSeconds).toBe(60);
  });
  test("Retry-After wins over the default", () => {
    const err = new ProviderAPIError("429", 429, {
      provider: "ovfake",
      body: "{}",
      retryAfterSeconds: 7,
    });
    expect(resolveErrorAction("ovfake", err).cooldownSeconds).toBe(7);
  });
  test("429s on one model do not bench other models' keys", async () => {
    OvProvider.byModel.set("ov-plain", [rateLimited(), rateLimited(), rateLimited()]);
    await expect(
      router().callWithFallback({
        logicalModel: "ov-plain",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    // Same provider, other model: all three keys still usable.
    const t = new KeyCycleTracker({ provider: "ovfake", model: "ov-other" });
    expect(t.allKeysInCooldown()).toBe(false);
    const res = await router().callWithFallback({
      logicalModel: "ov-other",
      requestData: req,
      targetProtocol: "openai",
    });
    expect((res["choices"] as Array<Record<string, unknown>>)[0]).toBeDefined();
    // ...while the 429'd model's keys are benched.
    expect(new KeyCycleTracker({ provider: "ovfake", model: "ov-plain" }).allKeysInCooldown()).toBe(
      true,
    );
  });
});

describe("overload_retry (same route, backoff, key rotation, no fallback)", () => {
  test("non-stream: 503 overloaded / queue-limit passes are retried until success", async () => {
    OvProvider.byModel.set("ov-kimi", [
      overloaded(),
      overloaded(),
      overloaded(),
      queueLimit(),
      overloaded(),
      ok("hi"),
    ]);
    const res = await router().callWithFallback({
      logicalModel: "ov-retry",
      requestData: req,
      targetProtocol: "openai",
    });
    expect(
      (
        (res["choices"] as Array<Record<string, unknown>>)[0]!["message"] as Record<string, unknown>
      )["content"],
    ).toBe("hi");
    expect(OvProvider.calls.length).toBe(6);
    expect(new Set(OvProvider.calls.map((c) => c.key)).size).toBe(3); // rotated keys
    expect(OvProvider.calls.every((c) => c.model === "ov-kimi")).toBe(true); // never another model
  });

  test("without overload_retry the route fails after one pass", async () => {
    OvProvider.byModel.set("ov-plain", [overloaded(), overloaded(), overloaded(), ok("late")]);
    await expect(
      router().callWithFallback({
        logicalModel: "ov-plain",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    expect(OvProvider.calls.length).toBe(3);
  });

  test("returns a clean RoutingError once the time budget is used", async () => {
    OvProvider.byModel.set(
      "ov-budget",
      Array.from({ length: 500 }, () => overloaded()),
    );
    const t0 = Date.now();
    const err = await router()
      .callWithFallback({ logicalModel: "ov-budget", requestData: req, targetProtocol: "openai" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(OvProvider.calls.length).toBeGreaterThanOrEqual(3);
    expect((err as RoutingError).dominantError()?.status).toBe(503);
    expect((err as RoutingError).message.split("\n").length).toBeLessThan(20);
  });

  test("non-transient errors are not retried", async () => {
    const bad = () => new ProviderAPIError("bad request", 400, { body: "{}" });
    OvProvider.byModel.set("ov-kimi", [bad(), bad(), bad(), ok("never")]);
    await expect(
      router().callWithFallback({
        logicalModel: "ov-retry",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeDefined();
    expect(OvProvider.calls.length).toBe(3); // one pass over the keys, no backoff passes
  });

  test("stream: failures before the first byte are retried on the same route", async () => {
    OvProvider.streams = [
      overloaded(),
      overloaded(),
      new ProviderAPIError("ovfake stream closed without finish_reason or [DONE]", 502),
      overloaded(),
      [chunk("hello", "stop"), "data: [DONE]\n\n"],
    ];
    const out: string[] = [];
    for await (const c of router().streamWithFallback({
      logicalModel: "ov-stream",
      requestData: { ...req, stream: true },
      targetProtocol: "openai",
    }))
      out.push(c);
    expect(out.join("")).toContain("hello");
    expect(out.filter((c) => c.includes("hello")).length).toBe(1);
    expect(OvProvider.calls.length).toBe(5);
  });

  test("stream: a failure after output reached the client ends the stream (no retry, no duplicate)", async () => {
    OvProvider.streams = [
      {
        chunks: [chunk("part one ")],
        thenThrow: new ProviderAPIError(
          "ovfake stream closed without finish_reason or [DONE]",
          502,
        ),
      },
      [chunk("SHOULD NOT APPEAR", "stop"), "data: [DONE]\n\n"],
    ];
    const out: string[] = [];
    let thrown: unknown;
    try {
      for await (const c of router().streamWithFallback({
        logicalModel: "ov-stream",
        requestData: { ...req, stream: true },
        targetProtocol: "openai",
      }))
        out.push(c);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(MidStreamRouteError);
    expect(out.join("")).toContain("part one");
    expect(out.join("")).not.toContain("SHOULD NOT APPEAR");
    expect(OvProvider.calls.length).toBe(1);
  });
});

describe("max_tokens passthrough", () => {
  test("route defaults never override a client output cap", () => {
    const d = { max_tokens: 32768, temperature: 0.2 };
    expect(routeBodyDefaultsFor({ max_completion_tokens: 50 }, d)).toEqual({ temperature: 0.2 });
    expect(routeBodyDefaultsFor({ max_tokens: 64 }, d)).toEqual({ temperature: 0.2 });
    expect(routeBodyDefaultsFor({}, d)).toEqual(d);
    expect(routeBodyDefaultsFor({}, undefined)).toEqual({});
  });
  test("client max_tokens reaches the provider unchanged; defaults apply only when absent", async () => {
    OvProvider.byModel.set("ov-def", [ok("a"), ok("b"), ok("c")]);
    await router().callWithFallback({
      logicalModel: "ov-defaults",
      requestData: { ...req, max_tokens: 64 },
      targetProtocol: "openai",
    });
    await router().callWithFallback({
      logicalModel: "ov-defaults",
      requestData: { ...req, max_completion_tokens: 99 },
      targetProtocol: "openai",
    });
    await router().callWithFallback({
      logicalModel: "ov-defaults",
      requestData: req,
      targetProtocol: "openai",
    });
    expect(OvProvider.calls.length).toBe(3);
    expect(OvProvider.calls[0]!.maxTokens).toBe(64);
    expect(OvProvider.calls[1]!.maxTokens).toBeUndefined();
    expect(OvProvider.calls[1]!.maxCompletion).toBe(99);
    expect(OvProvider.calls[2]!.maxTokens).toBe(32768);
  });
});

describe("retired models", () => {
  test("retired-models.json yields a clear message with the replacement", () => {
    const info = retiredModelInfo("old-kimi");
    expect(info).toBeDefined();
    const msg = retiredModelMessage("old-kimi", info!);
    expect(msg).toContain("retired");
    expect(msg).toContain("kimi-k3.1-pro");
    expect(retiredModelInfo("_comment")).toBeUndefined();
    expect(retiredModelInfo("ov-plain")).toBeUndefined();
  });
});

describe("OpenAI SSE: upstream closes without finish_reason", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterAll(() => server?.stop(true));
  test("throws a 502 instead of ending silently", async () => {
    const enc = new TextEncoder();
    server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode(chunk("partial")));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    writeFileSync(
      join(tmpRoot, "providers", "silent-close.json"),
      JSON.stringify({
        name: "silent-close",
        display_name: "x",
        enabled: true,
        api_keys: { env_var_patterns: ["SILENT_CLOSE_API_KEY"] },
        endpoints: {
          base_url: server.url.origin,
          completions: "/v1/chat/completions",
          streaming: "/v1/chat/completions",
          compatible_format: "openai",
        },
        authentication: {
          type: "bearer",
          header_name: "Authorization",
          header_format: "Bearer {api_key}",
        },
      }),
    );
    providerConfigLoader.clearCache();
    const p = new OpenAIProvider("silent-close");
    const got: string[] = [];
    let err: unknown;
    try {
      for await (const c of p.streamOpenAI(
        { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
        { apiKey: "k", baseUrlOverride: undefined, timeoutSeconds: 10, signal: undefined },
      ))
        got.push(c);
    } catch (e) {
      err = e;
    }
    expect(got.join("")).toContain("partial");
    expect(err).toBeInstanceOf(ProviderAPIError);
    expect((err as ProviderAPIError).status).toBe(502);
    expect(String((err as Error).message)).toContain("without finish_reason");
  });
});

describe("circuit breaker vs retries (2026-12-03 follow-up)", () => {
  const timeout = () =>
    new ProviderTimeoutError("SSE stream stalled; no data for 120000ms", 120_000, {
      stallPhase: "mid_stream",
    });
  const firstTokenTimeout = () =>
    new ProviderTimeoutError("SSE stream sent no first token within 120000ms", 120_000, {
      stallPhase: "first_token",
    });

  beforeEach(() => resetRouteBreakers());

  test("a first-token stall opens the breaker", async () => {
    OvProvider.streams = [firstTokenTimeout()];
    try {
      for await (const _ of router().streamWithFallback({
        logicalModel: "ov-plain",
        requestData: { ...req, stream: true },
        targetProtocol: "openai",
      })) {
        /* drain */
      }
    } catch {
      /* expected */
    }
    expect(routeBreakerOpenReason("ovfake", "ov-plain")).toBeDefined();
  });

  test("a mid-stream stall (output already sent) does not open the breaker", async () => {
    OvProvider.streams = [{ chunks: [chunk("partial ")], thenThrow: timeout() }];
    let thrown: unknown;
    try {
      for await (const _ of router().streamWithFallback({
        logicalModel: "ov-plain",
        requestData: { ...req, stream: true },
        targetProtocol: "openai",
      })) {
        /* drain */
      }
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(MidStreamRouteError);
    expect(routeBreakerOpenReason("ovfake", "ov-plain")).toBeUndefined();
  });

  test("single-route stream may half-open once after its own first-token timeout", async () => {
    OvProvider.streams = [
      firstTokenTimeout(),
      overloaded(),
      [chunk("recovered", "stop"), "data: [DONE]\n\n"],
    ];
    const out: string[] = [];
    for await (const c of router().streamWithFallback({
      logicalModel: "ov-circuit",
      requestData: { ...req, stream: true },
      targetProtocol: "openai",
    }))
      out.push(c);
    expect(out.join("")).toContain("recovered");
    expect(OvProvider.calls.length).toBe(3);
  });

  test("single-route stream fails fast when another request opened the circuit", async () => {
    tripRouteBreaker("ovfake", "ov-circuit", "no response within 300s", 180);
    OvProvider.streams = [overloaded(), [chunk("ok", "stop"), "data: [DONE]\n\n"]];
    const err = await (async () => {
      try {
        for await (const _ of router().streamWithFallback({
          logicalModel: "ov-circuit",
          requestData: { ...req, stream: true },
          targetProtocol: "openai",
        })) {
          /* drain */
        }
        return undefined;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(RoutingError);
    expect(OvProvider.calls.length).toBe(0);
    expect((err as RoutingError).dominantError()?.status).toBe(503);
    expect((err as RoutingError).dominantError()?.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("single-route non-stream fails fast when the circuit is open", async () => {
    tripRouteBreaker("ovfake", "ov-circuit", "no response within 300s", 180);
    OvProvider.byModel.set("ov-circuit", [overloaded(), ok("fine")]);
    const err = await router()
      .callWithFallback({
        logicalModel: "ov-circuit",
        requestData: { ...req },
        targetProtocol: "openai",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(OvProvider.calls.length).toBe(0);
    expect((err as RoutingError).dominantError()?.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("multi-route: an open circuit is skipped when another eligible route is closed", async () => {
    tripRouteBreaker("ovfake", "ov-multi-a", "no response within 60s", 180);
    OvProvider.byModel.set("ov-multi-b", [ok("from b")]);
    const res = await router().callWithFallback({
      logicalModel: "ov-multi",
      requestData: { ...req },
      targetProtocol: "openai",
    });
    expect(JSON.stringify(res)).toContain("from b");
    expect(OvProvider.calls.map((c) => c.model)).toEqual(["ov-multi-b"]);
  });
});

describe("stream_idle_timeout_seconds schema", () => {
  test("route accepts stream_idle_timeout_seconds and rejects non-positive values", async () => {
    const { RouteConfigSchema } = await import("@model-proxy/contracts/schemas/routing.ts");
    expect(
      RouteConfigSchema.safeParse({ provider: "p", model: "m", stream_idle_timeout_seconds: 300 })
        .success,
    ).toBe(true);
    expect(RouteConfigSchema.safeParse({ provider: "p", model: "m" }).success).toBe(true);
    expect(
      RouteConfigSchema.safeParse({ provider: "p", model: "m", stream_idle_timeout_seconds: 0 })
        .success,
    ).toBe(false);
  });
});
