/**
 * Routing reliability (2026-12-18 NVIDIA NIM kimi-k3.1-pro incident):
 * single-route circuit breaker, bounded first-token-timeout retries, hard
 * retry budget, client-abort handling, all-keys-in-cooldown waits, timeout
 * key cooldowns and request_id-tagged routing logs.
 */
import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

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
import { KeyCycleTracker, markKeyFailed, resetKeyState } from "../src/providers/api-key-manager.ts";
import { FallbackRouter } from "../src/routing/fallback.ts";
import {
  admitRoute,
  closeRouteBreaker,
  releaseRouteProbe,
  resetRouteBreakers,
  routeBreakerOpenReason,
  tripRouteBreaker,
} from "../src/routing/route-breaker.ts";
import { runWithRequestContext } from "../src/observability/request-context.ts";
import { createApp } from "../src/server/app.ts";
import { resetRequestLogForTests } from "../src/server/request-log.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { resetLimitStoreForTests } from "../src/storage/limit-store.ts";
import { RouteConfigSchema, RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const PROVIDER = "rrfake";
const KEYS = ["rr-key-1111", "rr-key-2222", "rr-key-3333"];
const tmpRoot = join(tmpdir(), `mp-routing-rel-${process.pid}-${Date.now()}`);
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

type Outcome = "ok" | Error | { chunks: string[]; thenThrow: Error };
type Step = Outcome | ((ctx: ProviderCallContext) => Promise<Outcome>);

interface CallRecord {
  kind: "call" | "stream";
  model: string;
  key: string;
  timeoutSeconds: number;
}

const chunk = (content: string, finish?: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

class RrProvider implements BaseProvider {
  readonly providerName = PROVIDER;
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: CallRecord[] = [];
  static script: Step[] = [];

  private static async next(ctx: ProviderCallContext): Promise<Outcome> {
    const step = RrProvider.script.shift();
    if (step === undefined) return "ok";
    return typeof step === "function" ? await step(ctx) : step;
  }

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    RrProvider.calls.push({
      kind: "call",
      model: args.model,
      key: ctx.apiKey,
      timeoutSeconds: ctx.timeoutSeconds,
    });
    const out = await RrProvider.next(ctx);
    if (out instanceof Error) throw out;
    if (out !== "ok") throw out.thenThrow;
    return {
      id: "x",
      object: "chat.completion",
      model: args.model,
      choices: [
        { index: 0, message: { role: "assistant", content: "fine" }, finish_reason: "stop" },
      ],
    };
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    RrProvider.calls.push({
      kind: "stream",
      model: args.model,
      key: ctx.apiKey,
      timeoutSeconds: ctx.timeoutSeconds,
    });
    const out = await RrProvider.next(ctx);
    if (out instanceof Error) throw out;
    if (out === "ok") {
      yield chunk("streamed", "stop");
      yield "data: [DONE]\n\n";
      return;
    }
    for (const c of out.chunks) yield c;
    throw out.thenThrow;
  }

  async callAnthropic(
    _a: AnthropicCallArgs,
    _c: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("n/a");
  }
}

const overloaded = () =>
  new ProviderAPIError("rrfake API error 503: Service temporarily overloaded", 503, {
    provider: PROVIDER,
    body: JSON.stringify({ message: "Service temporarily overloaded", code: 503 }),
  });
const firstTokenTimeout = () =>
  new ProviderTimeoutError("SSE stream sent no first token within 300000ms", 300_000, {
    stallPhase: "first_token",
  });
const midStreamStall = () =>
  new ProviderTimeoutError("SSE stream stalled; no data for 120000ms", 120_000, {
    stallPhase: "mid_stream",
  });
const delayed = (ms: number, outcome: () => Outcome) => async (): Promise<Outcome> => {
  await new Promise((r) => setTimeout(r, ms));
  return outcome();
};

function model(
  name: string,
  overloadRetry: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): void {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 300,
      default_cooldown_seconds: 1,
      model_routings: [
        {
          provider: PROVIDER,
          wire_protocol: "openai",
          model: name,
          ...(overloadRetry !== undefined ? { overload_retry: overloadRetry } : {}),
        },
      ],
      ...extra,
    }),
  );
}

