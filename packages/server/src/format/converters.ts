/**
 * OpenAI <-> Anthropic format converters.
 *
 * Every edge case (tool call ordering, missing ids, raw argument strings,
 * collapsed content arrays) is covered by dedicated test vectors.
 */

import { isObject } from "../shared/utils.ts";
import {
  asReasoningEffort,
  reasoningEffortFromThinking,
  thinkingFromReasoningEffort,
} from "@model-proxy/contracts/schemas/reasoning.ts";

const TEXT_BLOCK = "text" as const;
const TOOL_USE_BLOCK = "tool_use" as const;
const TOOL_RESULT_BLOCK = "tool_result" as const;

function jsonDumpsCompact(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

export function parseArguments(args: unknown): Record<string, unknown> {
  if (isObject(args)) return args;
  if (args === undefined || args === null || args === "") return {};
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (isObject(parsed)) return parsed;
    } catch {
      // fall through
    }
    return { _raw: args };
  }
  return { value: args };
}

/** An OpenAI `image_url` part (data URL or https) as an Anthropic image block. */
function openaiImageToAnthropic(
  part: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const raw = part["image_url"];
  const url = isObject(raw) ? raw["url"] : raw;
  if (typeof url !== "string" || url.length === 0) return undefined;
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (match !== null) {
    return {
      type: "image",
      source: { type: "base64", media_type: match[1], data: match[2] },
    };
  }
  if (/^https?:\/\//i.test(url)) return { type: "image", source: { type: "url", url } };
  return undefined;
}

function openaiTextBlocks(content: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (content === undefined || content === null) return out;
  if (typeof content === "string") {
    if (content.length > 0) out.push({ type: TEXT_BLOCK, text: content });
    return out;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (isObject(part)) {
        if (part["type"] === TEXT_BLOCK) {
          out.push({ type: TEXT_BLOCK, text: String(part["text"] ?? "") });
        } else if (part["type"] === "image_url" && openaiImageToAnthropic(part) !== undefined) {
          out.push(openaiImageToAnthropic(part) as Record<string, unknown>);
        } else {
          out.push({ type: TEXT_BLOCK, text: jsonDumpsCompact(part) });
        }
      } else if (typeof part === "string") {
        out.push({ type: TEXT_BLOCK, text: part });
      } else if (part !== undefined && part !== null) {
        out.push({ type: TEXT_BLOCK, text: String(part) });
      }
    }
    return out;
  }
  out.push({ type: TEXT_BLOCK, text: String(content) });
  return out;
}

function collapseBlocks(
  blocks: Array<Record<string, unknown>>,
): string | Array<Record<string, unknown>> {
  if (blocks.length === 0) return "";
  if (blocks.every((b) => b["type"] === TEXT_BLOCK)) {
    return blocks.map((b) => String(b["text"] ?? "")).join("");
  }
  return blocks;
}

function normalizeToolResultContent(content: unknown): unknown {
  if (Array.isArray(content)) {
    const normalized: Array<Record<string, unknown>> = [];
    for (const part of content) {
      if (isObject(part) && part["type"] === TEXT_BLOCK) {
        normalized.push({ type: TEXT_BLOCK, text: String(part["text"] ?? "") });
      } else if (typeof part === "string") {
        normalized.push({ type: TEXT_BLOCK, text: part });
      } else if (part !== undefined && part !== null) {
        normalized.push({ type: TEXT_BLOCK, text: String(part) });
      }
    }
    return normalized.length > 0 ? normalized : "";
  }
  return content ?? "";
}

function* iterAnthropicBlocks(content: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isObject(block)) yield block;
    }
  } else if (isObject(content)) {
    yield content;
  } else if (content !== undefined && content !== null && content !== "") {
    yield { type: TEXT_BLOCK, text: String(content) };
  }
}

