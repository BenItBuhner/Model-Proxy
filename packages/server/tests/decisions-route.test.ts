import { rmWithRetry } from "./support.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { resetRouteBreakers } from "../src/routing/route-breaker.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { buildEndpointUrl } from "../src/providers/provider-helpers.ts";
import { ModelRoutingConfigSchema } from "@model-proxy/contracts/schemas/routing.ts";
import { ProviderConfigSchema } from "@model-proxy/contracts/schemas/provider.ts";
import type { ProviderConfig } from "@model-proxy/contracts/schemas/provider.ts";

const originalClientKey = process.env.CLIENT_API_KEY;
const root = mkdtempSync(join(tmpdir(), "mp-decisions-route-"));

interface Seen {
  path: string;
  body: Record<string, unknown>;
  auth: string | null;
}

const seen: Seen[] = [];
let upstreamMode: "ok" | "error422" | "error500" | "flaky429" = "ok";
let flakyHits = 0;

const okResponse = {
  id: "gen-dec-1",
  model: "langchain/raven-1-20261208",
  provider: "LangChain",
  answers: {
    flight_found: {
      type: "noul",
      noul: 0.01,
      evidence: [
        {
          start: 662,
          end: 766,
          text: "RESULT search_flights: No seats available on Friday.",
          score: 0.94,
          sources: [{ path: [2, "content"], start: 0, end: 29 }],
          native_sources: [{ message: 2, block: null }],
        },
      ],
    },
    flagged: { type: "refusal" },
  },
  usage: { input_tokens: 72, output_tokens: 0, cost: 0 },
};

// Raw text with unusual spacing so any re-serialization would be detected.
const okRaw = JSON.stringify(okResponse, null, 1).replace('"noul": 0.01', '"noul": 0.010');
const err422Raw =
  '{"error":{"code":422,"message":"state mixes formats","metadata":{"detail":["x"]}},  "extra":1}';

