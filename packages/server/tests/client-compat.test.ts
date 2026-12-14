import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { modelConfigLoader } from "../src/config/model-loader.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import {
  PROXY_COMPACTION_PREFIX,
  decodeProxyCompaction,
  encodeProxyCompaction,
} from "../src/format/compaction.ts";
import { anthropicToOpenaiRequest } from "../src/format/converters.ts";
import { responsesRequestToChat } from "../src/format/responses.ts";
import { resetKeyState } from "../src/providers/api-key-manager.ts";
import { resetPoolStateForTests } from "../src/accounts/pool.ts";
import { createApp } from "../src/server/app.ts";
import { createAccount } from "../src/storage/account-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-client-compat-${process.pid}-${Date.now()}`);
const KEY = "client-compat-key";
let upstream: ReturnType<typeof Bun.serve> | undefined;

interface Seen {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

beforeEach(() => {
  rmWithRetry(root, { recursive: true, force: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, ".storage"));
  closeOperationalDbForTests();
  resetKeyState();
  resetPoolStateForTests();
  process.env.CLIENT_API_KEY = KEY;
});

afterEach(() => {
  upstream?.stop(true);
  upstream = undefined;
  delete process.env.CLIENT_API_KEY;
  resetKeyState();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  setPrimaryConfigDirForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

function provider(name: string, port: number, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(root, "providers", `${name}.json`),
    JSON.stringify({
      name,
      api_keys: { env_var_patterns: [], default_value: "upstream-key" },
      endpoints: {
        base_url: `http://127.0.0.1:${port}/v1`,
        completions: "/chat/completions",
        streaming: "/chat/completions",
        responses: "/responses",
        responses_streaming: "/responses",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
      request_config: { timeout_seconds: 5, max_retries: 0, retry_on_status: [] },
      rate_limiting: { enabled: false, cooldown_seconds: 1 },
      model_discovery: false,
      ...extra,
    }),
  );
}

function model(name: string, routing: Record<string, unknown>): void {
  writeFileSync(
    join(root, "models", `${name}.json`),
    JSON.stringify({
      logical_name: name,
      timeout_seconds: 5,
      model_routings: [routing],
      fallback_model_routings: [],
    }),
  );
  providerConfigLoader.clearCache();
  modelConfigLoader.clearCache();
}

function serve(handler: (seen: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const entry = {
        path: new URL(request.url).pathname,
        headers,
        body: (await request.json()) as Record<string, unknown>,
      };
      seen.push(entry);
      return handler(entry);
    },
  });
  return seen;
}

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(
    events.map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function chatStream(text: string): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return new Response(
    chunk({ role: "assistant", content: text }) + chunk({}, "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function chatJson(text: string): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return await createApp().request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function sseEvents(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data) as Record<string, unknown>);
}

const codexHistory = [
  { type: "message", role: "user", content: [{ type: "input_text", text: "fix the build" }] },
  { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAA-opaque" },
  {
    type: "function_call",
    call_id: "call_1",
    name: "shell",
    arguments: '{"cmd":"bun run build"}',
  },
  { type: "function_call_output", call_id: "call_1", output: "error TS2304" },
];

describe("Codex remote compaction v2 on a translated (chat) route", () => {
  test("a compaction_trigger turn is answered with one proxy compaction item", async () => {
    const seen = serve(() => chatStream("Goal: fix the build. Next: fix TS2304."));
    provider("chatty", upstream!.port!);
    model("chat-model", { provider: "chatty", model: "m", wire_protocol: "openai" });

    const res = await post(
      "/v1/responses",
      {
        model: "chat-model",
        stream: true,
        input: [...codexHistory, { type: "compaction_trigger" }],
        tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
        text: { format: { type: "json_schema", name: "x", schema: { type: "object" } } },
      },
      { "user-agent": "codex_cli_rs/0.177.3", "x-codex-beta-features": "remote_compaction_v2" },
    );
    expect(res.status).toBe(200);
    const events = sseEvents(await res.text());
    const types = events.map((e) => e["type"]);
    expect(types).not.toContain("response.output_text.delta");
    const done = events.find((e) => e["type"] === "response.output_item.done");
    const item = done?.["item"] as Record<string, unknown>;
    expect(item["type"]).toBe("compaction");
    expect(String(item["encrypted_content"])).toStartWith(PROXY_COMPACTION_PREFIX);
    expect(decodeProxyCompaction(item["encrypted_content"])).toBe(
      "Goal: fix the build. Next: fix TS2304.",
    );
    expect(types.at(-1)).toBe("response.completed");

    // Upstream got a clean summarization turn: no raw item JSON, no tools.
    const body = seen[0]!.body;
    const messages = body["messages"] as Array<Record<string, unknown>>;
    const flat = JSON.stringify(messages);
    expect(flat).not.toContain("compaction_trigger");
    expect(flat).not.toContain("gAAAA-opaque");
    expect(String(messages.at(-1)!["content"])).toContain("Context checkpoint");
    expect(body["tool_choice"]).toBe("none");
    expect(body["response_format"]).toBeUndefined();
  });

  test("a later turn carrying the proxy compaction sees the summary as text", async () => {
    const seen = serve(() => chatJson("continuing"));
    provider("chatty", upstream!.port!);
    model("chat-model", { provider: "chatty", model: "m", wire_protocol: "openai" });

    const res = await post("/v1/responses", {
      model: "chat-model",
      input: [
        { type: "compaction", encrypted_content: encodeProxyCompaction("SUMMARY-123") },
        { type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] },
      ],
    });
    expect(res.status).toBe(200);
    const messages = seen[0]!.body["messages"] as Array<Record<string, unknown>>;
    expect(String(messages[0]!["content"])).toContain("SUMMARY-123");
    expect(JSON.stringify(messages)).not.toContain(PROXY_COMPACTION_PREFIX);
  });

  test("/v1/responses/compact returns retained user turns plus the compaction item", async () => {
    serve(() => chatJson("compact summary"));
    provider("chatty", upstream!.port!);
    model("chat-model", { provider: "chatty", model: "m", wire_protocol: "openai" });

    const res = await post("/v1/responses/compact", { model: "chat-model", input: codexHistory });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["object"]).toBe("response.compaction");
    const output = body["output"] as Array<Record<string, unknown>>;
    expect(output[0]!["role"]).toBe("user");
    expect(output.at(-1)!["type"]).toBe("compaction");
    expect(decodeProxyCompaction(output.at(-1)!["encrypted_content"])).toBe("compact summary");
  });
});

describe("native Responses route", () => {
  test("server-side compaction passes through, and proxy items are expanded first", async () => {
    const seen = serve(() =>
      sse([
        { type: "response.created", response: { id: "resp_c", status: "in_progress", output: [] } },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "compaction", encrypted_content: "NATIVE-CIPHERTEXT" },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_c",
            status: "completed",
            output: [{ type: "compaction", encrypted_content: "NATIVE-CIPHERTEXT" }],
          },
        },
      ]),
    );
    provider("native", upstream!.port!);
    model("native-model", { provider: "native", model: "gpt-x", wire_protocol: "responses" });

    const res = await post("/v1/responses", {
      model: "native-model",
      stream: true,
      input: [
        { type: "compaction", encrypted_content: encodeProxyCompaction("EARLIER") },
        ...codexHistory,
        { type: "compaction_trigger" },
      ],
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    // Only a whole compaction item and no deltas: still a successful stream.
    expect(text).toContain("NATIVE-CIPHERTEXT");
    expect(text).not.toContain("meaningful content");

    const input = seen[0]!.body["input"] as Array<Record<string, unknown>>;
    expect(input.at(-1)).toEqual({ type: "compaction_trigger" });
    expect(input.some((i) => i["type"] === "reasoning")).toBe(true);
    expect(JSON.stringify(input)).not.toContain(PROXY_COMPACTION_PREFIX);
    expect(JSON.stringify(input[0])).toContain("EARLIER");
  });

  test("Codex freeform tool calls count as output", async () => {
    serve(() =>
      sse([
        { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
        { type: "response.custom_tool_call_input.delta", item_id: "ct", delta: "*** Begin Patch" },
        { type: "response.completed", response: { id: "r", status: "completed", output: [] } },
      ]),
    );
    provider("native", upstream!.port!);
    model("native-model", { provider: "native", model: "gpt-x", wire_protocol: "responses" });
    const res = await post("/v1/responses", { model: "native-model", stream: true, input: "x" });
    expect(await res.text()).toContain("Begin Patch");
  });
});

function codexAccount(): void {
  provider("codex", upstream!.port!, { type: "codex", api_keys: { env_var_patterns: [] } });
  model("codex-model", { provider: "codex", model: "gpt-5.5", wire_protocol: "responses" });
  createAccount({
    provider: "codex",
    kind: "token",
    label: "seat",
    accessToken: "seat-token",
    accountId: "acct_seat",
  });
}

describe("request log", () => {
  test("Responses requests record the route that served them", async () => {
    serve(() => chatJson("ok"));
    provider("chatty", upstream!.port!);
    model("chat-model", { provider: "chatty", model: "m", wire_protocol: "openai" });
    const res = await post("/v1/responses", { model: "chat-model", input: "hi" });
    expect(res.status).toBe(200);
    const logs = await createApp().request("/v1/admin/logs", {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const body = (await logs.json()) as {
      records: Array<{ requestedModel: string; resolvedProvider?: string; resolvedModel?: string }>;
    };
    const record = body.records.find((r) => r.requestedModel === "chat-model");
    expect(record?.resolvedProvider).toBe("chatty");
    expect(record?.resolvedModel).toBe("m");
  });
});

describe("Codex subscription transport", () => {
  test("forwards Codex's own headers and identity, never its credentials", async () => {
    const seen = serve(() =>
      sse([
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { id: "r", status: "completed", output: [] } },
      ]),
    );
    codexAccount();
    const res = await post(
      "/v1/responses",
      { model: "codex-model", stream: true, input: "x" },
      {
        "user-agent": "codex_cli_rs/0.177.3 (Linux)",
        originator: "codex_cli_rs",
        "x-codex-beta-features": "remote_compaction_v2",
        "x-codex-window-id": "thread-1:0",
        "x-openai-subagent": "review",
        session_id: "sess-1",
        "chatgpt-account-id": "client-supplied",
      },
    );
    expect(res.status).toBe(200);
    await res.text();
    const headers = seen[0]!.headers;
    expect(headers["x-codex-beta-features"]).toBe("remote_compaction_v2");
    expect(headers["x-codex-window-id"]).toBe("thread-1:0");
    expect(headers["x-openai-subagent"]).toBe("review");
    expect(headers["session_id"]).toBe("sess-1");
    expect(headers["user-agent"]).toBe("codex_cli_rs/0.177.3 (Linux)");
    expect(headers["chatgpt-account-id"]).toBe("acct_seat");
    expect(headers["authorization"]).toBe("Bearer seat-token");
  });

  test("non-Codex clients get the transport's default identity", async () => {
    const seen = serve(() =>
      sse([
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { id: "r", status: "completed", output: [] } },
      ]),
    );
    codexAccount();
    const res = await post(
      "/v1/responses",
      { model: "codex-model", stream: true, input: "x" },
      { "user-agent": "python-httpx/0.28" },
    );
    await res.text();
    expect(seen[0]!.headers["user-agent"]).toStartWith("codex_cli_rs/");
    expect(seen[0]!.headers["originator"]).toBe("codex_cli_rs");
  });
});

describe("Claude Code compatibility", () => {
  test("count_tokens is answered locally", async () => {
    const res = await post("/v1/messages/count_tokens", {
      model: "anything",
      system: "You are Claude Code.",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "a".repeat(350) },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-model-proxy-token-count")).toBe("estimate");
    const body = (await res.json()) as { input_tokens: number };
    expect(body.input_tokens).toBeGreaterThan(1_600 + 100);
    expect(body.input_tokens).toBeLessThan(2_000);
  });

  test("Anthropic API routes keep Claude Code's betas and full request", async () => {
    const seen = serve(() =>
      Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "hi" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
    );
    writeFileSync(
      join(root, "providers", "anthropic.json"),
      JSON.stringify({
        name: "anthropic",
        type: "anthropic",
        api_keys: { env_var_patterns: [], default_value: "sk-ant-api-test" },
        endpoints: {
          base_url: `http://127.0.0.1:${upstream!.port}/v1`,
          completions: "/messages",
          streaming: "/messages",
          compatible_format: "anthropic",
        },
        authentication: {
          type: "api_key",
          header_name: "x-api-key",
          header_format: "{api_key}",
          additional_headers: { "anthropic-version": "2023-06-01" },
        },
        request_config: { timeout_seconds: 5, max_retries: 0, retry_on_status: [] },
        rate_limiting: { enabled: false, cooldown_seconds: 1 },
        model_discovery: false,
      }),
    );
    model("claude", {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      wire_protocol: "anthropic",
    });

    const res = await post(
      "/v1/messages",
      {
        model: "claude",
        max_tokens: 64,
        metadata: { user_id: "u1" },
        context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "hello" }],
      },
      {
        "user-agent": "claude-cli/2.1.0 (external, cli)",
        "anthropic-beta": [
          "context-management-2025-06-27",
          "oauth-2025-04-20",
          "interleaved-thinking-2025-05-14",
        ].join(","),
      },
    );
    expect(res.status).toBe(200);
    const sent = seen[0]!;
    expect(sent.body["context_management"]).toEqual({
      edits: [{ type: "clear_tool_uses_20250919" }],
    });
    expect(sent.body["metadata"]).toEqual({ user_id: "u1" });
    expect(sent.body["output_config"]).toEqual({ effort: "high" });
    const betas = sent.headers["anthropic-beta"]!.split(",");
    expect(betas).toContain("context-management-2025-06-27");
    expect(betas).toContain("interleaved-thinking-2025-05-14");
    expect(betas).not.toContain("oauth-2025-04-20");
    expect(sent.headers["x-api-key"]).toBe("sk-ant-api-test");
  });
});

describe("Anthropic streaming framing", () => {
  test("each streamed event keeps its event: and data: lines together", async () => {
    serve(
      () =>
        new Response(
          [
            "event: message_start",
            'data: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"x","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}',
            "",
            "event: content_block_start",
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            "",
            "event: content_block_delta",
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
            "",
            "event: message_stop",
            'data: {"type":"message_stop"}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    writeFileSync(
      join(root, "providers", "anthropic.json"),
      JSON.stringify({
        name: "anthropic",
        type: "anthropic",
        api_keys: { env_var_patterns: [], default_value: "sk-ant-api-test" },
        endpoints: {
          base_url: `http://127.0.0.1:${upstream!.port}/v1`,
          completions: "/messages",
          streaming: "/messages",
          compatible_format: "anthropic",
        },
        authentication: { type: "api_key", header_name: "x-api-key", header_format: "{api_key}" },
        request_config: { timeout_seconds: 5, max_retries: 0, retry_on_status: [] },
        rate_limiting: { enabled: false, cooldown_seconds: 1 },
        model_discovery: false,
      }),
    );
    model("claude", {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      wire_protocol: "anthropic",
    });
    const res = await post("/v1/messages", {
      model: "claude",
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const text = await res.text();
    const blocks = text.split("\n\n").filter((b) => b.trim().length > 0 && !b.startsWith(":"));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const block of blocks) {
      const lines = block.split("\n").filter((l) => !l.startsWith(":"));
      expect(lines[0]).toStartWith("event: ");
      expect(lines[1]).toStartWith("data: ");
    }
  });
});

describe("translation of client-specific items", () => {
  test("Codex reasoning text rides along as reasoning_content; ciphertext is dropped", () => {
    const chat = responsesRequestToChat({
      model: "m",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "think" }] },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "r" },
        { type: "reasoning", encrypted_content: "opaque" },
        { type: "agent_message", content: [{ type: "input_text", text: "child done" }] },
      ],
    });
    const messages = chat["messages"] as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(4);
    expect(messages[1]).toMatchObject({ role: "assistant", reasoning_content: "think" });
    expect((messages[1]!["tool_calls"] as unknown[]).length).toBe(1);
    expect(messages[3]).toEqual({ role: "user", content: "child done" });
    expect(JSON.stringify(messages)).not.toContain("opaque");
  });

  test("Claude Code thinking, images and compaction blocks translate cleanly", () => {
    const chat = anthropicToOpenaiRequest({
      model: "m",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "redacted_thinking", data: "zz" },
            { type: "text", text: "ok" },
          ],
        },
        { role: "user", content: [{ type: "compaction", content: "EARLIER SUMMARY" }] },
      ],
    });
    const messages = chat["messages"] as Array<Record<string, unknown>>;
    expect(messages[0]!["content"]).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
    expect(messages[1]).toEqual({ role: "assistant", content: "ok", reasoning_content: "hmm" });
    expect(String(messages[2]!["content"])).toContain("EARLIER SUMMARY");
    expect(JSON.stringify(messages)).not.toContain("signature");
  });
});
