import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import { modelConfigLoader } from "../src/config/model-loader.ts";
import type {
  AnthropicCallArgs,
  BaseProvider,
  OpenAICallArgs,
  ProviderCallContext,
} from "../src/providers/base.ts";
import { OpenAIProvider, rejectedOptionalParams } from "../src/providers/openai-provider.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";
import { providerRegistry } from "../src/providers/registry.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { streamErrorFromChunk, streamErrorStatus } from "../src/providers/stream-error.ts";
import { FallbackRouter } from "../src/routing/fallback.ts";
import type { Principal } from "../src/storage/identity-store.ts";

const tmpRoot = join(tmpdir(), `mp-glm-fixes-${process.pid}-${Date.now()}`);

const ownerPrincipal: Principal = {
  id: "test-owner",
  userId: "test-owner",
  apiKeyId: undefined,
  email: "owner@example.test",
  role: "owner",
  isOwner: true,
  scopes: ["*"],
  authMethod: "no-auth",
  ownerBypass: true,
  completionLoggingEnabled: false,
};

class ScriptedProvider implements BaseProvider {
  readonly wireProtocol = "openai" as const;
  readonly config = {} as BaseProvider["config"];
  static calls: Array<{ provider: string; args: OpenAICallArgs }> = [];
  static scripts: Record<string, Array<string[] | Error>> = {};

  constructor(readonly providerName: string) {}

  async callOpenAI(
    args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    ScriptedProvider.calls.push({ provider: this.providerName, args });
    return {
      id: "x",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    };
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    ScriptedProvider.calls.push({ provider: this.providerName, args });
    const queue = ScriptedProvider.scripts[this.providerName] ?? [];
    const next = queue.shift();
    if (next === undefined) throw new Error(`no script for ${this.providerName}`);
    if (next instanceof Error) throw next;
    for (const chunk of next) yield chunk;
  }

  async callAnthropic(
    _a: AnthropicCallArgs,
    _c: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("not implemented");
  }
}

function writeProvider(name: string): void {
  writeFileSync(
    join(tmpRoot, "providers", `${name}.json`),
    JSON.stringify({
      name,
      display_name: name,
      enabled: true,
      api_keys: { env_var_patterns: ["GLMFIX_API_KEY"] },
      endpoints: {
        base_url: "https://glmfix.local/v1",
        completions: "/chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
    }),
  );
}

function writeModel(name: string, routes: Array<Record<string, unknown>>): void {
  writeFileSync(
    join(tmpRoot, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      default_cooldown_seconds: 0,
      model_routings: routes,
    }),
  );
}

const content = (text: string, id = "c1") =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
const role =
  'data: {"id":"r","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n';
const DONE = "data: [DONE]\n\n";

function router(): FallbackRouter {
  return new FallbackRouter({ principal: ownerPrincipal });
}

async function collectStream(model: string, extra: Record<string, unknown> = {}): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of router().streamWithFallback({
    logicalModel: model,
    requestData: { model, messages: [{ role: "user", content: "hi" }], stream: true, ...extra },
    targetProtocol: "openai",
  })) {
    chunks.push(chunk);
  }
  return chunks.join("");
}

beforeAll(() => {
  mkdirSync(join(tmpRoot, "models"), { recursive: true });
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  setPrimaryConfigDirForTests(tmpRoot);
  providerConfigLoader.clearCache();
  for (const p of ["glmfix-primary", "glmfix-backup"]) {
    writeProvider(p);
    providerRegistry.registerProvider(p, () => new ScriptedProvider(p));
  }
  writeModel("glmfix-chain", [
    { provider: "glmfix-primary", model: "primary-backend", wire_protocol: "openai" },
    { provider: "glmfix-backup", model: "backup-backend", wire_protocol: "openai" },
  ]);
  writeModel("glmfix-single", [
    { provider: "glmfix-primary", model: "primary-backend", wire_protocol: "openai" },
  ]);
  writeModel("glmfix-retry", [
    {
      provider: "glmfix-primary",
      model: "primary-backend",
      wire_protocol: "openai",
      rate_limit_retry: {
        max_retries: 2,
        base_delay_seconds: 0.01,
        max_delay_seconds: 0.02,
        max_total_seconds: 5,
      },
    },
  ]);
  process.env.GLMFIX_API_KEY = "test-key-glmfix";
});

afterAll(() => {
  for (const p of ["glmfix-primary", "glmfix-backup"]) {
    providerRegistry.unregisterProvider(p);
    resetKeyState(p);
  }
  delete process.env.GLMFIX_API_KEY;
  setPrimaryConfigDirForTests(undefined);
  providerConfigLoader.clearCache();
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  ScriptedProvider.calls = [];
  ScriptedProvider.scripts = {};
  for (const p of ["glmfix-primary", "glmfix-backup"]) resetKeyState(p);
  void modelConfigLoader;
});

