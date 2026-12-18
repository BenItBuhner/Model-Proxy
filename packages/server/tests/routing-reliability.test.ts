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
import { FallbackRouter } from "../src/routing/fallback.ts";
import { resetRouteBreakers, tripRouteBreaker } from "../src/routing/route-breaker.ts";
import { runWithRequestContext } from "../src/observability/request-context.ts";
import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import { RouteConfigSchema } from "@model-proxy/contracts/schemas/routing.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const tmpRoot = join(tmpdir(), `mp-rel-${process.pid}-${Date.now()}`);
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
const req = { model: "x", messages: [{ role: "user", content: "hi" }] };

type Step =
  Record<string, unknown> | Error | { delayMs: number; then: Record<string, unknown> | Error };

class RelProvider implements BaseProvider {
  readonly providerName = "relfake";
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: Array<{ model: string; key: string; timeoutSeconds: number }> = [];
  static byModel = new Map<string, Step[]>();
  static hangUntilAbort = false;

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    RelProvider.calls.push({
      model: args.model,
      key: ctx.apiKey,
      timeoutSeconds: ctx.timeoutSeconds,
    });
    if (RelProvider.hangUntilAbort) {
      await hang(ctx);
    }
    const q = RelProvider.byModel.get(args.model) ?? [];
    const next = q.shift();
    if (next === undefined) return ok("default");
    if (next instanceof Error) throw next;
    if (isDelayedStep(next)) {
      await sleepOrAbort(next.delayMs, ctx.signal);
      if (next.then instanceof Error) throw next.then;
      return next.then;
    }
    return next;
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    RelProvider.calls.push({
      model: args.model,
      key: ctx.apiKey,
      timeoutSeconds: ctx.timeoutSeconds,
    });
    if (RelProvider.hangUntilAbort) await hang(ctx);
    const q = RelProvider.byModel.get(args.model) ?? [];
    const next = q.shift();
    if (next instanceof Error) throw next;
    yield chunk("ok", "stop");
    yield "data: [DONE]\n\n";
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
  new ProviderAPIError("relfake API error 503: Service temporarily overloaded", 503, {
    provider: "relfake",
    body: JSON.stringify({ message: "Service temporarily overloaded", code: 503 }),
  });
const firstTokenTimeout = () =>
  new ProviderTimeoutError("SSE stream sent no first token within 5000ms", 5_000, {
    stallPhase: "first_token",
  });
const chunk = (content: string, finish?: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

function isDelayedStep(
  step: Step,
): step is { delayMs: number; then: Record<string, unknown> | Error } {
  return typeof step === "object" && step !== null && "delayMs" in step;
}

function hang(ctx: ProviderCallContext): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new DOMException("Aborted", "AbortError"));
    if (ctx.signal?.aborted) {
      fail();
      return;
    }
    const timer = setTimeout(() => {
      reject(
        new ProviderTimeoutError(
          `timed out after ${ctx.timeoutSeconds}s`,
          ctx.timeoutSeconds * 1000,
        ),
      );
    }, ctx.timeoutSeconds * 1000);
    ctx.signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        fail();
      },
      { once: true },
    );
  });
}

function sleepOrAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

function model(name: string, route: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 1,
      model_routings: [{ provider: "relfake", wire_protocol: "openai", ...route }],
      ...extra,
    }),
  );
}

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  writeFileSync(
    join(tmpRoot, "providers", "relfake.json"),
    JSON.stringify({
      name: "relfake",
      display_name: "Reliability Fake",
      enabled: true,
      api_keys: { env_var_patterns: ["RELFAKE_API_KEY_{INDEX}"] },
      endpoints: {
        base_url: "https://relfake.local/v1",
        completions: "/chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      rate_limiting: { enabled: false, cooldown_seconds: 180 },
      error_handling: {
        "429": { action: "model_key_failure" },
        "503": { action: "model_key_failure" },
      },
    }),
  );
  const retry = { max_total_seconds: 4, base_delay_seconds: 0.01, max_delay_seconds: 0.02 };
  model("rel-circuit", { model: "rel-circuit", overload_retry: retry });
  model("rel-timeout0", {
    model: "rel-timeout0",
    overload_retry: { ...retry, max_timeout_retries: 0 },
  });
  model("rel-timeout1", {
    model: "rel-timeout1",
    overload_retry: { ...retry, max_timeout_retries: 1 },
  });
  model(
    "rel-deadline",
    {
      model: "rel-deadline",
      overload_retry: { ...retry, max_total_seconds: 1.5 },
    },
    { default_cooldown_seconds: 0 },
  );
  model("rel-abort", {
    model: "rel-abort",
    overload_retry: { ...retry, base_delay_seconds: 0.4, max_delay_seconds: 0.4 },
  });
  model("rel-cool", { model: "rel-cool", overload_retry: retry }, { default_cooldown_seconds: 2 });
  model("rel-cool-plain", { model: "rel-cool-plain" }, { default_cooldown_seconds: 2 });
  model("rel-log", { model: "rel-log", overload_retry: retry });
  setPrimaryConfigDirForTests(tmpRoot);
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  providerRegistry.registerProvider("relfake", () => new RelProvider());
  process.env.RELFAKE_API_KEY_1 = "rel-key-1111";
});