const fast = { base_delay_seconds: 0.01, max_delay_seconds: 0.02 };

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  writeFileSync(
    join(tmpRoot, "providers", `${PROVIDER}.json`),
    JSON.stringify({
      name: PROVIDER,
      display_name: "Routing Reliability Fake",
      enabled: true,
      api_keys: { env_var_patterns: ["RRFAKE_API_KEY_{INDEX}"] },
      endpoints: {
        base_url: "https://rrfake.local/v1",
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
        "429": { action: "model_key_failure", cooldown_seconds: 60 },
        "503": { action: "model_key_failure" },
      },
    }),
  );
  model("rr-default", { max_total_seconds: 5, ...fast });
  model("rr-ttft", { max_total_seconds: 900, ...fast });
  model("rr-timeout0", { max_total_seconds: 5, max_timeout_retries: 0, ...fast });
  model("rr-timeout2", { max_total_seconds: 5, max_timeout_retries: 2, ...fast });
  model(
    "rr-cap",
    { max_total_seconds: 3, min_attempt_seconds: 0.1, ...fast },
    { timeout_seconds: 5 },
  );
  model("rr-budget", { max_total_seconds: 1, min_attempt_seconds: 0.9, ...fast });
  model("rr-slow", { max_total_seconds: 60, base_delay_seconds: 5, max_delay_seconds: 5 });
  model("rr-cool", { max_total_seconds: 5, min_attempt_seconds: 0.1, ...fast });
  model("rr-plain", undefined);
  setPrimaryConfigDirForTests(tmpRoot);
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  providerRegistry.registerProvider(PROVIDER, () => new RrProvider());
  KEYS.forEach((k, i) => {
    process.env[`RRFAKE_API_KEY_${i + 1}`] = k;
  });
});

afterAll(() => {
  setPrimaryConfigDirForTests(undefined);
  providerRegistry.unregisterProvider(PROVIDER);
  resetKeyState(PROVIDER);
  resetRouteBreakers();
  KEYS.forEach((_k, i) => {
    delete process.env[`RRFAKE_API_KEY_${i + 1}`];
  });
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetKeyState(PROVIDER);
  resetRouteBreakers();
  RrProvider.calls = [];
  RrProvider.script = [];
});

const req = { model: "x", messages: [{ role: "user", content: "hi" }] };

async function drain(
  logicalModel: string,
  signal?: AbortSignal,
): Promise<{ out: string; err: unknown }> {
  let out = "";
  try {
    for await (const c of router().streamWithFallback({
      logicalModel,
      requestData: { ...req, stream: true },
      targetProtocol: "openai",
      ...(signal !== undefined ? { signal } : {}),
    }))
      out += c;
    return { out, err: undefined };
  } catch (err) {
    return { out, err };
  }
}

function call(logicalModel: string, signal?: AbortSignal): Promise<unknown> {
  return router()
    .callWithFallback({
      logicalModel,
      requestData: req,
      targetProtocol: "openai",
      ...(signal !== undefined ? { signal } : {}),
    })
    .catch((e: unknown) => e);
}

function coolAllKeys(logicalModel: string, seconds: number): void {
  for (const k of KEYS) markKeyFailed(PROVIDER, k, `${PROVIDER}/${logicalModel}`, seconds);
}

function availableKeys(logicalModel: string): string[] {
  const t = new KeyCycleTracker({ provider: PROVIDER, model: logicalModel });
  const out: string[] = [];
  for (let k = t.getNextKey(); k !== undefined; k = t.getNextKey()) out.push(k);
  return out;
}