/** An Anthropic image block as an OpenAI `image_url` content part. */
function anthropicImageToOpenai(
  block: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const source = block["source"];
  if (!isObject(source)) return undefined;
  if (source["type"] === "base64" && typeof source["data"] === "string") {
    const mediaType = typeof source["media_type"] === "string" ? source["media_type"] : "image/png";
    return { type: "image_url", image_url: { url: `data:${mediaType};base64,${source["data"]}` } };
  }
  if (source["type"] === "url" && typeof source["url"] === "string") {
    return { type: "image_url", image_url: { url: source["url"] } };
  }
  return undefined;
}

function anthropicBlockToText(block: Record<string, unknown>): string {
  const btype = block["type"];
  if (btype === TEXT_BLOCK) return String(block["text"] ?? "");
  if (btype === TOOL_RESULT_BLOCK) {
    const inner = block["content"];
    if (Array.isArray(inner)) {
      return inner
        .filter(isObject)
        .map((sub) => anthropicBlockToText(sub))
        .join("");
    }
    if (typeof inner === "string") return inner;
    return String(inner ?? "");
  }
  if (btype === TOOL_USE_BLOCK) {
    const name = String(block["name"] ?? "tool");
    return `[tool_use:${name}]`;
  }
  // Signed thinking only means something to Anthropic; it is carried
  // separately as reasoning_content (or dropped when redacted).
  if (btype === "thinking" || btype === "redacted_thinking") return "";
  // Server-side compaction (context_management) summary from an earlier turn.
  if (btype === "compaction") {
    const content = block["content"];
    return typeof content === "string" && content.length > 0
      ? `Summary of the earlier part of this conversation:\n\n${content}`
      : "";
  }
  if (btype === "image") return "[image omitted]";
  if (btype === "document") {
    const source = block["source"];
    const title = typeof block["title"] === "string" ? `${block["title"]}\n` : "";
    if (isObject(source) && source["type"] === "text" && typeof source["data"] === "string") {
      return `${title}${source["data"]}`;
    }
    if (isObject(source) && source["type"] === "content" && Array.isArray(source["content"])) {
      return title + source["content"].filter(isObject).map(anthropicBlockToText).join("\n");
    }
    return `[document omitted${title.length > 0 ? `: ${title.trim()}` : ""}]`;
  }
  if (btype === "search_result") {
    const content = Array.isArray(block["content"]) ? block["content"] : [];
    return [block["title"], block["source"], ...content.filter(isObject).map(anthropicBlockToText)]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .join("\n");
  }
  return jsonDumpsCompact(block);
}

function splitAnthropicUserContent(content: unknown): {
  content: string | Array<Record<string, unknown>> | undefined;
  toolMessages: Array<Record<string, unknown>>;
} {
  const parts: Array<Record<string, unknown>> = [];
  const toolMessages: Array<Record<string, unknown>> = [];
  let hasImage = false;
  for (const block of iterAnthropicBlocks(content)) {
    const btype = block["type"];
    if (btype === TOOL_RESULT_BLOCK) {
      const inner = block["content"];
      const textual = typeof inner === "string" ? inner : anthropicBlockToText(block);
      toolMessages.push({
        role: "tool",
        tool_call_id: block["tool_use_id"],
        content: textual,
      });
      // Images a tool returned (screenshots) follow as user content: chat
      // tool messages are text-only on most providers.
      if (Array.isArray(inner)) {
        for (const sub of inner.filter(isObject)) {
          const image = sub["type"] === "image" ? anthropicImageToOpenai(sub) : undefined;
          if (image !== undefined) {
            parts.push(image);
            hasImage = true;
          }
        }
      }
      continue;
    }
    if (btype === "image") {
      const image = anthropicImageToOpenai(block);
      if (image !== undefined) {
        parts.push(image);
        hasImage = true;
        continue;
      }
    }
    const text = btype === TEXT_BLOCK ? String(block["text"] ?? "") : anthropicBlockToText(block);
    if (text.length > 0) parts.push({ type: "text", text });
  }
  if (parts.length === 0) return { content: undefined, toolMessages };
  if (!hasImage) {
    return {
      content: parts.map((p) => String(p["text"] ?? "")).join("\n"),
      toolMessages,
    };
  }
  return { content: parts, toolMessages };
}