afterAll(() => {
  setPrimaryConfigDirForTests(undefined);
  providerRegistry.unregisterProvider("relfake");
  resetKeyState("relfake");
  delete process.env.RELFAKE_API_KEY_1;
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetKeyState("relfake");
  resetRouteBreakers();
  RelProvider.calls = [];
  RelProvider.byModel = new Map();
  RelProvider.hangUntilAbort = false;
});

describe("overload_retry schema", () => {
  test("max_timeout_retries defaults to 1 and stays optional", () => {
    const parsed = RouteConfigSchema.parse({
      provider: "p",
      model: "m",
      overload_retry: {},
    });
    expect(parsed.overload_retry?.max_timeout_retries).toBe(1);
    expect(RouteConfigSchema.safeParse({ provider: "p", model: "m" }).success).toBe(true);
  });
});

describe("single-route circuit breaker fail-fast", () => {
  test("open circuit returns 503 with Retry-After and does not call upstream", async () => {
    tripRouteBreaker("relfake", "rel-circuit", "no response within 300s", 90);
    RelProvider.byModel.set("rel-circuit", [ok("should-not-run")]);
    const err = await router()
      .callWithFallback({
        logicalModel: "rel-circuit",
        requestData: req,
        targetProtocol: "openai",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(RelProvider.calls.length).toBe(0);
    const dominant = (err as RoutingError).dominantError();
    expect(dominant?.status).toBe(503);
    expect(dominant?.retryAfterSeconds).toBeGreaterThan(0);
    expect((err as RoutingError).errors[0]?.["error_type"]).toBe("RouteCircuitOpen");
  });
});

describe("bounded timeout retries", () => {
  test("max_timeout_retries 0 does not retry a first-token timeout", async () => {
    RelProvider.byModel.set("rel-timeout0", [firstTokenTimeout(), ok("late")]);
    await expect(
      router().callWithFallback({
        logicalModel: "rel-timeout0",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    expect(RelProvider.calls.length).toBe(1);
  });

  test("max_timeout_retries 1 allows a single timeout recovery attempt", async () => {
    RelProvider.byModel.set("rel-timeout1", [firstTokenTimeout(), ok("recovered")]);
    const res = await router().callWithFallback({
      logicalModel: "rel-timeout1",
      requestData: req,
      targetProtocol: "openai",
    });
    expect(JSON.stringify(res)).toContain("recovered");
    expect(RelProvider.calls.length).toBe(2);
  });

  test("a second timeout is not retried again", async () => {
    RelProvider.byModel.set("rel-timeout1", [
      firstTokenTimeout(),
      firstTokenTimeout(),
      ok("never"),
    ]);
    await expect(
      router().callWithFallback({
        logicalModel: "rel-timeout1",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    expect(RelProvider.calls.length).toBe(2);
  });
});

describe("hard request deadline", () => {
  test("does not start a new attempt when remaining overload budget is too small", async () => {
    RelProvider.byModel.set("rel-deadline", [
      { delayMs: 1_200, then: overloaded() },
      { delayMs: 5_000, then: ok("too-late") },
    ]);
    const t0 = Date.now();
    const err = await router()
      .callWithFallback({
        logicalModel: "rel-deadline",
        requestData: req,
        targetProtocol: "openai",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(RelProvider.calls.length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe("client abort during retries/cooldowns", () => {
  test("abort during overload backoff stops further attempts", async () => {
    RelProvider.byModel.set(
      "rel-abort",
      Array.from({ length: 20 }, () => overloaded()),
    );
    const ac = new AbortController();
    const pending = router().callWithFallback({
      logicalModel: "rel-abort",
      requestData: req,
      targetProtocol: "openai",
      signal: ac.signal,
    });
    await sleepOrAbort(80, undefined);
    ac.abort();
    const t0 = Date.now();
    await expect(pending).rejects.toBeDefined();
    expect(Date.now() - t0).toBeLessThan(1_000);
    const callsAfterAbort = RelProvider.calls.length;
    await sleepOrAbort(500, undefined);
    expect(RelProvider.calls.length).toBe(callsAfterAbort);
  });

  test("abort during cooldown wait stops the request", async () => {
    RelProvider.byModel.set(
      "rel-cool",
      Array.from({ length: 20 }, () => overloaded()),
    );
    await expect(
      router().callWithFallback({
        logicalModel: "rel-cool",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    RelProvider.calls = [];
    RelProvider.byModel.set("rel-cool", [ok("after-cool")]);
    const ac = new AbortController();
    const pending = router().callWithFallback({
      logicalModel: "rel-cool",
      requestData: req,
      targetProtocol: "openai",
      signal: ac.signal,
    });
    await sleepOrAbort(50, undefined);
    ac.abort();
    await expect(pending).rejects.toBeDefined();
    expect(RelProvider.calls.length).toBe(0);
  });
});

describe("cooldown-skip loop", () => {
  test("waits for key cooldown instead of spinning skip passes, then succeeds", async () => {
    RelProvider.byModel.set(
      "rel-cool",
      Array.from({ length: 20 }, () => overloaded()),
    );
    await expect(
      router().callWithFallback({
        logicalModel: "rel-cool",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    RelProvider.calls = [];
    RelProvider.byModel.set("rel-cool", [ok("cooled")]);
    const t0 = Date.now();
    const res = await router().callWithFallback({
      logicalModel: "rel-cool",
      requestData: req,
      targetProtocol: "openai",
    });
    expect(JSON.stringify(res)).toContain("cooled");
    expect(RelProvider.calls.length).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  test("without overload_retry a cooled single route fails immediately with Retry-After", async () => {
    RelProvider.byModel.set("rel-cool-plain", [overloaded()]);
    await expect(
      router().callWithFallback({
        logicalModel: "rel-cool-plain",
        requestData: req,
        targetProtocol: "openai",
      }),
    ).rejects.toBeInstanceOf(RoutingError);
    RelProvider.calls = [];
    const err = await router()
      .callWithFallback({
        logicalModel: "rel-cool-plain",
        requestData: req,
        targetProtocol: "openai",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(RelProvider.calls.length).toBe(0);
    expect((err as RoutingError).dominantError()?.retryAfterSeconds).toBeGreaterThan(0);
  });

  test("soonestCooldownSeconds is 0 when a key is free and >0 when all are cooling", () => {
    const tracker = new KeyCycleTracker({
      provider: "relfake",
      model: "rel-cool",
      routeCooldownSeconds: 2,
    });
    expect(tracker.soonestCooldownSeconds()).toBe(0);
    tracker.markFailed("rel-key-1111", { action: "model_key_failure", cooldownSeconds: 2 });
    expect(tracker.allKeysInCooldown()).toBe(true);
    expect(tracker.soonestCooldownSeconds()).toBeGreaterThan(0);
  });
});

describe("request ID logging", () => {
  test("attempt, failure, and retry log lines include request_id", async () => {
    RelProvider.byModel.set("rel-log", [overloaded(), ok("logged")]);
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return original(chunk as never);
    }) as typeof process.stdout.write;
    try {
      await runWithRequestContext("req-rel-238c4a3d", async () => {
        await router().callWithFallback({
          logicalModel: "rel-log",
          requestData: req,
          targetProtocol: "openai",
        });
      });
    } finally {
      process.stdout.write = original;
    }
    const joined = lines.join("");
    expect(joined).toContain("attempting route");
    expect(joined).toContain("status=503");
    expect(joined).toContain("retrying same route after backoff");
    const relevant = lines
      .join("")
      .split("\n")
      .filter(
        (l) =>
          l.includes("attempting route") ||
          l.includes("status=503") ||
          l.includes("retrying same route after backoff"),
      );
    expect(relevant.length).toBeGreaterThanOrEqual(3);
    for (const line of relevant) {
      expect(line).toContain("req-rel-238c4a3d");
    }
  });
});
