import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { ModelRoutingConfigSchema } from "@model-proxy/contracts/schemas/routing.ts";
import { getPackageConfigDir, setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { modelConfigLoader } from "../src/config/model-loader.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { privacyConfigLoader } from "../src/privacy/config.ts";
import { handleProxyFetch, proxyWebSocket, type ServeWsData } from "../src/cli/serve.ts";
import { createApp } from "../src/server/app.ts";
import {
  normalizeLiveModel,
  setGeminiKeySourceForTests,
  setLiveQuotaForTests,
} from "../src/live/gemini-live-quota.ts";
import { inspectLiveSession, resetLiveSessionsForTests } from "../src/live/gemini-live-sessions.ts";
import {
  createUser,
  createUserApiKey,
  writeSignupSettings,
} from "../src/storage/identity-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setUserEntitlements } from "../src/storage/policy-store.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";

const root = join(tmpdir(), `mp-gemini-live-${process.pid}-${Date.now()}`);

interface Hit {
  method: string;
  path: string;
  key: string;
  body: string;
}

interface SocketHit {
  key: string;
  text: string;
}

const httpHits: Hit[] = [];
const socketHits: SocketHit[] = [];
let failHttpKeys = new Set<string>();
let failSocketKeys = new Set<string>();
let reconnectOnce = false;
let upstreamSockets = 0;

let upstream: ReturnType<typeof Bun.serve> | undefined;
let proxy: ReturnType<typeof Bun.serve> | undefined;
let base = "";

function textOf(raw: string | Buffer | Uint8Array): string {
  if (typeof raw === "string") return raw;
  return Buffer.from(raw).toString("utf8");
}

beforeAll(async () => {
  mkdirSync(join(root, "models"), { recursive: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  mkdirSync(join(root, "storage"), { recursive: true });
  writeFileSync(
    join(root, "providers", "gemini.json"),
    JSON.stringify({
      name: "gemini",
      type: "gemini",
      enabled: true,
      api_keys: { env_var_patterns: ["GEMINI_API_KEY", "GEMINI_API_KEY_{INDEX}"] },
      endpoints: {
        base_url: "http://127.0.0.1:9/v1beta/openai/",
        completions: "chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      model_discovery: false,
    }),
  );
  for (const name of ["gemini-live-1", "gemini-live-duplex-1"]) {
    writeFileSync(
      join(root, "models", `${name}.json`),
      JSON.stringify({
        logical_name: name,
        context_window: 131072,
        model_routings: [
          {
            provider: "gemini",
            model: name,
            context_window: 131072,
            capabilities: { multimodal: true },
          },
        ],
      }),
    );
  }
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, "storage"));
  process.env.CLIENT_API_KEY = "mp-admin-key";
  process.env.GEMINI_API_KEY_1 = "gemini-key-1";
  process.env.GEMINI_API_KEY_2 = "gemini-key-2";

  upstream = Bun.serve<{ key: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url);
      const key = req.headers.get("x-goog-api-key") ?? url.searchParams.get("key") ?? "";
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const upgraded = server.upgrade(req, { data: { key } });
        return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
      }
      return (async () => {
        const body = req.method === "GET" || req.method === "DELETE" ? "" : await req.text();
        httpHits.push({ method: req.method, path: url.pathname, key, body });
        if (failHttpKeys.has(key)) {
          return Response.json(
            {
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message: "Too many concurrent sessions for this key",
              },
            },
            { status: 429, headers: { "Retry-After": "2" } },
          );
        }
        if (req.method === "POST" && url.pathname === "/v1beta/interactions") {
          return Response.json({ id: `int_${httpHits.length}`, model: "echo" });
        }
        if (req.method === "POST" && url.pathname.endsWith("/auth_tokens")) {
          return Response.json({
            auth_token: `auth_tokens/${"ab".repeat(32)}`,
            expires_at: "2026-12-17T00:00:00Z",
          });
        }
        if (req.method === "DELETE" && url.pathname.includes("/auth_tokens/")) {
          return new Response(null, { status: 200 });
        }
        if (req.method === "POST" && url.pathname.endsWith(":webrtc")) {
          const offer = JSON.parse(body) as { offer_sdp?: string };
          return Response.json({ answer_sdp: `answer-for:${offer.offer_sdp ?? ""}` });
        }
        return Response.json({ error: { message: "unexpected upstream path" } }, { status: 500 });
      })();
    },
    websocket: {
      open() {
        upstreamSockets += 1;
      },
      message(ws, raw) {
        const text = textOf(raw as string | Buffer);
        const key = ws.data.key;
        socketHits.push({ key, text });
        let msg: Record<string, unknown> = {};
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (failSocketKeys.has(key)) {
          ws.send(
            JSON.stringify({
              event_type: "error",
              error: { code: "quota_exceeded", message: "RESOURCE_EXHAUSTED quota" },
            }),
          );
          if (msg["setup"] !== undefined) {
            ws.send(
              JSON.stringify({
                error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota exceeded" },
              }),
            );
          }
          ws.close(1011, "quota");
          return;
        }
        if (msg["event_type"] === "interaction.connect" && reconnectOnce) {
          reconnectOnce = false;
          ws.send(JSON.stringify({ event_type: "interaction.requires_reconnection" }));
          ws.close(1000, "draining");
          return;
        }
        if (msg["event_type"] === "interaction.connect") {
          ws.send(JSON.stringify({ event_type: "interaction.connected" }));
          return;
        }
        if (msg["event_type"] === "interaction.create") {
          ws.send(
            JSON.stringify({ event_type: "interaction.created", interaction_id: "ws_created_1" }),
          );
          return;
        }
        if (msg["event_type"] === "input.audio.append") {
          ws.send(JSON.stringify({ event_type: "output.audio.append", data: "AAAA" }));
          return;
        }
        const realtimeInput = msg["realtimeInput"];
        if (realtimeInput !== null && typeof realtimeInput === "object") {
          const text = (realtimeInput as Record<string, unknown>)["text"];
          if (typeof text === "string") {
            if (text === "trigger-upstream-secret") {
              const fakeKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
              ws.send(
                JSON.stringify({
                  serverContent: {
                    modelTurn: {
                      parts: [{ text: `upstream leaked ${fakeKey}` }],
                    },
                  },
                }),
              );
              return;
            }
            ws.send(
              JSON.stringify({
                serverContent: { modelTurn: { parts: [{ text }] } },
              }),
            );
            return;
          }
        }
        if (msg["setup"] !== undefined) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      },
    },
  });

  process.env.GEMINI_LIVE_UPSTREAM_ORIGIN = `http://127.0.0.1:${upstream.port}`;
  const app = createApp();
  proxy = Bun.serve<ServeWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) => handleProxyFetch(req, server, app),
    websocket: proxyWebSocket,
  });
  base = `http://127.0.0.1:${proxy.port}`;
});