/** Capture structured log lines written while `fn` runs. */
async function captureLogs<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const grab = (chunk: unknown): void => {
    for (const raw of String(chunk).split("\n")) {
      if (!raw.startsWith("{")) continue;
      try {
        lines.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        /* not a log line */
      }
    }
  };
  process.stdout.write = ((c: unknown, ...rest: unknown[]) => {
    grab(c);
    return (origOut as (...a: unknown[]) => boolean)(c, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown, ...rest: unknown[]) => {
    grab(c);
    return (origErr as (...a: unknown[]) => boolean)(c, ...rest);
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

// ---------------------------------------------------------------------------

describe("route breaker state machine", () => {
  const t0 = 1_000_000_000_000;

  test("closed admits everyone; open admits only the tripping request", () => {
    expect(admitRoute("p", "m", "a", { now: t0 })).toEqual({ admitted: true, probe: false });
    tripRouteBreaker("p", "m", "no response within 300s", 180, t0, "owner-1");
    const other = admitRoute("p", "m", "someone-else", { now: t0 + 10_000 });
    expect(other.admitted).toBe(false);
    if (!other.admitted) {
      expect(other.retryAfterSeconds).toBe(170);
      expect(other.reason).toContain("circuit open");
    }
    expect(admitRoute("p", "m", "owner-1", { now: t0 + 10_000 })).toEqual({
      admitted: true,
      probe: false,
    });
  });

  test("half-open admits exactly one probe; others fail fast until it resolves", () => {
    tripRouteBreaker("p", "m", "timeout", 60, t0, "owner-1");
    const half = t0 + 61_000;
    expect(routeBreakerOpenReason("p", "m", half)).toBeUndefined();
    expect(admitRoute("p", "m", "probe-1", { now: half, probeLeaseSeconds: 330 })).toEqual({
      admitted: true,
      probe: true,
    });
    const blocked = admitRoute("p", "m", "req-2", { now: half + 1_000 });
    expect(blocked.admitted).toBe(false);
    if (!blocked.admitted) {
      expect(blocked.reason).toContain("half-open");
      expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(30);
    }
    // The probe owner itself keeps its slot.
    expect(admitRoute("p", "m", "probe-1", { now: half + 2_000 }).admitted).toBe(true);
    // A probe that fails for an unrelated reason gives its slot back.
    releaseRouteProbe("p", "m", "probe-1");
    expect(admitRoute("p", "m", "req-3", { now: half + 3_000 })).toEqual({
      admitted: true,
      probe: true,
    });
    // An abandoned probe's lease expires.
    expect(admitRoute("p", "m", "req-4", { now: half + 3_000 + 121_000 }).admitted).toBe(true);
  });

  test("probe success closes the breaker; probe timeout re-opens it", () => {
    tripRouteBreaker("p", "m", "timeout", 60, t0);
    const half = t0 + 61_000;
    expect(admitRoute("p", "m", "probe", { now: half }).admitted).toBe(true);
    tripRouteBreaker("p", "m", "timeout again", 60, half + 5_000, "probe");
    const reopened = admitRoute("p", "m", "x", { now: half + 6_000 });
    expect(reopened.admitted).toBe(false);
    closeRouteBreaker("p", "m");
    expect(admitRoute("p", "m", "x", { now: half + 6_000 })).toEqual({
      admitted: true,
      probe: false,
    });
  });
});

describe("single-route circuit breaker in the fallback router", () => {
  test("open circuit: non-stream fails fast with 503 + retry-after and never calls upstream", async () => {
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180);
    const t = Date.now();
    const err = await call("rr-default");
    expect(Date.now() - t).toBeLessThan(500);
    expect(err).toBeInstanceOf(RoutingError);
    const re = err as RoutingError;
    expect(re.dominantError()?.status).toBe(503);
    expect(re.retryAfterSeconds).toBeGreaterThanOrEqual(170);
    expect(re.retryAfterSeconds).toBeLessThanOrEqual(180);
    expect(re.errors.every((e) => e["error_type"] === "RouteCircuitOpen")).toBe(true);
    expect(RrProvider.calls.length).toBe(0);
  });

  test("open circuit: stream fails fast too", async () => {
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180);
    const { out, err } = await drain("rr-default");
    expect(out).toBe("");
    expect(err).toBeInstanceOf(RoutingError);
    expect((err as RoutingError).retryAfterSeconds).toBeGreaterThan(0);
    expect(RrProvider.calls.length).toBe(0);
  });

  test("half-open: one probe goes upstream, concurrent requests fail fast, success closes", async () => {
    // Opened 181 s ago for 180 s -> half-open now.
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180, Date.now() - 181_000);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    RrProvider.script = [
      async () => {
        await gate;
        return "ok";
      },
    ];
    const probe = drain("rr-default");
    await new Promise((r) => setTimeout(r, 20));
    expect(RrProvider.calls.length).toBe(1);

    const concurrent = await call("rr-default");
    expect(concurrent).toBeInstanceOf(RoutingError);
    expect((concurrent as RoutingError).errors[0]?.["error_type"]).toBe("RouteCircuitOpen");
    expect((concurrent as RoutingError).retryAfterSeconds).toBeGreaterThan(0);
    expect(RrProvider.calls.length).toBe(1); // still only the probe

    release();
    const done = await probe;
    expect(done.err).toBeUndefined();
    expect(done.out).toContain("streamed");
    // Closed: the next request goes straight through.
    expect(admitRoute(PROVIDER, "rr-default", "next")).toEqual({ admitted: true, probe: false });
    const after = await call("rr-default");
    expect(after).not.toBeInstanceOf(Error);
    expect(RrProvider.calls.length).toBe(2);
  });

  test("half-open: a probe that times out re-opens the circuit", async () => {
    tripRouteBreaker(PROVIDER, "rr-timeout0", "no response within 300s", 180, Date.now() - 181_000);
    RrProvider.script = [firstTokenTimeout()];
    const { err } = await drain("rr-timeout0");
    expect(err).toBeInstanceOf(RoutingError);
    expect(routeBreakerOpenReason(PROVIDER, "rr-timeout0")).toBeDefined();
    expect(RrProvider.calls.length).toBe(1);
  });

  test("half-open: a probe failing with a 503 releases the slot for the next request", async () => {
    tripRouteBreaker(PROVIDER, "rr-plain", "no response within 300s", 180, Date.now() - 181_000);
    RrProvider.script = [overloaded(), overloaded(), overloaded()];
    const first = await call("rr-plain");
    expect(first).toBeInstanceOf(RoutingError);
    resetKeyState(PROVIDER);
    const second = await call("rr-plain");
    expect(second).not.toBeInstanceOf(Error);
    expect(routeBreakerOpenReason(PROVIDER, "rr-plain")).toBeUndefined();
  });
});