// ---------------------------------------------------------------- (a)
describe("(a) top-level thinking_budget is forwarded", () => {
  test("OpenAIProvider.buildPayload keeps thinking_budget", () => {
    const provider = new OpenAIProvider("glmfix-primary");
    const payload = provider["buildPayload"]({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      reasoning_effort: "low",
      thinking_budget: 1024,
    });
    expect(payload["thinking_budget"]).toBe(1024);
    expect(payload["reasoning_effort"]).toBe("low");
  });

  test("buildPayload omits thinking_budget when absent", () => {
    const provider = new OpenAIProvider("glmfix-primary");
    const payload = provider["buildPayload"]({ model: "m", messages: [], stream: false });
    expect("thinking_budget" in payload).toBe(false);
  });

  test("router -> executor passes thinking_budget and nested reasoning.max_tokens to the provider", async () => {
    ScriptedProvider.scripts["glmfix-primary"] = [[content("hi"), DONE]];
    await collectStream("glmfix-single", {
      thinking_budget: 2048,
      reasoning_effort: "low",
      reasoning: { max_tokens: 1 },
    });
    const args = ScriptedProvider.calls[0]!.args;
    expect(args["thinking_budget"]).toBe(2048);
    expect(args.reasoning_effort).toBe("low");
    expect(args.reasoning).toEqual({ max_tokens: 1 });
  });
});

// ---------------------------------------------------------------- (c)
describe("(c) error payload inside an HTTP 200 stream", () => {
  test("streamErrorFromChunk classifies 429 / 503 / event:error frames", () => {
    expect(
      streamErrorFromChunk('data: {"error":{"code":429,"message":"Too Many Requests"}}\n\n', "p")
        ?.status,
    ).toBe(429);
    expect(
      streamErrorFromChunk(
        'data: {"error":{"code":"rate_limit_exceeded","message":"slow down"}}\n\n',
        "p",
      )?.status,
    ).toBe(429);
    expect(
      streamErrorFromChunk(
        'data: {"error":{"message":"Service Unavailable","type":"overloaded_error"}}\n\n',
        "p",
      )?.status,
    ).toBe(503);
    expect(
      streamErrorFromChunk('data: {"status":503,"error":"upstream down"}\n\n', "p")?.status,
    ).toBe(503);
    expect(streamErrorFromChunk('event: error\ndata: {"message":"boom"}\n\n', "p")?.status).toBe(
      502,
    );
    expect(streamErrorFromChunk("event: error\ndata: rate limited\n\n", "p")?.status).toBe(429);
    expect(
      streamErrorFromChunk(
        'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        "p",
      )?.status,
    ).toBe(503);
  });

  test("streamErrorFromChunk ignores normal content and nested null errors", () => {
    expect(streamErrorFromChunk(content("hello"), "p")).toBeUndefined();
    expect(streamErrorFromChunk(DONE, "p")).toBeUndefined();
    expect(
      streamErrorFromChunk('data: {"type":"response.created","response":{"error":null}}\n\n', "p"),
    ).toBeUndefined();
    expect(
      streamErrorFromChunk('data: {"id":"x","error":null,"choices":[]}\n\n', "p"),
    ).toBeUndefined();
    expect(streamErrorFromChunk(": keep-alive 1\n\n", "p")).toBeUndefined();
  });

  test("streamErrorStatus falls back to the supplied default", () => {
    expect(streamErrorStatus({ error: { message: "weird" } })).toBe(502);
    expect(streamErrorStatus({ error: { message: "weird" } }, 500)).toBe(500);
  });

  test("pre-content 429 JSON in a 200 stream falls back to the next route", async () => {
    ScriptedProvider.scripts["glmfix-primary"] = [
      [role, 'data: {"error":{"code":429,"message":"Too Many Requests"}}\n\n', DONE],
    ];
    ScriptedProvider.scripts["glmfix-backup"] = [[content("from-backup"), DONE]];
    const out = await collectStream("glmfix-chain");
    expect(out).toContain("from-backup");
    expect(out).not.toContain("Too Many Requests");
    expect(ScriptedProvider.calls.map((c) => c.provider)).toEqual([
      "glmfix-primary",
      "glmfix-backup",
    ]);
  });

  test("pre-content SSE `event: error` (503) falls back to the next route", async () => {
    ScriptedProvider.scripts["glmfix-primary"] = [
      ['event: error\ndata: {"error":{"message":"Service Unavailable","code":503}}\n\n'],
    ];
    ScriptedProvider.scripts["glmfix-backup"] = [[content("rescued"), DONE]];
    const out = await collectStream("glmfix-chain");
    expect(out).toContain("rescued");
    expect(out).not.toContain("Service Unavailable");
  });

  test("in-stream 429 on a rate_limit_retry route retries the same route", async () => {
    ScriptedProvider.scripts["glmfix-primary"] = [
      ['data: {"error":{"code":429,"message":"Too Many Requests"}}\n\n'],
      [content("after-retry"), DONE],
    ];
    const out = await collectStream("glmfix-retry");
    expect(out).toContain("after-retry");
    expect(ScriptedProvider.calls.length).toBe(2);
  });

  test("error after content has been sent passes through unchanged", async () => {
    const errFrame = 'data: {"error":{"code":503,"message":"mid-stream failure"}}\n\n';
    ScriptedProvider.scripts["glmfix-primary"] = [[content("partial"), errFrame, DONE]];
    ScriptedProvider.scripts["glmfix-backup"] = [[content("should-not-run"), DONE]];
    const out = await collectStream("glmfix-chain");
    expect(out).toContain("partial");
    expect(out).toContain("mid-stream failure");
    expect(out).not.toContain("should-not-run");
    expect(ScriptedProvider.calls.length).toBe(1);
  });
});

