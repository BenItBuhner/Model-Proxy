import type { ServerWebSocket } from "bun";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { eventSink } from "../src/observability/event-sink.ts";
import type {
  BaseProvider,
  ProviderCallContext,
  ResponsesCallArgs,
} from "../src/providers/base.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { createUser, writeSignupSettings, type Principal } from "../src/storage/identity-store.ts";
import { getOperationalDb, closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setUserLimits } from "../src/storage/limit-store.ts";
import { setUserEntitlements } from "../src/storage/policy-store.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import {
  activeRequestCountForUser,
  recentRequestLogs,
  requestLogCount,
  resetRequestLogForTests,
} from "../src/server/request-log.ts";
import {
  onWsClose,
  onWsMessage,
  onWsOpen,
  type WsData,
} from "../src/server/routes/responses-ws.ts";
import { rmWithRetry } from "./support.ts";
import { resetLimitStoreForTests } from "../src/storage/limit-store.ts";

const root = mkdtempSync(join(tmpdir(), "mp-responses-ws-limits-"));
const sockets: Array<ServerWebSocket<WsData>> = [];
let principal: Principal;

class QuotaResponsesProvider implements BaseProvider {
  static mode: "normal" | "completed-only" | "stalled" = "normal";

  readonly providerName = "ws-quota-responses";
  readonly config = {} as BaseProvider["config"];
  readonly wireProtocol = "responses" as const;