describe("bounded first-token timeout retries", () => {
  test("default max_timeout_retries=1: two timeouts end the request (no third 300 s wait)", async () => {
    RrProvider.script = [firstTokenTimeout(), firstTokenTimeout(), "ok"];
    const { err } = await drain("rr-default");
    expect(err).toBeInstanceOf(RoutingError);
    expect(RrProvider.calls.length).toBe(2);
    expect(
      (err as RoutingError).errors.filter((e) => String(e["error"]).includes("timed out after"))
        .length,
    ).toBe(2);
  });

  test("max_timeout_retries=0 gives up after the first timeout", async () => {
    RrProvider.script = [firstTokenTimeout(), "ok"];
    const { err } = await drain("rr-timeout0");
    expect(err).toBeInstanceOf(RoutingError);
    expect(RrProvider.calls.length).toBe(1);
  });

  test("max_timeout_retries=2 allows a third attempt", async () => {
    RrProvider.script = [firstTokenTimeout(), firstTokenTimeout(), "ok"];
    const { out, err } = await drain("rr-timeout2");
    expect(err).toBeUndefined();
    expect(out).toContain("streamed");
    expect(RrProvider.calls.length).toBe(3);
  });

  test("the timeout retry runs on a different key (timed-out key is cooled down)", async () => {
    RrProvider.script = [firstTokenTimeout(), "ok"];
    const { err } = await drain("rr-default");
    expect(err).toBeUndefined();
    expect(RrProvider.calls.length).toBe(2);
    expect(RrProvider.calls[1]!.key).not.toBe(RrProvider.calls[0]!.key);
  });

  test("429 / 503 retries keep working alongside the timeout bound", async () => {
    RrProvider.script = [firstTokenTimeout(), overloaded(), overloaded(), "ok"];
    const { out, err } = await drain("rr-default");
    expect(err).toBeUndefined();
    expect(out).toContain("streamed");
    expect(RrProvider.calls.length).toBe(4);
  });

  test("schema: max_timeout_retries defaults to 1 and old configs still parse", () => {
    const parsed = RouteConfigSchema.parse({
      provider: "p",
      model: "m",
      overload_retry: { max_total_seconds: 900 },
    });
    expect(parsed.overload_retry?.max_timeout_retries).toBe(1);
    expect(parsed.overload_retry?.min_attempt_seconds).toBeUndefined();
    expect(RouteConfigSchema.safeParse({ provider: "p", model: "m" }).success).toBe(true);
    expect(
      RouteConfigSchema.safeParse({
        provider: "p",
        model: "m",
        overload_retry: { max_timeout_retries: -1 },
      }).success,
    ).toBe(false);
  });
});

