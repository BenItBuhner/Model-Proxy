import { rmWithRetry } from "./support.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { createApp } from "../src/server/app.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import type {
  AnthropicCallArgs,
  BaseProvider,
  OpenAICallArgs,
  ProviderCallContext,
} from "../src/providers/base.ts";
import type { ProviderConfig } from "@model-proxy/contracts/schemas/provider.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";

const root = mkdtempSync(join(tmpdir(), "mp-served-route-"));
const originalClientKey = process.env.CLIENT_API_KEY;
const PROVIDERS = ["sr-primary-down", "sr-fallback-ok", "sr-gated-ok"];
const calls: string[] = [];

const chunk = (text: string) =>
  `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: text } }] })}\n\n`;

class Fake implements BaseProvider {
  readonly wireProtocol = "openai" as const;
  readonly config = {} as ProviderConfig;
  constructor(readonly providerName: string) {}
  async callOpenAI(
    args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    calls.push(`${this.providerName}:call`);
    if (this.providerName === "sr-primary-down")
      throw new ProviderAPIError("primary down", 503, { body: "down" });
    return {
      id: "x",
      object: "chat.completion",
      model: args.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `from ${this.providerName}` },
          finish_reason: "stop",
        },
      ],
    };
  }
  async *streamOpenAI(
    _args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    calls.push(`${this.providerName}:stream`);
    if (this.providerName === "sr-primary-down")
      throw new ProviderAPIError("primary down", 503, { body: "down" });
    yield chunk(`from ${this.providerName}`);
    yield "data: [DONE]\n\n";
  }
  async callAnthropic(
    _a: AnthropicCallArgs,
    _c: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("not implemented");
  }
}

function writeModel(name: string, body: Record<string, unknown>): void {
  writeFileSync(
    join(root, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 0,
      ...body,
    }),
  );
}

describe("served-route headers name the upstream that actually answered", () => {
  const app = createApp();
  const headers = (extra: Record<string, string> = {}) => ({
    authorization: "Bearer served-route-test-key",
    "content-type": "application/json",
    ...extra,
  });

  beforeAll(() => {
    process.env.CLIENT_API_KEY = "served-route-test-key";
    setStorageRootForTests(join(root, ".storage"));
    closeOperationalDbForTests();
    mkdirSync(join(root, "models"), { recursive: true });
    mkdirSync(join(root, "providers"), { recursive: true });
    for (const p of PROVIDERS) {
      writeFileSync(
        join(root, "providers", `${p}.json`),
        JSON.stringify({
          name: p,
          api_keys: { env_var_patterns: [], default_value: "public" },
          endpoints: {
            base_url: "http://127.0.0.1:9",
            completions: "/chat/completions",
            streaming: "/chat/completions",
            compatible_format: "openai",
          },
          authentication: { type: "none" },
        }),
      );
      providerRegistry.registerProvider(p, () => new Fake(p));
    }
    writeModel("sr-fallback-target", {
      context_window: 2048,
      model_routings: [
        {
          provider: "sr-fallback-ok",
          model: "fallback-backend",
          wire_protocol: "openai",
          auth_mode: "public",
        },
      ],
    });
    writeModel("sr-chain", {
      context_window: 1000000,
      model_routings: [
        {
          provider: "sr-primary-down",
          model: "primary-backend",
          wire_protocol: "openai",
          auth_mode: "public",
          context_window: 1000000,
        },
      ],
      fallback_model_routings: ["sr-fallback-target"],
    });
    writeModel("sr-gated", {
      model_routings: [
        {
          provider: "sr-gated-ok",
          model: "gated-backend",
          wire_protocol: "openai",
          auth_mode: "public",
          require_client_user_agent: "^codex_cli",
        },
        {
          provider: "sr-fallback-ok",
          model: "open-backend",
          wire_protocol: "openai",
          auth_mode: "public",
        },
      ],
    });
    setPrimaryConfigDirForTests(root);
    providerConfigLoader.clearCache();
  });

  afterAll(() => {
    setPrimaryConfigDirForTests(undefined);
    for (const p of PROVIDERS) {
      providerRegistry.unregisterProvider(p);
      resetKeyState(p);
    }
    providerConfigLoader.clearCache();
    closeOperationalDbForTests();
    setStorageRootForTests(undefined);
    rmWithRetry(root, { recursive: true, force: true });
    if (originalClientKey === undefined) delete process.env.CLIENT_API_KEY;
    else process.env.CLIENT_API_KEY = originalClientKey;
  });

  test("streaming: header names the fallback that served, not the planned primary", async () => {
    calls.length = 0;
    const res = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        model: "sr-chain",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-model-proxy-context-route")).toBe(
      "sr-fallback-target:sr-fallback-ok/fallback-backend",
    );
    expect(res.headers.get("x-model-proxy-context-window")).toBe("2048");
    expect(res.headers.get("x-model-proxy-route-fallback")).toBe("1");
    const body = await res.text();
    expect(body).toContain(
      ": model-proxy-route sr-fallback-target:sr-fallback-ok/fallback-backend",
    );
    expect(body).toContain("from sr-fallback-ok");
    expect(calls).toEqual(["sr-primary-down:stream", "sr-fallback-ok:stream"]);
  });

  test("non-stream: header names the fallback that served", async () => {
    const res = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "sr-chain", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-model-proxy-context-route")).toBe(
      "sr-fallback-target:sr-fallback-ok/fallback-backend",
    );
    expect(res.headers.get("x-model-proxy-route-fallback")).toBe("1");
  });

  test("client-gated route is skipped for other clients and used for matching user agents", async () => {
    calls.length = 0;
    const plain = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: headers({ "user-agent": "python-requests/2.32" }),
      body: JSON.stringify({
        model: "sr-gated",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(plain.headers.get("x-model-proxy-context-route")).toBe(
      "sr-gated:sr-fallback-ok/open-backend",
    );
    expect(plain.headers.get("x-model-proxy-route-fallback")).toBe("0");
    await plain.text();
    const oc = await app.request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: headers({ "user-agent": "codex_cli_rs/0.101.0" }),
      body: JSON.stringify({
        model: "sr-gated",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(oc.headers.get("x-model-proxy-context-route")).toBe(
      "sr-gated:sr-gated-ok/gated-backend",
    );
    await oc.text();
    expect(calls).toEqual(["sr-fallback-ok:stream", "sr-gated-ok:stream"]);
  });
});