// ------------------------------------------- (a') upstream rejects `reasoning`
describe("optional reasoning params rejected by upstream (NVIDIA glm-5.3 style 400)", () => {
  let mock: ReturnType<typeof Bun.serve> | undefined;
  const bodies: Array<Record<string, unknown>> = [];

  function startMock(): string {
    bodies.length = 0;
    mock = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body["reasoning"] !== undefined || body["thinking_budget"] !== undefined) {
          return new Response(
            JSON.stringify({
              message: "Validation: Unsupported parameter(s): `reasoning`, `thinking_budget`",
              type: "Bad Request",
              code: 400,
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (body["stream"] === true) {
          return new Response(`${content("streamed-ok")}${DONE}`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({
          id: "x",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "plain-ok" },
              finish_reason: "stop",
            },
          ],
        });
      },
    });
    return mock.url.origin;
  }

  function useMockProvider(origin: string): OpenAIProvider {
    writeFileSync(
      join(tmpRoot, "providers", "glmfix-nim.json"),
      JSON.stringify({
        name: "glmfix-nim",
        display_name: "glmfix-nim",
        enabled: true,
        api_keys: { env_var_patterns: ["GLMFIX_API_KEY"] },
        endpoints: {
          base_url: `${origin}/v1`,
          completions: "/chat/completions",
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
    return new OpenAIProvider("glmfix-nim");
  }

  const ctx = (): ProviderCallContext => ({
    apiKey: "k",
    baseUrlOverride: undefined,
    timeoutSeconds: 10,
    signal: undefined,
  });
  const offArgs = (): OpenAICallArgs => ({
    model: "z-ai/glm-5.3",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "low",
    reasoning: { max_tokens: 1 },
    thinking_budget: 1,
  });

  test("rejectedOptionalParams only matches droppable params named in a 400", () => {
    const payload = { reasoning: { max_tokens: 1 }, reasoning_effort: "low" };
    const nim = new ProviderAPIError("nvidia API error 400", 400, {
      body: "Validation: Unsupported parameter(s): `reasoning`",
    });
    expect(rejectedOptionalParams(nim, payload)).toEqual(["reasoning"]);
    const effortOnly = new ProviderAPIError("x", 400, {
      body: "Unknown parameter: reasoning_effort",
    });
    expect(rejectedOptionalParams(effortOnly, payload)).toEqual([]);
    const other400 = new ProviderAPIError("x", 400, { body: "messages: field required" });
    expect(rejectedOptionalParams(other400, payload)).toEqual([]);
    const not400 = new ProviderAPIError("x", 429, {
      body: "Unsupported parameter(s): `reasoning`",
    });
    expect(rejectedOptionalParams(not400, payload)).toEqual([]);
  });

  test("non-streaming: retries once without reasoning/thinking_budget, keeps reasoning_effort", async () => {
    const provider = useMockProvider(startMock());
    try {
      const res = await provider.callOpenAI(offArgs(), ctx());
      expect(JSON.stringify(res)).toContain("plain-ok");
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!["reasoning"]).toBeUndefined();
      expect(bodies[1]!["thinking_budget"]).toBeUndefined();
      expect(bodies[1]!["reasoning_effort"]).toBe("low");
    } finally {
      mock?.stop(true);
    }
  });

  test("streaming: retries once without reasoning/thinking_budget, keeps reasoning_effort", async () => {
    const provider = useMockProvider(startMock());
    try {
      const chunks: string[] = [];
      for await (const c of provider.streamOpenAI({ ...offArgs(), stream: true }, ctx()))
        chunks.push(c);
      expect(chunks.join("")).toContain("streamed-ok");
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!["reasoning"]).toBeUndefined();
      expect(bodies[1]!["reasoning_effort"]).toBe("low");
      expect(bodies[0]!["thinking_budget"]).toBe(1);
    } finally {
      mock?.stop(true);
    }
  });
});
