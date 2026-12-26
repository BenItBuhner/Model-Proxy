import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import { ProviderConfigSchema } from "@model-proxy/contracts/schemas/provider.ts";
import { RouteConfigSchema } from "@model-proxy/contracts/schemas/routing.ts";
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
import {
  KeyCycleTracker,
  keyConcurrencyStatus,
  resetKeyState,
} from "../src/providers/api-key-manager.ts";
import { keyConcurrency, resetKeyConcurrency } from "../src/providers/key-concurrency.ts";
import { FallbackRouter, MidStreamRouteError } from "../src/routing/fallback.ts";
import { isConcurrencyLimitError } from "../src/routing/error-classification.ts";
import { resetRouteBreakers } from "../src/routing/route-breaker.ts";
import { createApp } from "../src/server/app.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const tmpRoot = join(tmpdir(), `mp-key-concurrency-${process.pid}-${Date.now()}`);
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

const CC_KEYS = Array.from({ length: 6 }, (_, i) => `cc-test-key-${i + 1}${i + 1}${i + 1}${i + 1}`);
const FREE_KEYS = ["free-key-aaaa", "free-key-bbbb", "free-key-cccc"];

type Behavior = "ok" | "hold" | Error | { chunkThen: Error };

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/** Fake upstream that records live concurrency per key and can hold streams open. */
class CcProvider implements BaseProvider {
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: Array<{ provider: string; key: string }> = [];
  static live = new Map<string, number>();
  static peak = new Map<string, number>();
  static behavior: (key: string, callIndex: number) => Behavior = () => "ok";
  static holds: Array<() => void> = [];

  constructor(readonly providerName: string) {}

  static reset(): void {
    CcProvider.calls = [];
    CcProvider.live.clear();
    CcProvider.peak.clear();
    CcProvider.behavior = () => "ok";
    CcProvider.holds = [];
  }

  static releaseAll(): void {
    const holds = CcProvider.holds;
    CcProvider.holds = [];
    for (const release of holds) release();
  }

  private enter(key: string): number {
    const index = CcProvider.calls.length;
    CcProvider.calls.push({ provider: this.providerName, key });
    const n = (CcProvider.live.get(key) ?? 0) + 1;
    CcProvider.live.set(key, n);
    CcProvider.peak.set(key, Math.max(n, CcProvider.peak.get(key) ?? 0));
    return index;
  }

  private exit(key: string): void {
    CcProvider.live.set(key, (CcProvider.live.get(key) ?? 1) - 1);
  }