describe("retry budget (hard request deadline)", () => {
  test("first attempt keeps the full configured TTFT", async () => {
    RrProvider.script = ["ok"];
    await drain("rr-ttft");
    expect(RrProvider.calls[0]!.timeoutSeconds).toBe(300);
  });

  test("first attempt keeps its full timeout even when it exceeds the budget; retries are capped", async () => {
    RrProvider.script = [overloaded(), "ok"];
    const res = await call("rr-cap");
    expect(res).not.toBeInstanceOf(Error);
    expect(RrProvider.calls[0]!.timeoutSeconds).toBe(5);
    expect(RrProvider.calls[1]!.timeoutSeconds).toBeLessThanOrEqual(3);
  });

  test("a capped retry that times out neither trips the breaker nor cools its key", async () => {
    RrProvider.script = [
      overloaded(),
      firstTokenTimeout(),
      firstTokenTimeout(),
      firstTokenTimeout(),
    ];
    const { err } = await drain("rr-cap");
    expect(err).toBeInstanceOf(RoutingError);
    expect(RrProvider.calls[1]!.timeoutSeconds).toBeLessThanOrEqual(3);
    expect(routeBreakerOpenReason(PROVIDER, "rr-cap")).toBeUndefined();
    expect(availableKeys("rr-cap")).toContain(RrProvider.calls[1]!.key);
  });

  test("no retry attempt starts when the remaining budget is below min_attempt_seconds", async () => {
    RrProvider.script = [delayed(200, overloaded), "ok"];
    const err = await call("rr-budget");
    expect(err).toBeInstanceOf(RoutingError);
    expect(RrProvider.calls.length).toBe(1);
    expect(
      (err as RoutingError).errors.some((e) => e["error_type"] === "RetryBudgetExhausted"),
    ).toBe(true);
  });

  test("a full pass of 503s still retries while the budget allows", async () => {
    RrProvider.script = [overloaded(), overloaded(), overloaded(), "ok"];
    const res = await call("rr-default");
    expect(res).not.toBeInstanceOf(Error);
    expect(RrProvider.calls.length).toBe(4);
  });
});

