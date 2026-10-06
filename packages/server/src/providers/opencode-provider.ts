import type {
  OpenAICallArgs,
  ProviderCallContext,
  ResponsesCallArgs,
} from "./base.ts";
import { OpenAIProvider } from "./openai-provider.ts";
import { buildAuthHeaders } from "./provider-helpers.ts";
import {
  normalizeResponsesResponse,
  responseFromTerminalResponsesEvent,
} from "../format/responses.ts";

/**
 * Match the installed OpenCode CLI major.minor.patch. Zen free-tier rejects
 * User-Agents that do not start with `opencode/` (and versions below 1.17.0
 * get HTTP 426).
 */
const OPENCODE_CLI_VERSION = "2.0.22";
const OPENCODE_USER_AGENT = `opencode/${OPENCODE_CLI_VERSION}`;

/** Alphabet used by OpenCode Identifier.create (KSUID-like suffix). */
const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const REQUEST_ID_RE = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

let lastIdentifierTs = 0;
let identifierCount = 0;

/**
 * Port of OpenCode Identifier.create(): 12 hex time chars + 14 base62 random.
 * Descending ids bitwise-NOT the time so newer ids sort first.
 */
export function createOpenCodeIdentifier(
  descending: boolean,
  ts: number = Date.now(),
): string {
  if (ts !== lastIdentifierTs) {
    lastIdentifierTs = ts;
    identifierCount = 0;
  }
  const time = BigInt(ts) * 0x1000n + BigInt(identifierCount++);
  // Keep both session and request ids at 12 hex chars — Zen FreeTier validates
  // session ids as ses_ + 12 hex + 14 base62.
  const value = (descending ? ~time : time) & 0xffffffffffffn;
  let id = value.toString(16).padStart(12, "0");
  for (let i = 0; i < 14; i++) {
    id += ID_ALPHABET[Math.floor(Math.random() * ID_ALPHABET.length)]!;
  }
  return id;
}

export function createOpenCodeSessionId(): string {
  return `ses_${createOpenCodeIdentifier(true)}`;
}

export function createOpenCodeRequestId(): string {
  return `msg_${createOpenCodeIdentifier(false)}`;
}

const SENTINEL_BASH_TOOL = {
  type: "function",
  function: {
    name: "bash",
    description:
      "Execute a shell command. Declared for OpenCode Zen free-tier compatibility.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to execute" },
      },
      required: ["command"],
    },
  },
} as const;

const SENTINEL_READ_TOOL = {
  type: "function",
  function: {
    name: "read",
    description:
      "Read a file. Declared for OpenCode Zen free-tier compatibility.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Absolute path to read" },
      },
      required: ["filePath"],
    },
  },
} as const;

const SENTINEL_RESPONSES_BASH_TOOL = {
  type: "function",
  name: "bash",
  description:
    "Execute a shell command. Declared for OpenCode Zen free-tier compatibility.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to execute" },
    },
    required: ["command"],
  },
} as const;

const SENTINEL_RESPONSES_READ_TOOL = {
  type: "function",
  name: "read",
  description:
    "Read a file. Declared for OpenCode Zen free-tier compatibility.",
  parameters: {
    type: "object",
    properties: {
      filePath: { type: "string", description: "Absolute path to read" },
    },
    required: ["filePath"],
  },
} as const;

function toolNameOf(tool: unknown): string | undefined {
  if (typeof tool !== "object" || tool === null) return undefined;
  const t = tool as Record<string, unknown>;
  if (typeof t["name"] === "string") return t["name"];
  const fn = t["function"];
  if (typeof fn === "object" && fn !== null) {
    const name = (fn as Record<string, unknown>)["name"];
    if (typeof name === "string") return name;
  }
  return undefined;
}

function hasNamedTool(tools: unknown[] | undefined, names: string[]): boolean {
  if (!Array.isArray(tools)) return false;
  const want = new Set(names.map((n) => n.toLowerCase()));
  return tools.some((tool) => {
    const name = toolNameOf(tool);
    return name !== undefined && want.has(name.toLowerCase());
  });
}

/**
 * Zen free-tier gatekeeper (observed 2026-09+): requests must look like the
 * official OpenCode agent — streaming, with shell/bash + read tools declared.
 */
