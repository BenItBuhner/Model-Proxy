import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetPoolStateForTests, unavailability } from "../src/accounts/pool.ts";
import { modelConfigLoader } from "../src/config/model-loader.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { createApp } from "../src/server/app.ts";
import { createAccount } from "../src/storage/account-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-claude-sub-${process.pid}-${Date.now()}`);
let upstream: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  rmWithRetry(root, { recursive: true, force: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, ".storage"));
  closeOperationalDbForTests();
  resetKeyState();
  resetPoolStateForTests();
  process.env.CLIENT_API_KEY = "claude-sub-client-key";
});

afterEach(() => {
  upstream?.stop(true);
  upstream = undefined;
  delete process.env.CLIENT_API_KEY;
  resetKeyState();
  resetPoolStateForTests();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  setPrimaryConfigDirForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

interface Seen {
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function writeConfig(port: number): void {
  writeFileSync(
    join(root, "providers", "claude-subscription.json"),
    JSON.stringify({
      name: "claude-subscription",
      type: "claude-subscription",
      api_keys: { env_var_patterns: [] },
      endpoints: {
        base_url: `http://127.0.0.1:${port}/v1`,
        completions: "/messages",
        streaming: "/messages",
        compatible_format: "anthropic",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      request_config: { timeout_seconds: 5, max_retries: 0, retry_on_status: [] },
      rate_limiting: { enabled: false, cooldown_seconds: 1 },
      model_discovery: false,
      error_handling: { "429": { action: "global_key_failure" } },
    }),
  );
  writeFileSync(
    join(root, "models", "claude-pool.json"),
    JSON.stringify({
      logical_name: "claude-pool",
      timeout_seconds: 5,
      default_cooldown_seconds: 1,
      model_routings: [
        { provider: "claude-subscription", model: "claude-sonnet-5-5", wire_protocol: "anthropic" },
      ],
      fallback_model_routings: [],
    }),
  );
  providerConfigLoader.clearCache();
  modelConfigLoader.clearCache();
}

function claudeCodeRequest(userAgent: string, sessionId: string) {
  return {
    method: "POST",
    headers: {
      authorization: "Bearer claude-sub-client-key",
      "content-type": "application/json",
      "user-agent": userAgent,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
      "x-app": "cli",
      "x-claude-code-session-id": sessionId,
      cookie: "must-not-leak=1",
    },
    body: JSON.stringify({
      model: "claude-pool",
      max_tokens: 64,
      system: [{ type: "text", text: "You are Claude Code." }],
      metadata: { user_id: "user_abc_session_1" },
      messages: [{ role: "user", content: "hello" }],
    }),
  };
}

describe("Claude subscription pool", () => {
  test("serves Claude Code only, passes the request through, and fails over on a usage limit", async () => {
    const seen: Seen[] = [];
    const reset = Math.floor(Date.now() / 1000) + 3600;
    upstream = Bun.serve({
      port: 0,
      async fetch(request) {
        const headers: Record<string, string> = {};
        request.headers.forEach((value, key) => {
          headers[key] = value;
        });
        seen.push({ headers, body: (await request.json()) as Record<string, unknown> });
        if (headers["authorization"] === "Bearer sk-ant-oat01-spent-account") {
          return Response.json(
            { type: "error", error: { type: "rate_limit_error", message: "usage limit" } },
            {
              status: 429,
              headers: {
                "anthropic-ratelimit-unified-status": "rejected",
                "anthropic-ratelimit-unified-5h-status": "rejected",
                "anthropic-ratelimit-unified-5h-reset": String(reset),
              },
            },
          );
        }
        return Response.json(
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: "hi" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 3, output_tokens: 1 },
          },
          {
            headers: {
              "anthropic-ratelimit-unified-status": "allowed",
              "anthropic-ratelimit-unified-5h-utilization": "0.12",
              "anthropic-ratelimit-unified-7d-utilization": "0.30",
            },
          },
        );
      },
    });
    writeConfig(upstream.port!);

    const spent = createAccount({
      provider: "claude-subscription",
      kind: "token",
      accessToken: "sk-ant-oat01-spent-account",
      priority: 1,
      metadata: { family: "claude" },
    });
    const healthy = createAccount({
      provider: "claude-subscription",
      kind: "token",
      accessToken: "sk-ant-oat01-healthy-account",
      metadata: { family: "claude" },
    });
    const app = createApp();

    // Not Claude Code: the pool offers no accounts.
    const refused = await app.request(
      "/v1/messages",
      claudeCodeRequest("python-httpx/0.28", "s-1"),
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(seen).toHaveLength(0);

    const ok = await app.request(
      "/v1/messages",
      claudeCodeRequest("claude-cli/2.1.0 (external, cli)", "s-1"),
    );
    expect(ok.status).toBe(200);
    expect(seen.map((s) => s.headers["authorization"])).toEqual([
      "Bearer sk-ant-oat01-spent-account",
      "Bearer sk-ant-oat01-healthy-account",
    ]);
    const forwarded = seen[1]!;
    expect(forwarded.headers["user-agent"]).toBe("claude-cli/2.1.0 (external, cli)");
    expect(forwarded.headers["x-app"]).toBe("cli");
    expect(forwarded.headers["x-claude-code-session-id"]).toBe("s-1");
    expect(forwarded.headers["anthropic-beta"]).toContain("claude-code-20250219");
    expect(forwarded.headers["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(forwarded.headers["cookie"]).toBeUndefined();
    expect(forwarded.headers["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(forwarded.headers)).not.toContain("claude-sub-client-key");
    expect(forwarded.body).toMatchObject({
      model: "claude-sonnet-5-5",
      metadata: { user_id: "user_abc_session_1" },
      system: [{ type: "text", text: "You are Claude Code." }],
    });

    // The spent account is benched until its window resets.
    const bench = unavailability(spent.id, "claude-sonnet-5-5");
    expect(bench?.until).toBeGreaterThanOrEqual(reset * 1000);
    expect(unavailability(healthy.id, "claude-sonnet-5-5")).toBeUndefined();

    // The next turn goes straight to the healthy account.
    const again = await app.request(
      "/v1/messages",
      claudeCodeRequest("claude-cli/2.1.0 (external, cli)", "s-1"),
    );
    expect(again.status).toBe(200);
    expect(seen).toHaveLength(3);
    expect(seen[2]!.headers["authorization"]).toBe("Bearer sk-ant-oat01-healthy-account");
  });
});
