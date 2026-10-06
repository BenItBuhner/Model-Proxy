import { describe, expect, test } from "bun:test";

import type { ProviderCallContext } from "../src/providers/base.ts";
import {
  OpenCodeProvider,
  aggregateChatCompletionStream,
  createOpenCodeRequestId,
  createOpenCodeSessionId,
  shapeOpenAIArgsForZen,
  shapeResponsesArgsForZen,
} from "../src/providers/opencode-provider.ts";
import { buildAuthHeaders } from "../src/providers/provider-helpers.ts";

describe("OpenCodeProvider", () => {
  test("uses Bearer public when api key is empty", () => {
    const provider = new OpenCodeProvider();
    const ctx: ProviderCallContext = {
      apiKey: "public",
      baseUrlOverride: undefined,
      timeoutSeconds: 60,
      signal: undefined,
    };
    const headers = provider["authHeaders"](ctx);
    expect(headers["Authorization"]).toBe("Bearer public");
  });

  test("buildAuthHeaders with public default matches provider config", () => {
    const provider = new OpenCodeProvider();
    const headers = buildAuthHeaders(provider.config, "public");
    expect(headers["Authorization"]).toBe("Bearer public");
  });

  test("attaches official Zen identity headers", () => {
    const provider = new OpenCodeProvider();
    const ctx: ProviderCallContext = {
      apiKey: "public",
      baseUrlOverride: undefined,
      timeoutSeconds: 60,
      signal: undefined,
      extraHeaders: {
        "x-opencode-session": "ses_abcdef012345ABCDEFGHIJKLMN",
        "x-opencode-request": "msg_012345abcdefNOPQRSTUVWXYZa",
        "x-opencode-client": "model-proxy",
        "User-Agent": "model-proxy/2.0.0",
      },
    };
    const headers = provider["openAIRequestHeaders"](ctx, "application/json");
    expect(headers["Authorization"]).toBe("Bearer public");
    expect(headers["x-opencode-session"]).toBe("ses_abcdef012345ABCDEFGHIJKLMN");
    expect(headers["x-opencode-request"]).toBe("msg_012345abcdefNOPQRSTUVWXYZa");
    // Free-tier identity is always the official CLI, even if the client sent
    // a custom User-Agent / x-opencode-client.
    expect(headers["x-opencode-client"]).toBe("cli");
    expect(headers["x-opencode-project"]).toBe("global");
    expect(headers["User-Agent"]).toBe("opencode/2.0.22");
  });

  test("mints valid ses_/msg_ ids when client omitted them", () => {
    const provider = new OpenCodeProvider();
    const ctx: ProviderCallContext = {
      apiKey: "public",
      baseUrlOverride: undefined,
      timeoutSeconds: 60,
      signal: undefined,
    };
    const headers = provider["openAIRequestHeaders"](ctx, "application/json");
    expect(headers["x-opencode-session"]).toMatch(
      /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    );
    expect(headers["x-opencode-request"]).toMatch(
      /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    );
  });

  test("createOpenCodeSessionId / RequestId match Zen regex", () => {
    expect(createOpenCodeSessionId()).toMatch(
      /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    );
    expect(createOpenCodeRequestId()).toMatch(
      /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    );
  });

  test("shapeOpenAIArgsForZen forces stream and sentinel tools", () => {
    const shaped = shapeOpenAIArgsForZen({
      model: "mimo-v2.5-free",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    });
    expect(shaped.stream).toBe(true);
    expect(shaped.tool_choice).toBeUndefined();
    const names = (shaped.tools ?? []).map((tool) => {
      const t = tool as { function?: { name?: string }; name?: string };
      return t.function?.name ?? t.name;
    });
    expect(names).toContain("bash");
    expect(names).toContain("read");
  });

  test("shapeOpenAIArgsForZen keeps client tools and does not force tool_choice", () => {
    const shaped = shapeOpenAIArgsForZen({
      model: "mimo-v2.5-free",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "shell",
            parameters: { type: "object", properties: {} },
          },
        },
        {
          type: "function",
          function: {
            name: "read",
            parameters: { type: "object", properties: {} },
          },
        },
        {
          type: "function",
          function: {
            name: "my_tool",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    expect(shaped.tool_choice).toBeUndefined();
    expect(shaped.tools?.length).toBe(3);
  });

  test("shapeResponsesArgsForZen injects responses-shaped tools", () => {
    const shaped = shapeResponsesArgsForZen({
      model: "muse-spark-1.3-contributor-free",
      input: "hi",
    });
    expect(shaped.stream).toBe(true);
    const names = (shaped.tools ?? []).map(
      (tool) => (tool as { name?: string }).name,
    );
    expect(names).toContain("bash");
    expect(names).toContain("read");
  });

  test("aggregateChatCompletionStream merges deltas", async () => {
    async function* frames() {
      yield 'data: {"id":"gen-1","object":"chat.completion.chunk","created":1,"model":"mimo-v2.5-free","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"},"finish_reason":null}]}\n\n';
      yield 'data: {"id":"gen-1","object":"chat.completion.chunk","created":1,"model":"mimo-v2.5-free","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n';
      yield "data: [DONE]\n\n";
    }
    const out = await aggregateChatCompletionStream(frames(), "mimo-v2.5-free");
    expect(out["id"]).toBe("gen-1");
    const choice = (out["choices"] as Array<Record<string, unknown>>)[0]!;
    const message = choice["message"] as Record<string, unknown>;
    expect(message["content"]).toBe("Hello");
    expect(choice["finish_reason"]).toBe("stop");
  });
});