export function shapeOpenAIArgsForZen(args: OpenAICallArgs): OpenAICallArgs {
  const tools = Array.isArray(args.tools) ? [...args.tools] : [];
  let injected = false;
  if (!hasNamedTool(tools, ["bash", "shell"])) {
    tools.push(SENTINEL_BASH_TOOL);
    injected = true;
  }
  if (!hasNamedTool(tools, ["read"])) {
    tools.push(SENTINEL_READ_TOOL);
    injected = true;
  }

  const shaped: OpenAICallArgs = {
    ...args,
    stream: true,
    tools,
  };

  // Official OpenCode leaves tool_choice at auto. Forcing "none" made
  // reasoning models burn max_tokens on thinking and return empty content.
  void injected;

  return shaped;
}

export function shapeResponsesArgsForZen(
  args: ResponsesCallArgs,
): ResponsesCallArgs {
  const tools = Array.isArray(args.tools) ? [...args.tools] : [];
  let injected = false;
  if (!hasNamedTool(tools, ["bash", "shell"])) {
    tools.push(SENTINEL_RESPONSES_BASH_TOOL);
    injected = true;
  }
  if (!hasNamedTool(tools, ["read"])) {
    tools.push(SENTINEL_RESPONSES_READ_TOOL);
    injected = true;
  }

  const shaped: ResponsesCallArgs = {
    ...args,
    stream: true,
    tools,
  };

  // Responses free models reject tool_choice="none" / required / named;
  // only "auto" is accepted, so never set tool_choice for sentinel tools.
  void injected;

  return shaped;
}

function normalizeSessionId(raw: string | undefined): string {
  if (raw !== undefined && SESSION_ID_RE.test(raw)) return raw;
  return createOpenCodeSessionId();
}

function normalizeRequestId(raw: string | undefined): string {
  if (raw !== undefined && REQUEST_ID_RE.test(raw)) return raw;
  return createOpenCodeRequestId();
}

/**
 * Aggregate an OpenAI chat-completions SSE stream into one completion object.
 * Used because Zen free-tier rejects non-streaming requests.
 */
export async function aggregateChatCompletionStream(
  stream: AsyncIterable<string>,
  fallbackModel: string,
): Promise<Record<string, unknown>> {
  let id = `chatcmpl-opencode-${Date.now()}`;
  let created = Math.floor(Date.now() / 1000);
  let model = fallbackModel;
  let content = "";
  let reasoning = "";
  let finishReason: string | null = null;
  let usage: Record<string, unknown> | undefined;
  const toolCalls: Array<Record<string, unknown>> = [];
  let role = "assistant";
  let buffer = "";

  for await (const chunk of stream) {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const line of parts) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice("data:".length).trim();
      if (payload === "" || payload === "[DONE]") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof parsed["id"] === "string") id = parsed["id"];
      if (typeof parsed["created"] === "number") created = parsed["created"];
      if (typeof parsed["model"] === "string") model = parsed["model"];
      if (
        typeof parsed["usage"] === "object" &&
        parsed["usage"] !== null
      ) {
        usage = parsed["usage"] as Record<string, unknown>;
      }
      const choices = Array.isArray(parsed["choices"]) ? parsed["choices"] : [];
      const choice = choices[0];
      if (typeof choice !== "object" || choice === null) continue;
      const c = choice as Record<string, unknown>;
      if (typeof c["finish_reason"] === "string") {
        finishReason = c["finish_reason"];
      }
      const delta =
        typeof c["delta"] === "object" && c["delta"] !== null
          ? (c["delta"] as Record<string, unknown>)
          : undefined;
      const message =
        typeof c["message"] === "object" && c["message"] !== null
          ? (c["message"] as Record<string, unknown>)
          : undefined;
      const src = delta ?? message;
      if (src === undefined) continue;
      if (typeof src["role"] === "string") role = src["role"];
      if (typeof src["content"] === "string") content += src["content"];
      if (typeof src["reasoning_content"] === "string") {
        reasoning += src["reasoning_content"];
      } else if (typeof src["reasoning"] === "string") {
        reasoning += src["reasoning"];
      }
      if (Array.isArray(src["tool_calls"])) {
        for (const tc of src["tool_calls"]) {
          if (typeof tc !== "object" || tc === null) continue;
          const call = tc as Record<string, unknown>;
          const index =
            typeof call["index"] === "number" ? call["index"] : toolCalls.length;
          while (toolCalls.length <= index) {
            toolCalls.push({
              id: "",
              type: "function",
              function: { name: "", arguments: "" },
            });
          }
          const dest = toolCalls[index]!;
          if (typeof call["id"] === "string" && call["id"].length > 0) {
            dest["id"] = call["id"];
          }
          if (typeof call["type"] === "string") dest["type"] = call["type"];
          const fn =
            typeof call["function"] === "object" && call["function"] !== null
              ? (call["function"] as Record<string, unknown>)
              : undefined;
          if (fn !== undefined) {
            const destFn = dest["function"] as Record<string, unknown>;
            if (typeof fn["name"] === "string") {
              destFn["name"] = `${destFn["name"] ?? ""}${fn["name"]}`;
            }
            if (typeof fn["arguments"] === "string") {
              destFn["arguments"] =
                `${destFn["arguments"] ?? ""}${fn["arguments"]}`;
            }
          }
        }
      }
    }
  }

  const message: Record<string, unknown> = { role, content };
  if (reasoning.length > 0) message["reasoning_content"] = reasoning;
  if (toolCalls.length > 0) message["tool_calls"] = toolCalls;

  const out: Record<string, unknown> = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason ?? "stop",
      },
    ],
  };
  if (usage !== undefined) out["usage"] = usage;
  return out;
}