beforeEach(() => {
  closeOperationalDbForTests();
  resetLiveSessionsForTests();
  modelConfigLoader.clearCache();
  providerConfigLoader.clearCache();
  httpHits.length = 0;
  socketHits.length = 0;
  failHttpKeys = new Set();
  failSocketKeys = new Set();
  reconnectOnce = false;
  upstreamSockets = 0;
  setLiveQuotaForTests("gemini-live-1", undefined);
  setLiveQuotaForTests("gemini-live-duplex-1", undefined);
  setGeminiKeySourceForTests(() => [
    { envVar: "GEMINI_API_KEY_1", key: "gemini-key-1" },
    { envVar: "GEMINI_API_KEY_2", key: "gemini-key-2" },
  ]);
});

afterAll(() => {
  proxy?.stop(true);
  upstream?.stop(true);
  setPrimaryConfigDirForTests(undefined);
  setStorageRootForTests(undefined);
  delete process.env.CLIENT_API_KEY;
  delete process.env.GEMINI_API_KEY_1;
  delete process.env.GEMINI_API_KEY_2;
  delete process.env.GEMINI_LIVE_UPSTREAM_ORIGIN;
  resetLiveSessionsForTests();
  rmWithRetry(root, { recursive: true, force: true });
});

function auth(key = "mp-admin-key"): Record<string, string> {
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

async function createSession(
  model: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = auth(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/v1beta/interactions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, thinking_level: "low", ...extra }),
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

function openSocket(path: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${base.replace("http", "ws")}${path}`,
      (headers === undefined ? undefined : { headers }) as unknown as string[],
    );
    const timer = setTimeout(() => reject(new Error(`websocket open timed out for ${path}`)), 3000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`websocket error for ${path}`));
    });
  });
}

function waitMessage(ws: WebSocket, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for websocket message")),
      timeoutMs,
    );
    ws.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(textOf(event.data as string | Buffer));
      },
      { once: true },
    );
  });
}

function waitClose(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for websocket close")),
      timeoutMs,
    );
    ws.addEventListener(
      "close",
      (event) => {
        clearTimeout(timer);
        resolve(event.code);
      },
      { once: true },
    );
  });
}

describe("gemini live catalog", () => {
  test("model files use the public ids and no reasoning-effort suffix", () => {
    for (const name of ["gemini-live-1", "gemini-live-duplex-1"]) {
      const raw = JSON.parse(
        readFileSync(join(getPackageConfigDir(), "models", `${name}.json`), "utf8"),
      ) as { logical_name: string; model_routings: Array<{ model: string }> };
      const parsed = ModelRoutingConfigSchema.parse(raw);
      expect(parsed.logical_name).toBe(name);
      expect(parsed.model_routings[0]?.model).toBe(name);
      expect(name).not.toMatch(/minimal|thinking|low|medium|high/);
      if (name !== "gemini-live-1" && name !== "gemini-live-duplex-1") {
        throw new Error(name);
      }
      expect(normalizeLiveModel(`models/${name}`)).toBe(name);
    }
  });

  test("lists both models on /v1/models", async () => {
    const response = await fetch(`${base}/v1/models`, { headers: auth() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((item) => item.id);
    expect(ids).toContain("gemini-live-1");
    expect(ids).toContain("gemini-live-duplex-1");
  });
});

describe("live interactions HTTP", () => {
  test("creates a session with store false, pins the key, and accepts proxy auth styles", async () => {
    const bearer = await createSession("gemini-live-1", { store: true, system_instruction: "hi" });
    expect(bearer.status).toBe(200);
    expect(bearer.body["id"]).toBeString();
    const created = httpHits[0]!;
    expect(created.key).toBe("gemini-key-1");
    expect(JSON.parse(created.body)).toMatchObject({
      model: "gemini-live-1",
      store: false,
      thinking_level: "low",
      system_instruction: "hi",
    });

    const goog = await createSession("gemini-live-1", {}, { "x-goog-api-key": "mp-admin-key" });
    expect(goog.status).toBe(200);
    expect(httpHits[1]?.key).toBe("gemini-key-2");

    const query = await fetch(`${base}/v1beta/interactions?api_key=mp-admin-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-live-1" }),
    });
    expect(query.status).toBe(200);

    const id = String(bearer.body["id"]);
    const minted = await fetch(`${base}/v1beta/interactions/${id}/auth_tokens`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(minted.status).toBe(200);
    const mintedBody = (await minted.json()) as { auth_token: string };
    expect(mintedBody.auth_token.startsWith("auth_tokens/")).toBe(true);
    expect(httpHits.at(-1)?.key).toBe("gemini-key-1");

    const webrtc = await fetch(`${base}/v1beta/interactions/${id}:webrtc`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ offer_sdp: "v=offer" }),
    });
    expect(webrtc.status).toBe(200);
    expect(await webrtc.json()).toEqual({ answer_sdp: "answer-for:v=offer" });
    expect(httpHits.at(-1)?.key).toBe("gemini-key-1");

    const tokenOnly = await fetch(
      `${base}/v1beta/interactions/${id}:webrtc?auth_token=${encodeURIComponent(mintedBody.auth_token)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offer_sdp: "v=token" }),
      },
    );
    expect(tokenOnly.status).toBe(200);

    const revoked = await fetch(
      `${base}/v1beta/interactions/${id}/auth_tokens/${"ab".repeat(32)}`,
      { method: "DELETE", headers: auth() },
    );
    expect(revoked.status).toBe(200);
    expect(httpHits.at(-1)?.path).toContain("/auth_tokens/");
    expect(httpHits.at(-1)?.key).toBe("gemini-key-1");
  });

  test("creates gemini-live-duplex-1 on the same interactions route", async () => {
    const created = await createSession("gemini-live-duplex-1", { store: true });
    expect(created.status).toBe(200);
    expect(JSON.parse(httpHits[0]!.body)).toMatchObject({
      model: "gemini-live-duplex-1",
      store: false,
      thinking_level: "low",
    });
    expect(inspectLiveSession(String(created.body["id"]))?.model === "gemini-live-duplex-1").toBe(
      true,
    );
  });

  test("rejects missing auth and does not call upstream", async () => {
    const response = await fetch(`${base}/v1beta/interactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-live-1" }),
    });
    expect(response.status).toBe(401);
    expect(httpHits).toHaveLength(0);
  });

  test("rotates when the first key returns 429 and pins the key that succeeded", async () => {
    failHttpKeys.add("gemini-key-1");
    const created = await createSession("gemini-live-1");
    expect(created.status).toBe(200);
    expect(httpHits.map((hit) => hit.key)).toEqual(["gemini-key-1", "gemini-key-2"]);
    const id = String(created.body["id"]);
    expect(inspectLiveSession(id)?.envVar).toBe("GEMINI_API_KEY_2");
    const minted = await fetch(`${base}/v1beta/interactions/${id}/auth_tokens`, {
      method: "POST",
      headers: auth(),
      body: "{}",
    });
    expect(minted.status).toBe(200);
    expect(httpHits.at(-1)?.key).toBe("gemini-key-2");
  });

  test("skips a key that is at its concurrency cap", async () => {
    setLiveQuotaForTests("gemini-live-1", { concurrent: 1, rpm: 20, rpd: 20 });
    const first = await createSession("gemini-live-1");
    const second = await createSession("gemini-live-1");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(httpHits.map((hit) => hit.key)).toEqual(["gemini-key-1", "gemini-key-2"]);
    const third = await createSession("gemini-live-1");
    expect(third.status).toBe(429);
    expect(httpHits).toHaveLength(2);
  });

  test("isolates interactions between accounts", async () => {
    writeSignupSettings({ multiUserEnabled: true });
    const alice = createUser({ email: "alice@example.com", password: "correct-horse" });
    const bob = createUser({ email: "bob@example.com", password: "correct-horse" });
    for (const user of [alice, bob]) {
      setUserEntitlements(user.id, [
        { resourceType: "model", resourceId: "gemini-live-1", allowed: true },
        { resourceType: "model", resourceId: "gemini-live-duplex-1", allowed: true },
      ]);
    }
    const aliceKey = createUserApiKey({ userId: alice.id }).key;
    const bobKey = createUserApiKey({ userId: bob.id }).key;
    const created = await createSession("gemini-live-1", {}, auth(aliceKey));
    expect(created.status).toBe(200);
    const id = String(created.body["id"]);
    httpHits.length = 0;

    const denied = await fetch(`${base}/v1beta/interactions/${id}/auth_tokens`, {
      method: "POST",
      headers: auth(bobKey),
      body: "{}",
    });
    expect(denied.status).toBe(403);
    const webrtc = await fetch(`${base}/v1beta/interactions/${id}:webrtc`, {
      method: "POST",
      headers: auth(bobKey),
      body: JSON.stringify({ offer_sdp: "nope" }),
    });
    expect(webrtc.status).toBe(403);
    expect(httpHits).toHaveLength(0);

    const missing = await fetch(`${base}/v1beta/interactions/missing:webrtc`, {
      method: "POST",
      headers: auth(aliceKey),
      body: JSON.stringify({ offer_sdp: "nope" }),
    });
    expect(missing.status).toBe(404);
  });
});