  async *streamResponses(
    _args: ResponsesCallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    if (QuotaResponsesProvider.mode !== "completed-only") {
      yield 'data: {"type":"response.created","response":{"id":"resp_ws_quota","status":"in_progress"}}\n\n';
    }
    if (QuotaResponsesProvider.mode === "stalled") {
      const signal = ctx.signal;
      if (signal === undefined) throw new Error("Expected an upstream abort signal");
      await new Promise<void>((_resolve, reject) => {
        const abort = (): void => {
          const error = new Error("WebSocket closed");
          error.name = "AbortError";
          reject(error);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }
    yield `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_ws_quota",
        status: "completed",
        output: [],
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
      },
    })}\n\n`;
  }
}

beforeAll(() => {
  providerRegistry.registerProvider("ws-quota-responses", () => new QuotaResponsesProvider());
});

beforeEach(() => {
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  mkdirSync(join(root, "models"), { recursive: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  writeFileSync(
    join(root, "models", "quota-model.json"),
    JSON.stringify({
      logical_name: "quota-model",
      model_routings: [{ provider: "definitely-not-registered", model: "upstream" }],
    }),
  );
  writeFileSync(
    join(root, "providers", "ws-quota-responses.json"),
    JSON.stringify({
      name: "ws-quota-responses",
      api_keys: { env_var_patterns: [], default_value: "public" },
      endpoints: {
        base_url: "http://127.0.0.1:9999",
        completions: "/responses",
        streaming: "/responses",
        compatible_format: "responses",
      },
      authentication: { type: "none" },
    }),
  );
  writeFileSync(
    join(root, "models", "ws-stream-model.json"),
    JSON.stringify({
      logical_name: "ws-stream-model",
      model_routings: [
        {
          provider: "ws-quota-responses",
          model: "upstream",
          wire_protocol: "responses",
          auth_mode: "public",
        },
      ],
    }),
  );
  QuotaResponsesProvider.mode = "normal";
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, "storage"));
  resetRequestLogForTests();
  resetLimitStoreForTests();
  eventSink._resetForTests();

  const user = createUser({ email: "ws-quota@example.com", password: "correct-horse" });
  writeSignupSettings({ multiUserEnabled: true });
  setUserEntitlements(user.id, [
    { resourceType: "model", resourceId: "quota-model", allowed: true },
    { resourceType: "model", resourceId: "ws-stream-model", allowed: true },
  ]);
  principal = {
    id: user.id,
    userId: user.id,
    apiKeyId: undefined,
    email: user.email,
    role: "user",
    isOwner: false,
    scopes: ["inference"],
    authMethod: "api-key",
    ownerBypass: false,
    completionLoggingEnabled: false,
  };
});

afterEach(() => {
  for (const socket of sockets.splice(0)) onWsClose(socket);
  providerRegistry.unregisterProvider("ws-close-provider");
  resetKeyState("ws-close-provider");
  delete process.env.WS_CLOSE_API_KEY;
  QuotaResponsesProvider.mode = "normal";
  resetRequestLogForTests();
  resetLimitStoreForTests();
  eventSink._resetForTests();
  closeOperationalDbForTests();
  setPrimaryConfigDirForTests(undefined);
  setStorageRootForTests(undefined);
});

afterAll(() => {
  providerRegistry.unregisterProvider("ws-quota-responses");
  rmWithRetry(root, { recursive: true, force: true });
});

describe("Responses WebSocket limits", () => {
  test("response.create cannot bypass a daily request limit", async () => {
    setUserLimits(principal.userId!, limits({ requestsPerDay: 0 }));
    const { ws, sent } = fakeSocket(principal);

    onWsMessage(ws, JSON.stringify(responseCreate()));

    await waitFor(() => sent.length === 1);
    expect(sent[0]).toMatchObject({
      type: "error",
      error: { type: "rate_limit_exceeded", limit_type: "requests_per_day" },
    });
    expect(requestLogCount()).toBe(0);
  });

  test("an allowed WS request reserves and finalizes once, so the next request sees the exhausted quota", async () => {
    setUserLimits(principal.userId!, limits({ requestsPerDay: 1, concurrentRequests: 1 }));
    const { ws, sent } = fakeSocket(principal);

    onWsMessage(ws, JSON.stringify(responseCreate()));
    await waitFor(() => sent.length === 1);
    // The nonexistent provider fails after reservation; request-log still
    // finalizes the same keyed reservation exactly once.
    expect(sent[0]?.["type"]).toBe("error");
    expect(activeRequestCountForUser(principal.userId!)).toBe(0);
    expect(requestLogCount()).toBe(1);

    onWsMessage(ws, JSON.stringify(responseCreate()));
    await waitFor(() => sent.length === 2);
    expect(sent[1]).toMatchObject({
      type: "error",
      error: { type: "rate_limit_exceeded", limit_type: "requests_per_day" },
    });
    expect(requestLogCount()).toBe(1);

    const row = getOperationalDb()
      .query(
        `SELECT request_count, token_count, cost_usd FROM usage_buckets
       WHERE user_id = $user_id AND bucket_type = 'day'`,
      )
      .get({ $user_id: principal.userId! }) as {
      request_count: number;
      token_count: number;
      cost_usd: number;
    };
    expect(row.request_count).toBe(1);
    expect(row.token_count).toBe(0);
    expect(row.cost_usd).toBe(0);
  });

  test("a socket send failure still finalizes a successful upstream reservation", async () => {
    setUserLimits(principal.userId!, limits({ requestsPerDay: 2, concurrentRequests: 1 }));
    writeFileSync(
      join(root, "providers", "ws-close-provider.json"),
      JSON.stringify({
        name: "ws-close-provider",
        display_name: "WS close fixture",
        enabled: true,
        api_keys: { env_var_patterns: ["WS_CLOSE_API_KEY"] },
        endpoints: {
          base_url: "http://127.0.0.1:1/v1",
          responses: "/responses",
          completions: "/chat/completions",
          compatible_format: "responses",
        },
        authentication: {
          type: "bearer",
          header_name: "Authorization",
          header_format: "Bearer {api_key}",
        },
      }),
    );
    writeFileSync(
      join(root, "models", "quota-model.json"),
      JSON.stringify({
        logical_name: "quota-model",
        model_routings: [
          { provider: "ws-close-provider", model: "upstream", wire_protocol: "responses" },
        ],
      }),
    );
    process.env.WS_CLOSE_API_KEY = "ws-close-test-key";
    providerRegistry.registerProvider("ws-close-provider", () => new SuccessfulResponsesProvider());

    const ws = {
      data: { request: new Request("http://localhost/v1/responses"), principal },
      send() {
        throw new Error("socket closed");
      },
      close() {},
    } as unknown as ServerWebSocket<WsData>;
    sockets.push(ws);
    onWsOpen(ws);

    onWsMessage(ws, JSON.stringify(responseCreate()));
    await waitFor(() => activeRequestCountForUser(principal.userId!) === 0);
    expect(requestLogCount()).toBe(1);
  });

  test("a send failure preserves completed usage and repeated close does not commit twice", async () => {
    setUserLimits(principal.userId!, limits({ requestsPerDay: 1, concurrentRequests: 1 }));
    QuotaResponsesProvider.mode = "completed-only";
    const { ws } = fakeSocket(principal, true);

    onWsMessage(ws, JSON.stringify(streamResponseCreate()));
    await waitFor(() => recentRequestLogs()[0]?.state === "completed");

    expect(recentRequestLogs()).toHaveLength(1);
    expect(recentRequestLogs()[0]).toMatchObject({
      responseStatus: 499,
      errorType: "ClientAbort",
      totalTokens: 5,
    });
    onWsClose(ws);
    onWsClose(ws);
    expect(requestLogCount()).toBe(1);
    expect(dailyUsage().request_count).toBe(1);
    expect(dailyUsage().token_count).toBe(5);
  });

  test("closing a stalled stream releases concurrency and cannot settle it again", async () => {
    setUserLimits(principal.userId!, limits({ requestsPerDay: 2, concurrentRequests: 1 }));
    QuotaResponsesProvider.mode = "stalled";
    const first = fakeSocket(principal);

    onWsMessage(first.ws, JSON.stringify(streamResponseCreate()));
    await waitFor(() => activeRequestCountForUser(principal.userId!) === 1);

    onWsClose(first.ws);
    onWsClose(first.ws);
    // Let the aborted upstream reach its own finally block before checking
    // that close plus finalization produced only one terminal trace event.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(activeRequestCountForUser(principal.userId!)).toBe(0);
    expect(recentRequestLogs()).toHaveLength(1);
    expect(recentRequestLogs()[0]).toMatchObject({
      responseStatus: 499,
      errorType: "ClientAbort",
    });
    const closedTrace = eventSink.get(recentRequestLogs()[0]!.requestId);
    expect(closedTrace?.finished).toBe(true);
    expect(closedTrace?.events.filter((event) => event.type === "request.finished")).toHaveLength(
      1,
    );

    QuotaResponsesProvider.mode = "normal";
    const second = fakeSocket(principal);
    onWsMessage(second.ws, JSON.stringify(streamResponseCreate()));
    await waitFor(
      () => recentRequestLogs().length === 2 && activeRequestCountForUser(principal.userId!) === 0,
    );

    expect(second.sent.some((message) => message["type"] === "response.completed")).toBe(true);
    expect(second.sent.some((message) => message["type"] === "error")).toBe(false);
    expect(recentRequestLogs()).toHaveLength(2);
    expect(dailyUsage().request_count).toBe(2);
    expect(dailyUsage().token_count).toBe(5);
  });
});

class SuccessfulResponsesProvider implements BaseProvider {
  readonly providerName = "ws-close-provider";
  readonly config = {} as BaseProvider["config"];
  readonly wireProtocol = "responses" as const;

  async *streamResponses(): AsyncGenerator<string, void, unknown> {
    yield `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "unobserved" })}\n\n`;
  }
}

function responseCreate(): Record<string, unknown> {
  return { type: "response.create", model: "quota-model", input: "hello" };
}

function streamResponseCreate(): Record<string, unknown> {
  return { type: "response.create", model: "ws-stream-model", input: "hello" };
}

function dailyUsage(): { request_count: number; token_count: number; cost_usd: number } {
  return getOperationalDb()
    .query(
      `SELECT request_count, token_count, cost_usd FROM usage_buckets
     WHERE user_id = $user_id AND bucket_type = 'day'`,
    )
    .get({ $user_id: principal.userId! }) as {
    request_count: number;
    token_count: number;
    cost_usd: number;
  };
}

function limits(
  overrides: Partial<{
    requestsPerMinute: number;
    requestsPerDay: number;
    tokensPerDay: number;
    costUsdPerDay: number;
    concurrentRequests: number;
  }>,
) {
  return {
    requestsPerMinute: undefined,
    requestsPerDay: undefined,
    tokensPerDay: undefined,
    costUsdPerDay: undefined,
    concurrentRequests: undefined,
    ...overrides,
  };
}

function fakeSocket(
  p: Principal,
  failSends = false,
): {
  ws: ServerWebSocket<WsData>;
  sent: Array<Record<string, unknown>>;
} {
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    data: { request: new Request("http://localhost/v1/responses"), principal: p },
    send(raw: string) {
      if (failSends) throw new Error("socket closed");
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close() {},
  } as unknown as ServerWebSocket<WsData>;
  sockets.push(ws);
  onWsOpen(ws);
  return { ws, sent };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for WebSocket response");
}