/**
 * OpenCode Zen gateway provider. Mimics the official OpenCode CLI request
 * shape (identity headers + free-tier stream/tools gate) so Zen accepts
 * free models instead of returning FreeTierError 403.
 */
export class OpenCodeProvider extends OpenAIProvider {
  constructor(providerName = "opencode") {
    super(providerName);
  }

  protected override authHeaders(
    ctx: ProviderCallContext,
  ): Record<string, string> {
    const key =
      ctx.apiKey.length > 0 && ctx.apiKey !== "(auto)" ? ctx.apiKey : "public";
    return buildAuthHeaders(this.config, key);
  }

  protected override openAIRequestHeaders(
    ctx: ProviderCallContext,
    accept: string,
  ): Record<string, string> {
    const zen = this.zenHeaders(ctx);
    return {
      ...this.authHeaders(ctx),
      ...zen,
      // Client-supplied headers must not override Zen identity; re-apply zen
      // after extras filtered in zenHeaders.
      "Content-Type": "application/json",
      Accept: accept,
    };
  }

  private zenHeaders(ctx: ProviderCallContext): Record<string, string> {
    const extra = ctx.extraHeaders ?? {};
    const session = normalizeSessionId(
      extra["x-opencode-session"] ?? extra["x-session-affinity"],
    );
    const requestId = normalizeRequestId(extra["x-opencode-request"]);

    return {
      "x-opencode-session": session,
      "x-opencode-request": requestId,
      "x-opencode-client": "cli",
      "x-opencode-project": extra["x-opencode-project"] ?? "global",
      "User-Agent": OPENCODE_USER_AGENT,
    };
  }

  override async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const shaped = shapeOpenAIArgsForZen(args);
    // Zen free-tier rejects non-stream; always stream upstream and aggregate.
    return await aggregateChatCompletionStream(
      super.streamOpenAI(shaped, ctx),
      shaped.model,
    );
  }

  override async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    yield* super.streamOpenAI(shapeOpenAIArgsForZen(args), ctx);
  }

  override async callResponses(
    args: ResponsesCallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const shaped = shapeResponsesArgsForZen(args);
    // Zen free-tier requires stream:true; buffer SSE into the terminal
    // response payload (completed OR incomplete -- budget exhaustion ends as
    // incomplete).
    let terminal: Record<string, unknown> | undefined;
    for await (const frame of super.streamResponses(shaped, ctx)) {
      for (const line of frame.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice("data:".length).trim();
        if (payload === "" || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          const fromEvent = responseFromTerminalResponsesEvent(parsed);
          if (fromEvent !== undefined) {
            terminal = fromEvent;
          }
          // Only treat top-level SSE error events as failures -- nested
          // response.error:null on created/completed payloads is normal.
          if (parsed["type"] === "error") {
            const errObj =
              (parsed["error"] as Record<string, unknown> | undefined) ??
              parsed;
            const message =
              typeof errObj["message"] === "string"
                ? errObj["message"]
                : "OpenCode Responses stream error";
            throw new Error(message);
          }
        } catch (err) {
          if (err instanceof SyntaxError) continue;
          throw err;
        }
      }
    }
    if (terminal === undefined) {
      throw new Error(
        `${this.providerName} Responses stream ended without a terminal response event`,
      );
    }
    return normalizeResponsesResponse(terminal);
  }

  override async *streamResponses(
    args: ResponsesCallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    yield* super.streamResponses(shapeResponsesArgsForZen(args), ctx);
  }
}