  private hold(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) return reject(abortError());
      const onAbort = () => reject(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      CcProvider.holds.push(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async callOpenAI(
    _args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const index = this.enter(ctx.apiKey);
    try {
      const b = CcProvider.behavior(ctx.apiKey, index);
      if (b instanceof Error) throw b;
      if (typeof b === "object") throw b.chunkThen;
      if (b === "hold") await this.hold(ctx.signal);
      return ok("done");
    } finally {
      this.exit(ctx.apiKey);
    }
  }

  async *streamOpenAI(
    _args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const index = this.enter(ctx.apiKey);
    try {
      const b = CcProvider.behavior(ctx.apiKey, index);
      if (b instanceof Error) throw b;
      // Register the hold before the first chunk so tests can release it
      // while the consumer is parked after that chunk.
      const held = b === "hold" ? this.hold(ctx.signal) : undefined;
      held?.catch(() => {});
      yield chunk("hello");
      if (typeof b === "object") throw b.chunkThen;
      if (held !== undefined) await held;
      yield chunk(" world", "stop");
      yield "data: [DONE]\n\n";
    } finally {
      this.exit(ctx.apiKey);
    }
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

const chunk = (content: string, finish?: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

const req = (model: string) => ({
  model,
  messages: [{ role: "user", content: "hi" }],
});

function stream(model: string, signal?: AbortSignal) {
  return router().streamWithFallback({
    logicalModel: model,
    requestData: { ...req(model), stream: true },
    targetProtocol: "openai",
    ...(signal !== undefined ? { signal } : {}),
  });
}

function call(model: string, signal?: AbortSignal) {
  return router().callWithFallback({
    logicalModel: model,
    requestData: req(model),
    targetProtocol: "openai",
    ...(signal !== undefined ? { signal } : {}),
  });
}

async function drain(gen: AsyncGenerator<string, void, unknown>): Promise<string[]> {
  const out: string[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

function active(provider: string, key: string): number {
  return keyConcurrency.activeCount(provider, key);
}

function totalActive(provider: string, keys: string[]): number {
  return keys.reduce((sum, k) => sum + active(provider, k), 0);
}

/** Keys a fresh tracker would hand out (i.e. not cooling down) for provider/model. */
function usableKeys(provider: string, model: string): string[] {
  const tracker = new KeyCycleTracker({ provider, model, maxCycles: 1 });
  const out: string[] = [];
  for (;;) {
    const key = tracker.getNextKey();
    if (key === undefined) break;
    out.push(key);
  }
  return out.sort();
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function writeProvider(name: string, envPrefix: string, extra: Record<string, unknown>): void {
  writeFileSync(
    join(tmpRoot, "providers", `${name}.json`),
    JSON.stringify({
      name,
      enabled: true,
      api_keys: { env_var_patterns: [`${envPrefix}_API_KEY_{INDEX}`] },
      endpoints: {
        base_url: `https://${name}.local/v1`,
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
        "500": { action: "model_key_failure" },
      },
      ...extra,
    }),
  );
}

function writeModel(name: string, route: Record<string, unknown>): void {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 60,
      model_routings: [{ wire_protocol: "openai", ...route }],
    }),
  );
}

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  // SubQ-like provider: 10 concurrent streams per key, short queue for tests.
  writeProvider("ccfake", "CCFAKE", {
    concurrency: { max_concurrent_requests_per_key: 10, queue_timeout_seconds: 0.5 },
  });
  // No cap configured: legacy round-robin.
  writeProvider("ccfree", "CCFREE", {});
  writeModel("cc-cap10", { provider: "ccfake", model: "m-cap10" });
  writeModel("cc-cap1", {
    provider: "ccfake",
    model: "m-cap1",
    max_concurrent_requests_per_key: 1,
  });
  writeModel("cc-cap2", {
    provider: "ccfake",
    model: "m-cap2",
    max_concurrent_requests_per_key: 2,
  });
  writeModel("cc-cap1-retry", {
    provider: "ccfake",
    model: "m-cap1-retry",
    max_concurrent_requests_per_key: 1,
    overload_retry: { max_total_seconds: 0.4, base_delay_seconds: 0.01, max_delay_seconds: 0.02 },
  });
  writeModel("cc-free", { provider: "ccfree", model: "m-free" });
  setPrimaryConfigDirForTests(tmpRoot);
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  providerRegistry.registerProvider("ccfake", () => new CcProvider("ccfake"));
  providerRegistry.registerProvider("ccfree", () => new CcProvider("ccfree"));
  CC_KEYS.forEach((key, i) => (process.env[`CCFAKE_API_KEY_${i + 1}`] = key));
  FREE_KEYS.forEach((key, i) => (process.env[`CCFREE_API_KEY_${i + 1}`] = key));
});

afterAll(() => {
  setPrimaryConfigDirForTests(undefined);
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  providerRegistry.unregisterProvider("ccfake");
  providerRegistry.unregisterProvider("ccfree");
  CC_KEYS.forEach((_, i) => delete process.env[`CCFAKE_API_KEY_${i + 1}`]);
  FREE_KEYS.forEach((_, i) => delete process.env[`CCFREE_API_KEY_${i + 1}`]);
  resetKeyState();
  resetKeyConcurrency();
  keyConcurrency.setLeaseTtlMsForTests(undefined);
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  CcProvider.releaseAll();
  CcProvider.reset();
  resetKeyState();
  resetKeyConcurrency();
  resetRouteBreakers();
  keyConcurrency.setLeaseTtlMsForTests(undefined);
});

describe("key concurrency registry", () => {
  test("acquire/release is counted and release is idempotent", () => {
    const a = keyConcurrency.acquire("p", "key-0001");
    const b = keyConcurrency.acquire("p", "key-0001");
    expect(active("p", "key-0001")).toBe(2);
    a.release();
    a.release();
    a[Symbol.dispose]();
    expect(a.released).toBe(true);
    expect(active("p", "key-0001")).toBe(1);
    {
      using _c = keyConcurrency.acquire("p", "key-0001");
      expect(active("p", "key-0001")).toBe(2);
    }
    expect(active("p", "key-0001")).toBe(1);
    b.release();
    expect(active("p", "key-0001")).toBe(0);
  });

  test("tryAcquire respects the cap", () => {
    const slots = [1, 2].map(() => keyConcurrency.tryAcquire("p", "k1", 2));
    expect(slots.every((s) => s !== undefined)).toBe(true);
    expect(keyConcurrency.tryAcquire("p", "k1", 2)).toBeUndefined();
    expect(keyConcurrency.tryAcquire("p", "k1", undefined)).toBeDefined();
  });

  test("leaked slots expire after the safety TTL", async () => {
    keyConcurrency.setLeaseTtlMsForTests(30);
    keyConcurrency.acquire("p", "leaky-key");
    expect(active("p", "leaky-key")).toBe(1);
    await tick(50);
    expect(active("p", "leaky-key")).toBe(0);
  });

  test("waitForRelease wakes on release, times out, and honours abort", async () => {
    const slot = keyConcurrency.acquire("p", "k");
    const woken = keyConcurrency.waitForRelease("p", 1000);
    slot.release();
    expect(await woken).toBe(true);
    expect(await keyConcurrency.waitForRelease("p", 20)).toBe(false);
    const ac = new AbortController();
    const aborted = keyConcurrency.waitForRelease("p", 1000, ac.signal);
    ac.abort();
    expect(await aborted).toBe(false);
  });

  test("snapshots and status expose key hints only", () => {
    keyConcurrency.acquire("ccfake", CC_KEYS[0]!);
    const snap = keyConcurrency.snapshot();
    expect(JSON.stringify(snap)).not.toContain(CC_KEYS[0]!);
    expect(snap[0]).toMatchObject({ provider: "ccfake", total_active: 1 });
    const status = keyConcurrencyStatus().find((p) => p.provider === "ccfake")!;
    expect(status.max_concurrent_requests_per_key).toBe(10);
    expect(status.keys).toHaveLength(6);
    expect(status.total_active).toBe(1);
    expect(JSON.stringify(status)).not.toContain("cc-test-key");
    expect(status.keys.map((k) => k.key_hint)).toContain("...1111");
    // Providers without a cap and with nothing in flight are omitted.
    expect(keyConcurrencyStatus().find((p) => p.provider === "ccfree")).toBeUndefined();
  });
});

describe("schemas", () => {
  test("provider concurrency block and route override validate", () => {
    const base = {
      name: "x",
      api_keys: { env_var_patterns: ["X_API_KEY"] },
      endpoints: { base_url: "https://x.local", completions: "/c" },
      authentication: { type: "bearer" },
    };
    expect(
      ProviderConfigSchema.safeParse({
        ...base,
        concurrency: { max_concurrent_requests_per_key: 10, queue_timeout_seconds: 30 },
      }).success,
    ).toBe(true);
    expect(
      ProviderConfigSchema.safeParse({
        ...base,
        concurrency: { max_concurrent_requests_per_key: 0 },
      }).success,
    ).toBe(false);
    expect(
      ProviderConfigSchema.safeParse({
        ...base,
        concurrency: { max_concurrent_requests_per_key: 1.5 },
      }).success,
    ).toBe(false);
    expect(
      RouteConfigSchema.safeParse({
        provider: "p",
        model: "m",
        max_concurrent_requests_per_key: 10,
      }).success,
    ).toBe(true);
    expect(
      RouteConfigSchema.safeParse({
        provider: "p",
        model: "m",
        max_concurrent_requests_per_key: -1,
      }).success,
    ).toBe(false);
  });

  test("concurrency 429 detection", () => {
    const e = (msg: string, body?: string) =>
      new ProviderAPIError(msg, 429, { provider: "p", ...(body !== undefined ? { body } : {}) });
    expect(isConcurrencyLimitError(e("x", '{"error":"Too many concurrent requests"}'))).toBe(true);
    expect(isConcurrencyLimitError(e("max 10 simultaneous streams per account"))).toBe(true);
    expect(isConcurrencyLimitError(e("rate limit exceeded", '{"error":"quota"}'))).toBe(false);
    expect(
      isConcurrencyLimitError(new ProviderAPIError("concurrent", 500, { provider: "p" })),
    ).toBe(false);
  });
});

describe("key selection", () => {
  test("unset cap keeps plain round-robin even when a key is loaded", () => {
    const picks: string[] = [];
    // Load the first key heavily; round-robin must ignore it.
    for (let i = 0; i < 5; i++) keyConcurrency.acquire("ccfree", FREE_KEYS[0]!);
    for (let i = 0; i < 6; i++) {
      const t = new KeyCycleTracker({ provider: "ccfree", model: "m-free" });
      picks.push(t.getNextKey()!);
    }
    expect(picks).toEqual([...FREE_KEYS, ...FREE_KEYS]);
  });

  test("cap picks the least-loaded key, ties in round-robin order", () => {
    keyConcurrency.acquire("ccfake", CC_KEYS[0]!);
    keyConcurrency.acquire("ccfake", CC_KEYS[0]!);
    keyConcurrency.acquire("ccfake", CC_KEYS[1]!);
    const picks: string[] = [];
    for (let i = 0; i < 6; i++) {
      const t = new KeyCycleTracker({ provider: "ccfake", model: "m", maxConcurrentPerKey: 10 });
      const key = t.getNextKey()!;
      keyConcurrency.acquire("ccfake", key);
      picks.push(key);
    }
    // Idle keys 3..6 first (round-robin), then key 2 (1 active) ties with the
    // just-loaded ones and wins by round-robin order, never key 1 (2 active).
    expect(picks.slice(0, 4)).toEqual(CC_KEYS.slice(2, 6));
    expect(picks).not.toContain(CC_KEYS[0]);
  });

  test("all keys at cap: no key returned, blocked by concurrency, nothing cooled", () => {
    for (const key of CC_KEYS) keyConcurrency.acquire("ccfake", key);
    const t = new KeyCycleTracker({ provider: "ccfake", model: "m", maxConcurrentPerKey: 1 });
    expect(t.getNextKey()).toBeUndefined();
    expect(t.blockedByConcurrency).toBe(true);
    expect(t.exhausted()).toBe(false);
    expect(t.allKeysInCooldown()).toBe(false);
  });
});

describe("routing with per-key concurrency", () => {
  test("60 concurrent streams over 6 keys with cap 10: even spread, none above cap", async () => {
    CcProvider.behavior = () => "hold";
    const gens = Array.from({ length: 60 }, () => stream("cc-cap10"));
    const firsts = await Promise.all(gens.map((g) => g.next()));
    expect(firsts.every((r) => r.done === false)).toBe(true);
    for (const key of CC_KEYS) {
      expect(CcProvider.peak.get(key)).toBe(10);
      expect(CcProvider.live.get(key)).toBe(10);
      expect(active("ccfake", key)).toBe(10);
    }
    const status = keyConcurrencyStatus().find((p) => p.provider === "ccfake")!;
    expect(status.total_active).toBe(60);
    expect(status.keys.every((k) => k.active === 10 && k.at_capacity)).toBe(true);

    CcProvider.releaseAll();
    const bodies = await Promise.all(gens.map((g) => drain(g)));
    expect(bodies.every((b) => b.join("").includes("[DONE]"))).toBe(true);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
    for (const key of CC_KEYS) expect(CcProvider.peak.get(key)).toBeLessThanOrEqual(10);
  });

  test("spills over to another key when one key is at its cap", async () => {
    // Key 1 already carries 2 requests (cap 2) from elsewhere.
    const held = [
      keyConcurrency.acquire("ccfake", CC_KEYS[0]!),
      keyConcurrency.acquire("ccfake", CC_KEYS[0]!),
    ];
    for (let i = 0; i < 4; i++) {
      await call("cc-cap2");
    }
    expect(CcProvider.calls.map((c) => c.key)).not.toContain(CC_KEYS[0]);
    expect(CcProvider.calls).toHaveLength(4);
    held.forEach((s) => s.release());
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("client abort mid-stream releases the slot", async () => {
    CcProvider.behavior = () => "hold";
    const ac = new AbortController();
    const g = stream("cc-cap10", ac.signal);
    expect((await g.next()).done).toBe(false);
    expect(totalActive("ccfake", CC_KEYS)).toBe(1);
    ac.abort();
    await expect(g.next()).rejects.toBeDefined();
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("a consumer that stops reading early releases the slot", async () => {
    CcProvider.behavior = () => "hold";
    const g = stream("cc-cap10");
    expect((await g.next()).done).toBe(false);
    expect(totalActive("ccfake", CC_KEYS)).toBe(1);
    await g.return(undefined);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
    // for-await + break also closes the generator.
    const g2 = stream("cc-cap10");
    for await (const _ of g2) break;
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("non-streaming abort releases the slot", async () => {
    CcProvider.behavior = () => "hold";
    const ac = new AbortController();
    const p = call("cc-cap10", ac.signal);
    await tick(10);
    expect(totalActive("ccfake", CC_KEYS)).toBe(1);
    ac.abort();
    await expect(p).rejects.toBeDefined();
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("upstream errors release the slot (stream, mid-stream and non-stream)", async () => {
    CcProvider.behavior = () =>
      new ProviderAPIError("ccfake API error 500: boom", 500, { provider: "ccfake" });
    await expect(drain(stream("cc-cap10"))).rejects.toBeInstanceOf(RoutingError);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
    expect(CcProvider.calls).toHaveLength(6);

    resetKeyState();
    CcProvider.reset();
    CcProvider.behavior = () => ({
      chunkThen: new ProviderAPIError("ccfake API error 502: reset", 502, { provider: "ccfake" }),
    });
    await expect(drain(stream("cc-cap10"))).rejects.toBeInstanceOf(MidStreamRouteError);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);

    resetKeyState();
    CcProvider.reset();
    CcProvider.behavior = () =>
      new ProviderAPIError("ccfake API error 500: boom", 500, { provider: "ccfake" });
    await expect(call("cc-cap10")).rejects.toBeInstanceOf(RoutingError);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("upstream timeouts release the slot", async () => {
    CcProvider.behavior = () => new ProviderTimeoutError("first token timeout", 1000);
    await expect(drain(stream("cc-cap10"))).rejects.toBeDefined();
    expect(CcProvider.calls.length).toBeGreaterThan(0);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);

    resetRouteBreakers();
    CcProvider.reset();
    CcProvider.behavior = () => new ProviderTimeoutError("timeout", 1000);
    await expect(call("cc-cap10")).rejects.toBeDefined();
    expect(CcProvider.calls.length).toBeGreaterThan(0);
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("all keys at cap: waits, then succeeds when a slot frees; nothing is cooled", async () => {
    CcProvider.behavior = () => "hold";
    const holders = CC_KEYS.map(() => stream("cc-cap1"));
    await Promise.all(holders.map((g) => g.next()));
    expect(totalActive("ccfake", CC_KEYS)).toBe(6);
    const holdsBefore = [...CcProvider.holds];

    CcProvider.behavior = () => "ok";
    const waiting = call("cc-cap1");
    await tick(150);
    // Still queued: no 7th upstream call while every key is full.
    expect(CcProvider.calls).toHaveLength(6);

    // Finish the stream holding key 3.
    const idx = CcProvider.calls.findIndex((c) => c.key === CC_KEYS[2]);
    holdsBefore[idx]!();
    await drain(holders[idx]!);
    const result = await waiting;
    expect(result["choices"]).toBeDefined();
    expect(CcProvider.calls).toHaveLength(7);
    expect(CcProvider.calls[6]!.key).toBe(CC_KEYS[2]!);

    // Nothing was marked failed / cooled down.
    CcProvider.releaseAll();
    await Promise.all(holders.map((g) => drain(g)));
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
    expect(usableKeys("ccfake", "m-cap1")).toEqual([...CC_KEYS].sort());
  });

  test("all keys at cap past the queue timeout: clean 429 with Retry-After, no cooldown", async () => {
    for (const key of CC_KEYS) keyConcurrency.acquire("ccfake", key);
    const started = Date.now();
    let caught: unknown;
    try {
      await call("cc-cap1");
    } catch (err) {
      caught = err;
    }
    const waitedMs = Date.now() - started;
    expect(caught).toBeInstanceOf(RoutingError);
    const dominant = (caught as RoutingError).dominantError();
    expect(dominant?.status).toBe(429);
    expect(dominant?.code).toBe("key_concurrency_limit");
    expect(dominant?.retryAfterSeconds).toBe(5);
    expect(waitedMs).toBeGreaterThanOrEqual(450);
    expect(waitedMs).toBeLessThan(3000);
    expect(CcProvider.calls).toHaveLength(0);
    resetKeyConcurrency();
    expect(usableKeys("ccfake", "m-cap1")).toEqual([...CC_KEYS].sort());
  });

  test("queue wait honours the route's overload_retry budget", async () => {
    for (const key of CC_KEYS) keyConcurrency.acquire("ccfake", key);
    const started = Date.now();
    await expect(call("cc-cap1-retry")).rejects.toBeInstanceOf(RoutingError);
    // overload_retry.max_total_seconds = 0.4 bounds the wait (queue timeout is 0.5).
    expect(Date.now() - started).toBeLessThan(500 + 300);
  });

  test("streaming request also waits for a free slot", async () => {
    const held = CC_KEYS.map((key) => keyConcurrency.acquire("ccfake", key));
    const g = stream("cc-cap1");
    const first = g.next();
    await tick(100);
    expect(CcProvider.calls).toHaveLength(0);
    held[4]!.release();
    expect((await first).done).toBe(false);
    expect(CcProvider.calls[0]!.key).toBe(CC_KEYS[4]!);
    await drain(g);
    held.forEach((slot) => slot.release());
    expect(totalActive("ccfake", CC_KEYS)).toBe(0);
  });

  test("upstream 429 at the cap is load: short bench, another key serves", async () => {
    // Both keys of interest at cap-1 = 1 active (cap 2); others busy at cap.
    for (const key of CC_KEYS.slice(2)) {
      keyConcurrency.acquire("ccfake", key);
      keyConcurrency.acquire("ccfake", key);
    }
    keyConcurrency.acquire("ccfake", CC_KEYS[0]!);
    keyConcurrency.acquire("ccfake", CC_KEYS[1]!);
    CcProvider.behavior = (_key, index) =>
      index === 0
        ? new ProviderAPIError("ccfake API error 429: Too Many Requests", 429, {
            provider: "ccfake",
            body: '{"status":429}',
          })
        : "ok";
    await call("cc-cap2");
    expect(CcProvider.calls).toHaveLength(2);
    const throttled = CcProvider.calls[0]!.key;
    expect(CcProvider.calls[1]!.key).not.toBe(throttled);
    // Briefly benched...
    expect(usableKeys("ccfake", "m-cap2")).not.toContain(throttled);

    // ...whereas without a cap the same 429 benches the key for the full cooldown.
    CcProvider.behavior = (_key, index) =>
      index === 2
        ? new ProviderAPIError("ccfree API error 429: Too Many Requests", 429, {
            provider: "ccfree",
            body: '{"status":429}',
          })
        : "ok";
    await call("cc-free");
    const freeThrottled = CcProvider.calls[2]!.key;

    await tick(2200);
    expect(usableKeys("ccfake", "m-cap2")).toContain(throttled);
    expect(usableKeys("ccfree", "m-free")).not.toContain(freeThrottled);
  });
});

describe("HTTP surface", () => {
  test("chat completion gets 429 + Retry-After when every key stays at its cap", async () => {
    process.env.CLIENT_API_KEY = "kc-client-key";
    setStorageRootForTests(join(tmpRoot, ".storage"));
    closeOperationalDbForTests();
    try {
      for (const key of CC_KEYS) keyConcurrency.acquire("ccfake", key);
      const res = await createApp().request("/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer kc-client-key", "content-type": "application/json" },
        body: JSON.stringify(req("cc-cap1")),
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("5");
      const body = (await res.json()) as { error: { code?: string; message: string } };
      expect(body.error.code).toBe("key_concurrency_limit");
      expect(body.error.message).not.toContain("cc-test-key");
      expect(CcProvider.calls).toHaveLength(0);
    } finally {
      delete process.env.CLIENT_API_KEY;
      closeOperationalDbForTests();
      setStorageRootForTests(undefined);
    }
  });
});