describe("live interactions and bidi websockets", () => {
  test("relays connect, audio, and a clean requires_reconnection close", async () => {
    const created = await createSession("gemini-live-1");
    const id = String(created.body["id"]);
    const socketsBefore = upstreamSockets;
    const ws = await openSocket(`/v1beta/interactions/live?api_key=mp-admin-key`);
    reconnectOnce = true;
    const closed = waitClose(ws);
    const first = waitMessage(ws);
    ws.send(JSON.stringify({ event_type: "interaction.connect", id }));
    expect(JSON.parse(await first)).toMatchObject({
      event_type: "interaction.requires_reconnection",
    });
    expect(await closed).toBe(1000);
    expect(inspectLiveSession(id)?.envVar).toBe("GEMINI_API_KEY_1");
    expect(socketHits[0]?.key).toBe("gemini-key-1");
    expect(upstreamSockets).toBe(socketsBefore + 1);

    const again = await openSocket(`/v1beta/interactions/live`, {
      "x-goog-api-key": "mp-admin-key",
    });
    const connected = waitMessage(again);
    again.send(JSON.stringify({ event_type: "interaction.connect", id }));
    expect(JSON.parse(await connected)).toMatchObject({ event_type: "interaction.connected" });
    const audio = waitMessage(again);
    again.send(JSON.stringify({ event_type: "input.audio.append", data: "AAAA" }));
    expect(JSON.parse(await audio)).toMatchObject({
      event_type: "output.audio.append",
      data: "AAAA",
    });
    again.close();
  });

  test("refuses another account's interaction without opening upstream", async () => {
    writeSignupSettings({ multiUserEnabled: true });
    const alice = createUser({ email: "alice2@example.com", password: "correct-horse" });
    const bob = createUser({ email: "bob2@example.com", password: "correct-horse" });
    for (const user of [alice, bob]) {
      setUserEntitlements(user.id, [
        { resourceType: "model", resourceId: "gemini-live-1", allowed: true },
      ]);
    }
    const aliceKey = createUserApiKey({ userId: alice.id }).key;
    const bobKey = createUserApiKey({ userId: bob.id }).key;
    const created = await createSession("gemini-live-1", {}, auth(aliceKey));
    const id = String(created.body["id"]);
    const before = upstreamSockets;
    const ws = await openSocket(`/v1beta/interactions/live?api_key=${encodeURIComponent(bobKey)}`);
    const message = waitMessage(ws);
    const closed = waitClose(ws);
    ws.send(JSON.stringify({ event_type: "interaction.connect", id }));
    expect(JSON.parse(await message).error.code).toBe(403);
    expect(await closed).toBe(1008);
    expect(upstreamSockets).toBe(before);
  });

  test("rotates interaction.create when the first key is out of quota", async () => {
    failSocketKeys.add("gemini-key-1");
    const ws = await openSocket("/v1beta/interactions/live", {
      Authorization: "Bearer mp-admin-key",
    });
    const created = waitMessage(ws);
    ws.send(
      JSON.stringify({
        event_type: "interaction.create",
        model: "gemini-live-1",
        store: true,
        system_instruction: "be brief",
      }),
    );
    const event = JSON.parse(await created) as { event_type: string; interaction_id?: string };
    expect(event.event_type).toBe("interaction.created");
    expect(event.interaction_id).toBe("ws_created_1");
    expect(socketHits.map((hit) => hit.key)).toEqual(["gemini-key-1", "gemini-key-2"]);
    expect(JSON.parse(socketHits[0]!.text).store).toBe(false);
    expect(JSON.parse(socketHits[1]!.text).store).toBe(false);
    expect(inspectLiveSession("ws_created_1")?.envVar).toBe("GEMINI_API_KEY_2");
    ws.close();
  });

  test("relays BidiGenerateContent for gemini-live-1 and rejects duplex locally", async () => {
    const before = upstreamSockets;
    const denied = await openSocket(
      "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=mp-admin-key",
    );
    const denial = waitMessage(denied);
    const denialClose = waitClose(denied);
    denied.send(JSON.stringify({ setup: { model: "models/gemini-live-duplex-1" } }));
    expect(JSON.parse(await denial).error.status).toBe("INVALID_ARGUMENT");
    expect(await denialClose).toBe(1008);
    expect(upstreamSockets).toBe(before);

    failSocketKeys.add("gemini-key-1");
    const ws = await openSocket(
      "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?api_key=mp-admin-key",
    );
    const ready = waitMessage(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-1" } }));
    expect(JSON.parse(await ready)).toEqual({ setupComplete: {} });
    expect(socketHits.map((hit) => hit.key)).toEqual(["gemini-key-1", "gemini-key-2"]);
    ws.close();
  });

  test("privacy audio block denies live interactions and websockets", async () => {
    const privacyDir = join(root, "privacy");
    mkdirSync(privacyDir, { recursive: true });
    const policyPath = join(privacyDir, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ mode: "enforce", audio: "block" }));
    privacyConfigLoader.reload();
    try {
      const res = await fetch(`${base}/v1beta/interactions`, {
        method: "POST",
        headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-live-1" }),
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Privacy Shield blocked live media input");

      const ws = await openSocket("/v1beta/interactions/live", {
        Authorization: "Bearer mp-admin-key",
      });
      const message = waitMessage(ws);
      ws.send(JSON.stringify({ event_type: "interaction.create", model: "gemini-live-1" }));
      expect(JSON.parse(await message).error.status).toBe("PERMISSION_DENIED");
      ws.close();
    } finally {
      writeFileSync(policyPath, JSON.stringify({ mode: "off" }));
      privacyConfigLoader.reload();
    }
  });

  test("privacy sanitizes live text frames in both directions", async () => {
    const privacyDir = join(root, "privacy");
    mkdirSync(privacyDir, { recursive: true });
    const policyPath = join(privacyDir, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ mode: "enforce" }));
    privacyConfigLoader.reload();
    try {
      const ws = await openSocket(
        "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?api_key=mp-admin-key",
      );
      const ready = waitMessage(ws);
      ws.send(JSON.stringify({ setup: { model: "models/gemini-live-1" } }));
      expect(JSON.parse(await ready)).toEqual({ setupComplete: {} });

      const echoed = waitMessage(ws);
      ws.send(
        JSON.stringify({ realtimeInput: { text: "contact alice@corp.example about the launch" } }),
      );
      const upstreamText = socketHits[socketHits.length - 1]?.text ?? "";
      expect(upstreamText).not.toContain("alice@corp.example");
      const clientEcho = JSON.parse(await echoed) as {
        serverContent: { modelTurn: { parts: Array<{ text: string }> } };
      };
      expect(clientEcho.serverContent.modelTurn.parts[0]?.text).toContain("alice@corp.example");

      const leaked = waitMessage(ws);
      ws.send(JSON.stringify({ realtimeInput: { text: "trigger-upstream-secret" } }));
      const clientLeak = JSON.parse(await leaked) as {
        serverContent: { modelTurn: { parts: Array<{ text: string }> } };
      };
      expect(clientLeak.serverContent.modelTurn.parts[0]?.text).not.toContain(
        ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-"),
      );
      ws.close();
    } finally {
      writeFileSync(policyPath, JSON.stringify({ mode: "off" }));
      privacyConfigLoader.reload();
    }
  });

  test("leaves /health and /v1/responses websocket dispatch alone", async () => {
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);

    const liveGet = await fetch(`${base}/v1beta/interactions/live`);
    expect(liveGet.status).toBe(426);

    const ws = await openSocket("/v1/responses?api_key=mp-admin-key");
    const message = waitMessage(ws);
    ws.send(JSON.stringify({ type: "not-a-response" }));
    expect(JSON.parse(await message).error.message).toContain("Unknown message type");
    ws.close();
    expect(upstreamSockets).toBe(0);
  });
});
