import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { modelConfigLoader } from "../src/config/model-loader.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { createApp } from "../src/server/app.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-responses-key-rotation-${process.pid}-${Date.now()}`);
let upstream: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  rmWithRetry(root, { recursive: true, force: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, ".storage"));
  closeOperationalDbForTests();
  resetKeyState();
  process.env.CLIENT_API_KEY = "routing-client-key";
  process.env.RESPONSES_FAKE_API_KEY_1 = "expired-key";
  process.env.RESPONSES_FAKE_API_KEY_2 = "working-key";
});

afterEach(() => {
  upstream?.stop(true);
  upstream = undefined;
  delete process.env.CLIENT_API_KEY;
  delete process.env.RESPONSES_FAKE_API_KEY_1;
  delete process.env.RESPONSES_FAKE_API_KEY_2;
  resetKeyState();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  setPrimaryConfigDirForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

describe("Responses API environment key rotation", () => {
  test("rotates ordinary provider API keys and preserves Responses request fields", async () => {
    const seen: Array<{
      authorization: string | null;
      body: Record<string, unknown>;
    }> = [];
    upstream = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        const authorization = request.headers.get("authorization");
        seen.push({ authorization, body });
        if (authorization === "Bearer expired-key") {
          return Response.json(
            { error: { message: "key quota reached" } },
            { status: 429 },
          );
        }
        return Response.json({
          id: "resp_generic",
          object: "response",
          status: "completed",
          model: body["model"],
          output: [
            {
              id: "msg_1",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "second key succeeded" }],
            },
          ],
        });
      },
    });

    writeFileSync(
      join(root, "providers", "responses-fake.json"),
      JSON.stringify({
        name: "responses-fake",
        type: "openai-compat",
        api_keys: {
          env_var_patterns: [
            "RESPONSES_FAKE_API_KEY",
            "RESPONSES_FAKE_API_KEY_{INDEX}",
          ],
        },
        endpoints: {
          base_url: `http://127.0.0.1:${upstream.port}`,
          completions: "/responses",
          responses: "/responses",
          responses_streaming: "/responses",
          compatible_format: "responses",
        },
        authentication: {
          type: "bearer",
          header_name: "Authorization",
          header_format: "Bearer {api_key}",
        },
        rate_limiting: { enabled: false, cooldown_seconds: 1 },
        error_handling: {
          "429": { action: "model_key_failure" },
        },
      }),
    );
    writeFileSync(
      join(root, "models", "responses-test.json"),
      JSON.stringify({
        logical_name: "responses-test",
        timeout_seconds: 5,
        default_cooldown_seconds: 1,
        model_routings: [
          {
            provider: "responses-fake",
            model: "generic-responses-model",
            wire_protocol: "responses",
            base_url: `http://127.0.0.1:${upstream.port}`,
          },
        ],
        fallback_model_routings: [],
      }),
    );
    providerConfigLoader.clearCache();
    modelConfigLoader.clearCache();

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer routing-client-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "responses-test",
        input: "hello",
        store: false,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      object: "response",
      status: "completed",
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ authorization: "Bearer expired-key" });
    expect(seen[1]).toMatchObject({ authorization: "Bearer working-key" });
    expect(seen[1]?.body).toMatchObject({
      model: "generic-responses-model",
      store: false,
    });
  });
});