describe("client abort", () => {
  test("an already-aborted request never reaches upstream", async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await call("rr-default", ac.signal);
    expect((err as Error).name).toBe("AbortError");
    expect(RrProvider.calls.length).toBe(0);
  });

  test("abort during the overload backoff stops immediately (non-stream)", async () => {
    RrProvider.script = [overloaded(), overloaded(), overloaded(), "ok"];
    const ac = new AbortController();
    const t = Date.now();
    setTimeout(() => ac.abort(), 100);
    const err = await call("rr-slow", ac.signal);
    expect((err as Error).name).toBe("AbortError");
    expect(Date.now() - t).toBeLessThan(1_500);
    expect(RrProvider.calls.length).toBe(3);
  });

  test("abort during the overload backoff stops immediately (stream)", async () => {
    RrProvider.script = [overloaded(), overloaded(), overloaded(), "ok"];
    const ac = new AbortController();
    const t = Date.now();
    setTimeout(() => ac.abort(), 100);
    const { err } = await drain("rr-slow", ac.signal);
    expect((err as Error).name).toBe("AbortError");
    expect(Date.now() - t).toBeLessThan(1_500);
    expect(RrProvider.calls.length).toBe(3);
  });

  test("abort during an all-keys-in-cooldown wait stops immediately", async () => {
    coolAllKeys("rr-slow", 30);
    const ac = new AbortController();
    const t = Date.now();
    setTimeout(() => ac.abort(), 100);
    const err = await call("rr-slow", ac.signal);
    expect((err as Error).name).toBe("AbortError");
    expect(Date.now() - t).toBeLessThan(1_500);
    expect(RrProvider.calls.length).toBe(0);
  });
});

describe("all keys in cooldown", () => {
  test("waits for the soonest key recovery instead of spinning empty passes", async () => {
    coolAllKeys("rr-cool", 1);
    RrProvider.script = ["ok"];
    const t = Date.now();
    const { result, lines } = await captureLogs(() => call("rr-cool"));
    expect(result).not.toBeInstanceOf(Error);
    expect(Date.now() - t).toBeGreaterThanOrEqual(900);
    expect(RrProvider.calls.length).toBe(1);
    const skips = lines.filter((l) => l["msg"] === "skipping provider (all keys in cooldown)");
    expect(skips.length).toBeLessThanOrEqual(2);
  });

  test("fails fast with Retry-After when recovery would exceed the budget", async () => {
    coolAllKeys("rr-cool", 60);
    const t = Date.now();
    const err = await call("rr-cool");
    expect(Date.now() - t).toBeLessThan(500);
    expect(err).toBeInstanceOf(RoutingError);
    const re = err as RoutingError;
    expect(re.retryAfterSeconds).toBeGreaterThanOrEqual(55);
    expect(re.retryAfterSeconds).toBeLessThanOrEqual(61);
    expect(re.dominantError()?.status).toBe(503);
    expect(RrProvider.calls.length).toBe(0);
  });

  test("routes without overload_retry also report when a key frees up", async () => {
    coolAllKeys("rr-plain", 45);
    const err = await call("rr-plain");
    expect(err).toBeInstanceOf(RoutingError);
    expect((err as RoutingError).retryAfterSeconds).toBeGreaterThanOrEqual(40);
    expect((err as RoutingError).errors[0]?.["retry_after_seconds"]).toBeGreaterThanOrEqual(40);
  });

  test("msUntilKeyAvailable reports the soonest recovery", () => {
    const t = new KeyCycleTracker({ provider: PROVIDER, model: "rr-cool" });
    expect(t.msUntilKeyAvailable()).toBe(0);
    markKeyFailed(PROVIDER, KEYS[0]!, `${PROVIDER}/rr-cool`, 10);
    markKeyFailed(PROVIDER, KEYS[1]!, `${PROVIDER}/rr-cool`, 20);
    expect(t.msUntilKeyAvailable()).toBe(0);
    markKeyFailed(PROVIDER, KEYS[2]!, undefined, 5);
    const wait = t.msUntilKeyAvailable();
    expect(wait).toBeGreaterThan(4_000);
    expect(wait).toBeLessThanOrEqual(5_000);
  });
});