function splitAnthropicAssistantContent(content: unknown): {
  text: string | undefined;
  reasoning: string | undefined;
  toolCalls: Array<Record<string, unknown>>;
} {
  const textChunks: string[] = [];
  const reasoningChunks: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  for (const block of iterAnthropicBlocks(content)) {
    const btype = block["type"];
    if (btype === TEXT_BLOCK) {
      textChunks.push(String(block["text"] ?? ""));
    } else if (btype === "thinking") {
      if (typeof block["thinking"] === "string") reasoningChunks.push(block["thinking"]);
    } else if (btype === TOOL_USE_BLOCK) {
      const argsStr = jsonDumpsCompact(block["input"] ?? {});
      toolCalls.push({
        id: block["id"] ?? `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: block["name"],
          arguments: argsStr,
        },
      });
    } else {
      textChunks.push(anthropicBlockToText(block));
    }
  }
  const text = textChunks.filter((s) => s.length > 0).join("\n");
  const reasoning = reasoningChunks.filter((s) => s.length > 0).join("\n\n");
  return {
    text: text.length > 0 ? text : undefined,
    reasoning: reasoning.length > 0 ? reasoning : undefined,
    toolCalls,
  };
}

export function anthropicToOpenaiRequest(
  anthropicRequest: Record<string, unknown>,
): Record<string, unknown> {
  const openaiMessages: Array<Record<string, unknown>> = [];
  const system = anthropicRequest["system"];

  if (system !== undefined && system !== null && system !== "") {
    let systemText = "";
    if (typeof system === "string") {
      systemText = system;
    } else if (Array.isArray(system)) {
      systemText = system
        .filter(isObject)
        .map((block) => anthropicBlockToText(block))
        .join("\n");
    }
    if (systemText.length > 0) {
      openaiMessages.push({ role: "system", content: systemText });
    }
  }

  const messages = Array.isArray(anthropicRequest["messages"])
    ? (anthropicRequest["messages"] as unknown[])
    : [];

  for (const rawMsg of messages) {
    if (!isObject(rawMsg)) continue;
    const role = rawMsg["role"];
    const content = rawMsg["content"];

    if (role === "assistant") {
      const { text, reasoning, toolCalls } = splitAnthropicAssistantContent(content);
      if (text === undefined && toolCalls.length === 0) continue;
      const out: Record<string, unknown> = {
        role: "assistant",
        content: text ?? null,
      };
      if (reasoning !== undefined) out["reasoning_content"] = reasoning;
      if (toolCalls.length > 0) out["tool_calls"] = toolCalls;
      openaiMessages.push(out);
    } else if (role === "user") {
      const split = splitAnthropicUserContent(content);
      // Tool outputs MUST come immediately after the assistant tool_calls turn.
      for (const tm of split.toolMessages) openaiMessages.push(tm);
      if (split.content !== undefined) {
        openaiMessages.push({ role: "user", content: split.content });
      }
    } else {
      openaiMessages.push({
        role,
        content: anthropicBlockToText({ type: TEXT_BLOCK, text: content }),
      });
    }
  }

  const openaiRequest: Record<string, unknown> = {
    model: anthropicRequest["model"],
    messages: openaiMessages,
    max_tokens: anthropicRequest["max_tokens"],
  };

  if ("temperature" in anthropicRequest)
    openaiRequest["temperature"] = anthropicRequest["temperature"];
  if ("top_p" in anthropicRequest) openaiRequest["top_p"] = anthropicRequest["top_p"];
  if ("stream" in anthropicRequest) openaiRequest["stream"] = anthropicRequest["stream"];

  const anthropicTools = anthropicRequest["tools"];
  if (Array.isArray(anthropicTools)) {
    const tools: Array<Record<string, unknown>> = [];
    for (const tool of anthropicTools) {
      if (!isObject(tool)) continue;
      tools.push({
        type: "function",
        function: {
          name: tool["name"],
          description: tool["description"],
          parameters: tool["input_schema"] ?? {},
        },
      });
    }
    openaiRequest["tools"] = tools;
  }

  const toolChoice = anthropicRequest["tool_choice"];
  if (isObject(toolChoice) && toolChoice["type"] === "tool") {
    openaiRequest["tool_choice"] = {
      type: "function",
      function: { name: toolChoice["name"] },
    };
  } else if (toolChoice !== undefined) {
    openaiRequest["tool_choice"] = toolChoice;
  }

  const stops = anthropicRequest["stop_sequences"];
  if (Array.isArray(stops) && stops.length > 0) {
    openaiRequest["stop"] = stops.length === 1 ? stops[0] : stops;
  }

  const effort = reasoningEffortFromThinking(anthropicRequest["thinking"]);
  if (effort !== undefined) openaiRequest["reasoning_effort"] = effort;

  return openaiRequest;
}

export function openaiToAnthropicRequest(
  openaiRequest: Record<string, unknown>,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const systemSegments: string[] = [];

  const raw = Array.isArray(openaiRequest["messages"])
    ? (openaiRequest["messages"] as unknown[])
    : [];

  for (const rawMsg of raw) {
    if (!isObject(rawMsg)) continue;
    const role = rawMsg["role"];
    const content = rawMsg["content"];

    if (role === "system" || role === "developer") {
      if (Array.isArray(content)) {
        const joined = content
          .filter(isObject)
          .map((part) => String(part["text"] ?? ""))
          .join("");
        if (joined.length > 0) systemSegments.push(joined);
      } else if (typeof content === "string" && content.length > 0) {
        systemSegments.push(content);
      }
      continue;
    }

    if (role === "tool") {
      const metadata = rawMsg["metadata"];
      const isError = isObject(metadata) && "is_error" in metadata ? metadata["is_error"] : null;
      const block: Record<string, unknown> = {
        type: TOOL_RESULT_BLOCK,
        tool_use_id: rawMsg["tool_call_id"],
        content: normalizeToolResultContent(content),
        is_error: isError,
      };
      messages.push({ role: "user", content: [block] });
      continue;
    }

    const targetRole = role === "assistant" || role === "user" ? role : "user";
    const blocks = openaiTextBlocks(content);

    if (role === "assistant" && Array.isArray(rawMsg["tool_calls"])) {
      for (const call of rawMsg["tool_calls"] as unknown[]) {
        if (!isObject(call)) continue;
        const fn = (call["function"] as Record<string, unknown>) ?? {};
        const parsed = parseArguments(fn["arguments"]);
        blocks.push({
          type: TOOL_USE_BLOCK,
          id: call["id"],
          name: fn["name"],
          input: parsed,
        });
      }
    }

    const normalized = collapseBlocks(blocks);
    messages.push({ role: targetRole, content: normalized });
  }

  const out: Record<string, unknown> = {
    model: openaiRequest["model"],
    messages,
    max_tokens: openaiRequest["max_tokens"] ?? 1024,
  };

  if (systemSegments.length > 0) {
    out["system"] = systemSegments.join("\n\n");
  }
  if ("temperature" in openaiRequest) out["temperature"] = openaiRequest["temperature"];
  if ("top_p" in openaiRequest) out["top_p"] = openaiRequest["top_p"];
  if ("stream" in openaiRequest) out["stream"] = openaiRequest["stream"];

  const stop = openaiRequest["stop"];
  if (Array.isArray(stop)) out["stop_sequences"] = stop;
  else if (typeof stop === "string") out["stop_sequences"] = [stop];

  const openaiTools = openaiRequest["tools"];
  if (Array.isArray(openaiTools)) {
    const tools: Array<Record<string, unknown>> = [];
    for (const tool of openaiTools) {
      if (!isObject(tool)) continue;
      if (tool["type"] === "function") {
        const fn = (tool["function"] as Record<string, unknown>) ?? {};
        tools.push({
          name: fn["name"],
          description: fn["description"] ?? "",
          input_schema: fn["parameters"] ?? {},
        });
      }
    }
    out["tools"] = tools;
  }

  const toolChoice = openaiRequest["tool_choice"];
  if (isObject(toolChoice) && toolChoice["type"] === "function") {
    const fn = (toolChoice["function"] as Record<string, unknown>) ?? {};
    out["tool_choice"] = { type: "tool", name: fn["name"] };
  } else if (toolChoice === "auto") {
    out["tool_choice"] = { type: "auto" };
  } else if (toolChoice === "required") {
    out["tool_choice"] = { type: "any" };
  } else if (toolChoice === "none") {
    // Keep the declarations (a history with tool_use blocks needs them, and
    // the prompt cache stays warm); `none` forbids calling them this turn.
    if (Array.isArray(out["tools"]) && out["tools"].length > 0) {
      out["tool_choice"] = { type: "none" };
    }
  } else if (isObject(toolChoice)) {
    out["tool_choice"] = toolChoice;
  }

  const effort = asReasoningEffort(openaiRequest["reasoning_effort"]);
  if (effort !== undefined) {
    const thinking = thinkingFromReasoningEffort(
      effort,
      typeof openaiRequest["max_tokens"] === "number" ? openaiRequest["max_tokens"] : undefined,
    );
    if (thinking !== undefined) out["thinking"] = thinking;
  }

  return out;
}

export function anthropicToOpenaiResponse(
  anthropicResponse: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const contentBlocks = Array.isArray(anthropicResponse["content"])
    ? (anthropicResponse["content"] as unknown[])
    : [];

  let textContent = "";
  let toolCalls: Array<Record<string, unknown>> | undefined = undefined;

  for (const block of contentBlocks) {
    if (!isObject(block)) continue;
    const btype = block["type"];
    if (btype === TEXT_BLOCK) {
      textContent += String(block["text"] ?? "");
    } else if (btype === TOOL_USE_BLOCK) {
      toolCalls ??= [];
      toolCalls.push({
        id: block["id"],
        type: "function",
        function: {
          name: block["name"],
          arguments: jsonDumpsCompact(block["input"] ?? {}),
        },
      });
    } else if (btype === TOOL_RESULT_BLOCK) {
      textContent += anthropicBlockToText(block);
    }
  }

  const stopReason = anthropicResponse["stop_reason"];
  const finishReasonMap: Record<string, string> = {
    end_turn: "stop",
    max_tokens: "length",
    stop_sequence: "stop",
    tool_use: "tool_calls",
  };
  const finishReason =
    toolCalls !== undefined && toolCalls.length > 0
      ? "tool_calls"
      : typeof stopReason === "string"
        ? (finishReasonMap[stopReason] ?? "stop")
        : "stop";

  const usage = isObject(anthropicResponse["usage"]) ? anthropicResponse["usage"] : {};
  // Anthropic input_tokens excludes cache reads/writes; OpenAI prompt_tokens
  // includes them, so fold cached tokens back in and surface them in
  // prompt_tokens_details for downstream cache accounting.
  const cacheReadTokens = Number(usage["cache_read_input_tokens"] ?? 0);
  const cacheCreationTokens = Number(usage["cache_creation_input_tokens"] ?? 0);
  const inputTokens = Number(usage["input_tokens"] ?? 0) + cacheReadTokens + cacheCreationTokens;
  const outputTokens = Number(usage["output_tokens"] ?? 0);

  const messageContent = toolCalls !== undefined ? null : textContent;

  const message: Record<string, unknown> = {
    role: "assistant",
    content: messageContent,
  };
  if (toolCalls !== undefined) message["tool_calls"] = toolCalls;

  return {
    id:
      typeof anthropicResponse["id"] === "string"
        ? anthropicResponse["id"]
        : `chatcmpl-${Math.floor(Date.now() / 1000)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      ...(cacheReadTokens > 0 ? { prompt_tokens_details: { cached_tokens: cacheReadTokens } } : {}),
      ...(cacheCreationTokens > 0 ? { cache_creation_input_tokens: cacheCreationTokens } : {}),
    },
  };
}

export function openaiToAnthropicResponse(
  openaiResponse: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const choices = Array.isArray(openaiResponse["choices"])
    ? (openaiResponse["choices"] as unknown[])
    : [];
  const choice = isObject(choices[0]) ? (choices[0] as Record<string, unknown>) : {};
  const message = isObject(choice["message"]) ? (choice["message"] as Record<string, unknown>) : {};

  const contentBlocks: Array<Record<string, unknown>> = [];
  const reasoningText =
    typeof message["reasoning_content"] === "string" && message["reasoning_content"].length > 0
      ? message["reasoning_content"]
      : typeof message["reasoning"] === "string" && message["reasoning"].length > 0
        ? message["reasoning"]
        : "";
  if (reasoningText.length > 0) {
    contentBlocks.push({ type: "thinking", thinking: reasoningText });
  }
  const msgContent = message["content"];
  if (typeof msgContent === "string" && msgContent.length > 0) {
    contentBlocks.push({ type: TEXT_BLOCK, text: msgContent });
  } else if (Array.isArray(msgContent)) {
    for (const part of msgContent) {
      if (isObject(part) && part["type"] === TEXT_BLOCK) {
        contentBlocks.push({ type: TEXT_BLOCK, text: String(part["text"] ?? "") });
      } else if (typeof part === "string") {
        contentBlocks.push({ type: TEXT_BLOCK, text: part });
      }
    }
  }

  const toolCalls = Array.isArray(message["tool_calls"])
    ? (message["tool_calls"] as unknown[])
    : [];
  for (const call of toolCalls) {
    if (!isObject(call)) continue;
    const fn = (call["function"] as Record<string, unknown>) ?? {};
    const input = parseArguments(fn["arguments"]);
    contentBlocks.push({
      type: TOOL_USE_BLOCK,
      id: call["id"],
      name: fn["name"],
      input,
    });
  }

  const finishReason = choice["finish_reason"];
  const stopReasonMap: Record<string, string> = {
    stop: "end_turn",
    length: "max_tokens",
    tool_calls: "tool_use",
  };
  const stopReason =
    typeof finishReason === "string" ? (stopReasonMap[finishReason] ?? "end_turn") : "end_turn";

  const usage = isObject(openaiResponse["usage"]) ? openaiResponse["usage"] : {};
  // OpenAI prompt_tokens includes cached tokens; Anthropic input_tokens
  // excludes cache reads, so split them back out.
  const promptDetails = isObject(usage["prompt_tokens_details"])
    ? usage["prompt_tokens_details"]
    : {};
  const cacheReadTokens = Number(
    promptDetails["cached_tokens"] ?? usage["cache_read_input_tokens"] ?? 0,
  );
  const cacheCreationTokens = Number(usage["cache_creation_input_tokens"] ?? 0);
  const inputTokens = Math.max(
    0,
    Number(usage["prompt_tokens"] ?? 0) - cacheReadTokens - cacheCreationTokens,
  );
  const outputTokens = Number(usage["completion_tokens"] ?? 0);

  return {
    id:
      typeof openaiResponse["id"] === "string"
        ? openaiResponse["id"]
        : `msg-${Math.floor(Date.now() / 1000)}`,
    type: "message",
    role: "assistant",
    model,
    content: contentBlocks,
    stop_reason: stopReason,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: cacheCreationTokens,
      cache_read_input_tokens: cacheReadTokens,
    },
  };
}