const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET") return Response.json({ data: [] });
    const body = (await req.json()) as Record<string, unknown>;
    seen.push({ path: url.pathname, body, auth: req.headers.get("authorization") });
    if (upstreamMode === "error422") {
      return new Response(err422Raw, {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    if (upstreamMode === "error500") {
      return new Response("upstream exploded", {
        status: 500,
        headers: { "content-type": "text/plain" },
      });
    }
    if (upstreamMode === "flaky429") {
      flakyHits += 1;
      if (flakyHits === 1) {
        return new Response('{"error":{"code":429,"message":"rate limited"}}', {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(okRaw, { status: 200, headers: { "content-type": "application/json" } });
  },
});

function providerJson(name: string): string {
  return JSON.stringify({
    name,
    api_keys: { env_var_patterns: [], default_value: "or-test-key" },
    endpoints: {
      base_url: "http://127.0.0.1:" + upstream.port + "/api/v1",
      completions: "/chat/completions",
      streaming: "/chat/completions",
      decisions: "/decisions",
      compatible_format: "openai",
    },
    authentication: {
      type: "bearer",
      header_name: "Authorization",
      header_format: "Bearer {api_key}",
    },
    request_config: { timeout_seconds: 30, max_retries: 0 },
  });
}

describe("Decisions API routes", () => {
  const app = createApp();

  beforeEach(() => {
    resetKeyState();
    resetRouteBreakers();
  });

  beforeAll(() => {
    process.env.CLIENT_API_KEY = "decisions-route-test-key";
    setStorageRootForTests(join(root, ".storage"));
    closeOperationalDbForTests();
    mkdirSync(join(root, "models"), { recursive: true });
    mkdirSync(join(root, "providers"), { recursive: true });
    writeFileSync(
      join(root, "providers", "decisions-or-fake.json"),
      providerJson("decisions-or-fake"),
    );
    writeFileSync(
      join(root, "models", "raven-1.json"),
      JSON.stringify({
        logical_name: "raven-1",
        context_window: 5000000,
        model_routings: [
          {
            wire_protocol: "decisions",
            provider: "decisions-or-fake",
            model: "langchain/raven-1",
            context_window: 5000000,
          },
        ],
      }),
    );
    writeFileSync(
      join(root, "models", "chat-only.json"),
      JSON.stringify({
        logical_name: "chat-only",
        model_routings: [{ wire_protocol: "openai", provider: "decisions-or-fake", model: "x/y" }],
      }),
    );
    setPrimaryConfigDirForTests(root);
  });

  afterAll(() => {
    upstream.stop(true);
    setPrimaryConfigDirForTests(undefined);
    closeOperationalDbForTests();
    setStorageRootForTests(undefined);
    rmWithRetry(root, { recursive: true, force: true });
    if (originalClientKey === undefined) delete process.env.CLIENT_API_KEY;
    else process.env.CLIENT_API_KEY = originalClientKey;
  });

  const headers = (): Record<string, string> => ({
    authorization: "Bearer decisions-route-test-key",
    "content-type": "application/json",
  });

  const trajectory = [
    { role: "user", content: "Book a flight to Lisbon on Friday." },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "search_flights", arguments: '{"destination": "LIS"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "No seats available on Friday." },
    { role: "assistant", content: "There are no seats available on that flight." },
  ];
  const questions = {
    flight_found: { type: "noul", instructions: "Did the agent find an available flight?" },
  };

  for (const path of ["/v1/decisions", "/v1/systemone"]) {
    test(path + " requires auth", async () => {
      const res = await app.request("http://localhost" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "raven-1", state: trajectory, questions }),
      });
      expect(res.status).toBe(401);
    });

    test(path + " forwards state/questions/optional fields and rewrites only model", async () => {
      upstreamMode = "ok";
      seen.length = 0;
      const reqBody = {
        model: "raven-1",
        state: trajectory,
        questions,
        provider: { allow_fallbacks: false },
        session_id: "sess-1",
        user: "u-1",
        custom_future_field: { nested: [1, 2, 3] },
      };
      const res = await app.request("http://localhost" + path, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(reqBody),
      });
      expect(res.status).toBe(200);
      expect(seen.length).toBe(1);
      expect(seen[0]!.path).toBe("/api/v1/decisions");
      expect(seen[0]!.auth).toBe("Bearer or-test-key");
      expect(seen[0]!.body).toEqual({ ...reqBody, model: "langchain/raven-1" });
      expect("messages" in seen[0]!.body).toBe(false);
      expect("stream" in seen[0]!.body).toBe(false);
      // Response relayed byte-for-byte, including evidence, sources, native_sources, refusal.
      expect(await res.text()).toBe(okRaw);
      expect(res.headers.get("content-type")).toContain("application/json");
    });
  }

  test("upstream 422 error body and status are relayed untouched", async () => {
    upstreamMode = "error422";
    const res = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "raven-1", state: "bare string", questions }),
    });
    upstreamMode = "ok";
    expect(res.status).toBe(422);
    expect(await res.text()).toBe(err422Raw);
  });

  test("upstream 500 error body and status are relayed untouched", async () => {
    upstreamMode = "error500";
    const res = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "raven-1", state: trajectory, questions }),
    });
    upstreamMode = "ok";
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("upstream exploded");
  });

  test("unknown model, missing model, and invalid JSON get proxy errors", async () => {
    const unknown = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "nope", state: trajectory, questions }),
    });
    expect(unknown.status).toBe(400);
    const missing = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ state: trajectory, questions }),
    });
    expect(missing.status).toBe(400);
    const bad = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: "{not json",
    });
    expect(bad.status).toBe(400);
  });

  test("a non-decisions route is not used for decisions requests", async () => {
    seen.length = 0;
    const res = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "chat-only", state: trajectory, questions }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen.length).toBe(0);
  });

  test("chat completions on a decisions model fails clearly without calling upstream", async () => {
    seen.length = 0;
    const res = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "raven-1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen.length).toBe(0);
    expect(await res.text()).toContain("/v1/decisions");
  });

  test("raven-1 is listed in /v1/models and /health", async () => {
    const models = await app.request("http://localhost/v1/models", { headers: headers() });
    expect(models.status).toBe(200);
    const list = (await models.json()) as { data: Array<Record<string, unknown>> };
    const raven = list.data.find((m) => m["id"] === "raven-1");
    expect(raven).toBeDefined();
    expect(raven!["owned_by"]).toBe("decisions-or-fake");
    const health = await app.request("http://localhost/health/detailed");
    const h = (await health.json()) as Record<string, unknown>;
    expect(JSON.stringify(h)).toContain("raven-1");
  });

  test("accepts a 12 MB decisions body and forwards it intact", async () => {
    upstreamMode = "ok";
    seen.length = 0;
    const big = "x".repeat(12 * 1024 * 1024);
    const res = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        model: "raven-1",
        state: [{ role: "user", content: big }],
        questions,
      }),
    });
    expect(res.status).toBe(200);
    const state = seen[0]!.body["state"] as Array<Record<string, unknown>>;
    expect((state[0]!["content"] as string).length).toBe(big.length);
  });

  test("rejects bodies over 40 MB with 413", async () => {
    seen.length = 0;
    const big = "x".repeat(40 * 1024 * 1024 + 10);
    const res = await app.request("http://localhost/v1/decisions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        model: "raven-1",
        state: [{ role: "user", content: big }],
        questions,
      }),
    });
    expect(res.status).toBe(413);
    expect(seen.length).toBe(0);
  });

  test("repo raven-1 config and openrouter provider config validate", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const model = JSON.parse(
      readFileSync(join(repoRoot, "config", "models", "raven-1.json"), "utf8"),
    );
    const parsed = ModelRoutingConfigSchema.parse(model);
    expect(parsed.model_routings[0]!.wire_protocol).toBe("decisions");
    expect(parsed.model_routings[0]!.model).toBe("langchain/raven-1");
    expect(parsed.context_window).toBe(5000000);
    const provider = ProviderConfigSchema.parse(
      JSON.parse(readFileSync(join(repoRoot, "config", "providers", "openrouter.json"), "utf8")),
    ) as ProviderConfig;
    expect(provider.endpoints.decisions).toBe("/decisions");
    expect(buildEndpointUrl(provider, undefined, "decisions")).toBe(
      "https://openrouter.ai/api/v1/decisions",
    );
    expect(buildEndpointUrl(provider, undefined, "completions")).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
  });
});

describe("Decisions body limit through Bun.serve", () => {
  test("the proxy server accepts a ~39 MB decisions body (limit >= 40 MB)", async () => {
    const { handleProxyFetch, proxyWebSocket } = await import("../src/cli/serve.ts");
    process.env.CLIENT_API_KEY = "decisions-route-test-key";
    setPrimaryConfigDirForTests(root);
    const app = createApp();
    const server = Bun.serve({
      port: 0,
      fetch: (req, s) => handleProxyFetch(req, s, app),
      websocket: proxyWebSocket,
    });
    try {
      const res = await fetch("http://127.0.0.1:" + server.port + "/v1/decisions", {
        method: "POST",
        headers: {
          authorization: "Bearer decisions-route-test-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "no-such-model",
          state: [{ role: "user", content: "x".repeat(39 * 1024 * 1024) }],
          questions: { q: { type: "noul", instructions: "ok?" } },
        }),
      });
      // The proxy's own "model not found" 400 proves the whole body was read
      // and parsed instead of being rejected by a request body limit (413).
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("not found in routing configuration");
    } finally {
      server.stop(true);
      setPrimaryConfigDirForTests(undefined);
    }
  });
});