describe("timeout key cooldown", () => {
  test("a key that missed its first token is put on cooldown", async () => {
    RrProvider.script = [firstTokenTimeout()];
    await drain("rr-timeout0");
    const timedOut = RrProvider.calls[0]!.key;
    const avail = availableKeys("rr-timeout0");
    expect(avail).not.toContain(timedOut);
    expect(avail.length).toBe(KEYS.length - 1);
  });

  test("a mid-stream stall (output already sent) does not cool the key", async () => {
    RrProvider.script = [{ chunks: [chunk("partial ")], thenThrow: midStreamStall() }];
    await drain("rr-timeout0");
    expect(availableKeys("rr-timeout0")).toContain(RrProvider.calls[0]!.key);
  });
});

describe("request_id on routing logs", () => {
  test("attempt, failure, retry and final-failure lines carry the request id", async () => {
    RrProvider.script = [
      overloaded(),
      overloaded(),
      overloaded(),
      firstTokenTimeout(),
      firstTokenTimeout(),
    ];
    const { lines } = await captureLogs(() =>
      runWithRequestContext("rid-routing-123", () => drain("rr-default")),
    );
    const byMsg = (m: string) => lines.filter((l) => l["msg"] === m);
    for (const msg of [
      "attempting streaming route",
      "transient upstream failure; retrying same route after backoff",
      "upstream stall timeout",
      "overload retry: timeout retry limit reached",
      "api key failed",
      "all routes failed",
    ]) {
      const found = byMsg(msg);
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((l) => l["request_id"] === "rid-routing-123")).toBe(true);
    }
    // "route failed ..." lines carry the formatted error as their message.
    const failures = lines.filter((l) => String(l["msg"]).startsWith(`provider=${PROVIDER}`));
    expect(failures.length).toBe(5);
    expect(failures.every((l) => l["request_id"] === "rid-routing-123")).toBe(true);
    expect(failures.every((l) => typeof l["attempt"] === "number")).toBe(true);
  });

  test("circuit-open fail-fast lines carry the request id", async () => {
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180);
    const { lines } = await captureLogs(() =>
      runWithRequestContext("rid-circuit-9", () => call("rr-default")),
    );
    const open = lines.filter((l) => l["msg"] === "route circuit open; failing fast");
    expect(open.length).toBe(1);
    expect(open[0]!["request_id"]).toBe("rid-circuit-9");
  });
});

describe("HTTP surface: 503 + Retry-After", () => {
  beforeAll(() => {
    process.env.CLIENT_API_KEY = "rr-test";
    setStorageRootForTests(join(tmpRoot, ".storage"));
  });
  afterAll(() => {
    delete process.env.CLIENT_API_KEY;
    setStorageRootForTests(undefined);
  });
  afterEach(() => {
    resetRequestLogForTests();
    resetLimitStoreForTests();
  });
  const headers = { Authorization: "Bearer rr-test", "content-type": "application/json" };

  test("non-stream chat completion returns 503 with Retry-After when the circuit is open", async () => {
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180);
    const app = createApp();
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...req, model: "rr-default" }),
    });
    expect(res.status).toBe(503);
    const ra = Number(res.headers.get("retry-after"));
    expect(ra).toBeGreaterThanOrEqual(170);
    expect(ra).toBeLessThanOrEqual(180);
    expect(RrProvider.calls.length).toBe(0);
  });

  test("streaming chat completion that fails before any output returns a real 503 + Retry-After", async () => {
    tripRouteBreaker(PROVIDER, "rr-default", "no response within 300s", 180);
    const app = createApp();
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...req, model: "rr-default", stream: true }),
    });
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain("circuit open");
  });

  test("streaming success still streams 200 SSE", async () => {
    RrProvider.script = ["ok"];
    const app = createApp();
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...req, model: "rr-default", stream: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("streamed");
  });
});
