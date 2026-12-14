/**
 * OpenAI Responses API <-> Chat Completions adapter.
 *
 * Translates Codex/OpenAI Responses wire format into the proxy's internal
 * chat-completions pipeline and maps results back to Responses shapes.
 */

import { isObject } from "../shared/utils.ts";
import { forwardedReasoningEffort } from "@model-proxy/contracts/schemas/reasoning.ts";
import { COMPACTION_PROMPT, compactionItemText, hasCompactionTrigger } from "./compaction.ts";

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return String(value);
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function extractTextFromContent(content: unknown): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return asString(content);

  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!isObject(part)) continue;
    const type = asString(part["type"]);
    if (
      type === "text" ||
      type === "input_text" ||
      type === "output_text" ||
      type === "input_text_delta" ||
      type === "output_text_delta"
    ) {
      parts.push(asString(part["text"] ?? part["content"] ?? ""));
      continue;
    }
    if (typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.join("");
}

function contentPartsToChat(content: unknown): string | Array<Record<string, unknown>> | null {
  if (content === undefined || content === null) return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return asString(content);

  const parts: Array<Record<string, unknown>> = [];
  let plain = "";
  let allText = true;

  for (const part of content) {
    if (typeof part === "string") {
      plain += part;
      parts.push({ type: "text", text: part });
      continue;
    }
    if (!isObject(part)) {
      const text = asString(part);
      plain += text;
      parts.push({ type: "text", text });
      continue;
    }

    const type = asString(part["type"]);
    if (type === "text" || type === "input_text" || type === "output_text" || type === "") {
      const text = asString(part["text"] ?? part["content"] ?? "");
      plain += text;
      parts.push({ type: "text", text });
      continue;
    }

    if (type === "image_url" || type === "input_image") {
      allText = false;
      const imageUrl = isObject(part["image_url"])
        ? part["image_url"]
        : { url: asString(part["image_url"] ?? part["url"] ?? "") };
      parts.push({ type: "image_url", image_url: imageUrl });
      continue;
    }

    // Unknown structured part: keep as text dump so nothing is dropped.
    const text = extractTextFromContent(part) || JSON.stringify(part);
    plain += text;
    parts.push({ type: "text", text });
  }

  if (allText) return plain;
  return parts;
}

function normalizeRole(role: unknown): "system" | "user" | "assistant" | "tool" {
  const value = asString(role).toLowerCase();
  if (value === "system" || value === "developer") return "system";
  if (value === "assistant") return "assistant";
  if (value === "tool" || value === "function") return "tool";
  return "user";
}

interface ResponsesToolIdentity {
  name: string;
  namespace?: string;
}

interface ConvertedResponsesTools {
  tools: Record<string, unknown>[];
  identities: Map<string, ResponsesToolIdentity>;
}

const CHAT_TOOL_NAME_MAX_LENGTH = 64;

function toolNameHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function namespacedChatToolName(namespace: string, name: string): string {
  const natural =
    namespace.endsWith("_") || name.startsWith("_")
      ? `${namespace}${name}`
      : `${namespace}__${name}`;
  if (natural.length <= CHAT_TOOL_NAME_MAX_LENGTH) return natural;
  const suffix = `_${toolNameHash(`${namespace}\0${name}`)}`;
  return `${natural.slice(0, CHAT_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

function responseFunctionToChat(
  tool: Record<string, unknown>,
  name: string,
  namespaceDescription?: unknown,
): Record<string, unknown> {
  const fn: Record<string, unknown> = { name };
  const childDescription = tool["description"];
  if (typeof namespaceDescription === "string" && namespaceDescription.length > 0) {
    fn["description"] =
      typeof childDescription === "string" && childDescription.length > 0
        ? `${namespaceDescription}\n\n${childDescription}`
        : namespaceDescription;
  } else if (childDescription !== undefined) {
    fn["description"] = childDescription;
  }
  if (tool["parameters"] !== undefined) fn["parameters"] = tool["parameters"];
  if (tool["strict"] !== undefined) fn["strict"] = tool["strict"];
  return { type: "function", function: fn };
}

/** Convert Responses tools without silently dropping declarations. */
function convertResponsesTools(tools: unknown): ConvertedResponsesTools {
  const converted: Record<string, unknown>[] = [];
  const identities = new Map<string, ResponsesToolIdentity>();
  if (!Array.isArray(tools)) return { tools: converted, identities };

  for (const rawTool of tools) {
    if (!isObject(rawTool)) continue;
    const type = asString(rawTool["type"] || "function");
    if (type === "function") {
      if (isObject(rawTool["function"])) {
        const fn = rawTool["function"];
        const name = asString(fn["name"]);
        if (name.length > 0) identities.set(name, { name });
        converted.push({ type: "function", function: fn });
      } else {
        const name = asString(rawTool["name"]);
        if (name.length === 0) continue;
        identities.set(name, { name });
        converted.push(responseFunctionToChat(rawTool, name));
      }
      continue;
    }

    if (type === "namespace") {
      const namespace = asString(rawTool["name"]);
      const children = Array.isArray(rawTool["tools"]) ? rawTool["tools"] : [];
      for (const rawChild of children) {
        if (!isObject(rawChild) || asString(rawChild["type"] || "function") !== "function")
          continue;
        const childName = asString(rawChild["name"]);
        if (namespace.length === 0 || childName.length === 0) continue;
        const chatName = namespacedChatToolName(namespace, childName);
        const existing = identities.get(chatName);
        if (
          existing !== undefined &&
          (existing.name !== childName || existing.namespace !== namespace)
        ) {
          throw new Error(
            `Responses tools cannot be represented without a name collision: ${chatName}`,
          );
        }
        identities.set(chatName, { namespace, name: childName });
        converted.push(responseFunctionToChat(rawChild, chatName, rawTool["description"]));
      }
      continue;
    }

    // Responses API `custom` tools (and malformed top-level `.name` variants):
    // normalize to chat `function` so Chat Completions never sees
    // `tools[i].name` under a custom type (OpenAI rejects that with
    // tools[i].custom.name required).
    if (type === "custom") {
      const custom = isObject(rawTool["custom"]) ? rawTool["custom"] : rawTool;
      const name = asString(custom["name"] || rawTool["name"]);
      if (name.length === 0) continue;
      identities.set(name, { name });
      const shaped: Record<string, unknown> = { ...custom, name };
      if (shaped["parameters"] === undefined) {
        const params = custom["parameters"] ?? custom["input_schema"] ?? custom["format"];
        if (params !== undefined) shaped["parameters"] = params;
      }
      converted.push(responseFunctionToChat(shaped, name, rawTool["description"]));
      continue;
    }

    // There is no generic Chat representation for provider-hosted built-ins.
    // Keep them intact and let the configured upstream accept or reject them.
    converted.push(rawTool);
  }
  return { tools: converted, identities };
}

function toolIdentityForChatName(
  name: string,
  identities: Map<string, ResponsesToolIdentity>,
): ResponsesToolIdentity {
  return identities.get(name) ?? { name };
}

function responseCallNameToChat(
  item: Record<string, unknown>,
  identities: Map<string, ResponsesToolIdentity>,
): string {
  const namespace = asString(item["namespace"]);
  const name = asString(item["name"]);
  if (namespace.length === 0) return name;
  for (const [chatName, identity] of identities) {
    if (identity.namespace === namespace && identity.name === name) return chatName;
  }
  return namespacedChatToolName(namespace, name);
}

function appendInputItem(
  messages: Array<Record<string, unknown>>,
  item: unknown,
  toolIdentities: Map<string, ResponsesToolIdentity>,
): void {
  if (typeof item === "string") {
    const text = item.trim().length > 0 ? item : item;
    messages.push({ role: "user", content: text });
    return;
  }
  if (!isObject(item)) {
    messages.push({ role: "user", content: asString(item) });
    return;
  }

  const type = asString(item["type"]);

  // Codex remote compaction v2: the trigger asks for a summary; earlier
  // compactions come back as items. Translated routes see plain text.
  if (type === "compaction_trigger") {
    messages.push({ role: "user", content: COMPACTION_PROMPT });
    return;
  }
  if (type === "compaction" || type === "compaction_summary") {
    messages.push({ role: "user", content: compactionItemText(item) });
    return;
  }

  // Reasoning from an earlier turn. Readable text rides along as the next
  // assistant message's reasoning_content (models with interleaved thinking
  // need it); encrypted-only items mean nothing to another provider.
  if (type === "reasoning") {
    const text = reasoningItemText(item);
    if (text.length > 0) {
      messages.push({ role: "assistant", content: null, reasoning_content: text });
    }
    return;
  }

  // Codex multi-agent progress/completion notes from sub-agents.
  if (type === "agent_message") {
    const text = extractTextFromContent(item["content"]);
    if (text.length > 0) messages.push({ role: "user", content: text });
    return;
  }

  // Bookkeeping items with no conversational content.
  if (type === "item_reference" || type === "additional_tools") return;

  if (type === "message" || type === "" || item["role"] !== undefined) {
    const role = normalizeRole(item["role"] ?? "user");
    const last = messages[messages.length - 1];
    if (role === "assistant" && isReasoningOnlyAssistant(last)) {
      last["content"] = contentPartsToChat(item["content"]);
      return;
    }
    const message: Record<string, unknown> = {
      role,
      content: contentPartsToChat(item["content"]),
    };
    if (typeof item["name"] === "string") message["name"] = item["name"];
    if (typeof item["tool_call_id"] === "string") {
      message["tool_call_id"] = item["tool_call_id"];
    }
    if (Array.isArray(item["tool_calls"])) {
      message["tool_calls"] = item["tool_calls"];
    }
    messages.push(message);
    return;
  }

  if (type === "function_call" || type === "custom_tool_call") {
    const callId = asString(item["call_id"] ?? item["id"] ?? newId("call"));
    const name = responseCallNameToChat(item, toolIdentities);
    const args =
      typeof item["arguments"] === "string"
        ? item["arguments"]
        : JSON.stringify(item["arguments"] ?? {});
    const toolCall = {
      id: callId,
      type: "function" as const,
      function: { name, arguments: args },
    };
    const last = messages[messages.length - 1];
    if (last !== undefined && last["role"] === "assistant") {
      const existing = Array.isArray(last["tool_calls"]) ? (last["tool_calls"] as unknown[]) : [];
      last["tool_calls"] = [...existing, toolCall];
      if (last["content"] === undefined) last["content"] = null;
    } else {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [toolCall],
      });
    }
    return;
  }

  if (type === "function_call_output" || type === "custom_tool_call_output") {
    messages.push({
      role: "tool",
      tool_call_id: asString(item["call_id"] ?? item["id"] ?? ""),
      content: asString(item["output"] ?? item["content"] ?? ""),
    });
    return;
  }

  if (type === "input_text" || type === "output_text" || type === "text") {
    messages.push({
      role: type === "output_text" ? "assistant" : "user",
      content: asString(item["text"] ?? ""),
    });
    return;
  }

  // Hosted tool results (web search, file search, ...) the client echoes
  // back: keep whatever text they carry instead of raw JSON.
  const hostedText = extractTextFromContent(item["content"] ?? item["output"]);
  if (hostedText.length > 0) {
    messages.push({ role: "user", content: hostedText });
    return;
  }

  // Fallback: stringify unknown item as a user message.
  messages.push({ role: "user", content: JSON.stringify(item) });
}

function reasoningItemText(item: Record<string, unknown>): string {
  const content = extractTextFromContent(item["content"]);
  if (content.length > 0) return content;
  const summary = item["summary"];
  if (!Array.isArray(summary)) return "";
  return summary
    .map((part) => (isObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function isReasoningOnlyAssistant(
  message: Record<string, unknown> | undefined,
): message is Record<string, unknown> {
  return (
    message !== undefined &&
    message["role"] === "assistant" &&
    message["content"] === null &&
    message["tool_calls"] === undefined &&
    typeof message["reasoning_content"] === "string"
  );
}

export function responsesRequestToChat(request: Record<string, unknown>): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const convertedTools = convertResponsesTools(request["tools"]);

  const instructions = request["instructions"];
  if (typeof instructions === "string" && instructions.length > 0) {
    messages.push({ role: "system", content: instructions });
  }

  const input = request["input"];
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) appendInputItem(messages, item, convertedTools.identities);
  } else if (isObject(input)) {
    appendInputItem(messages, input, convertedTools.identities);
  } else if (input !== undefined && input !== null) {
    messages.push({ role: "user", content: asString(input) });
  }

  // A reasoning placeholder nothing merged into is not a valid chat message.
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isReasoningOnlyAssistant(messages[i])) messages.splice(i, 1);
  }

  if (messages.length === 0) {
    messages.push({ role: "user", content: "" });
  }

  const chat: Record<string, unknown> = {
    model: request["model"],
    messages,
  };

  const passthroughKeys = [
    "temperature",
    "top_p",
    "stream",
    "stop",
    "presence_penalty",
    "frequency_penalty",
    "user",
    "seed",
    "prompt_cache_key",
    "tool_choice",
    "parallel_tool_calls",
    "response_format",
    "n",
    "logit_bias",
  ] as const;
  for (const key of passthroughKeys) {
    if (request[key] !== undefined) chat[key] = request[key];
  }

  // The Responses text.format object is the semantic equivalent of the
  // Chat Completions response_format object for OpenAI-compatible routes.
  const text = request["text"];
  if (isObject(text) && isObject(text["format"])) {
    chat["response_format"] = text["format"];
  }
  if (request["reasoning"] !== undefined) chat["reasoning"] = request["reasoning"];
  // Opaque string, same as Chat Completions. asReasoningEffort dropped
  // xhigh/max before openai_body_defaults merged, so explicit `max` became
  // the model default (xhigh on gpt-6.1-sol). Clamp stays in the provider.
  const reasoning = request["reasoning"];
  const effort =
    (isObject(reasoning) ? forwardedReasoningEffort(reasoning["effort"]) : undefined) ??
    forwardedReasoningEffort(request["reasoning_effort"]);
  if (effort !== undefined) chat["reasoning_effort"] = effort;

  const maxOut = request["max_output_tokens"] ?? request["max_tokens"];
  if (typeof maxOut === "number") {
    chat["max_tokens"] = maxOut;
    chat["max_completion_tokens"] = maxOut;
  }

  if (convertedTools.tools.length > 0) chat["tools"] = convertedTools.tools;

  const toolChoice = request["tool_choice"];
  if (isObject(toolChoice) && toolChoice["type"] === "function") {
    const chatName = responseCallNameToChat(toolChoice, convertedTools.identities);
    chat["tool_choice"] = { type: "function", function: { name: chatName } };
  }

  // An emulated compaction wants a plain-text summary: no tool calls and no
  // final-answer schema.
  if (hasCompactionTrigger(request)) {
    chat["tool_choice"] = "none";
    delete chat["response_format"];
    delete chat["parallel_tool_calls"];
  }

  return chat;
}

/** Canonical item history for durable previous_response_id chaining. */
export function responsesInputItemsForStorage(
  request: Record<string, unknown>,
  response: Record<string, unknown>,
): unknown[] {
  const input = request["input"];
  const items: unknown[] =
    typeof input === "string"
      ? [{ type: "message", role: "user", content: input }]
      : Array.isArray(input)
        ? [...input]
        : input === undefined || input === null
          ? []
          : [input];
  if (Array.isArray(response["output"])) items.push(...response["output"]);
  return items;
}

function finishReasonToStatus(finishReason: unknown): string {
  const reason = asString(finishReason);
  if (reason === "length" || reason === "max_tokens") return "incomplete";
  return "completed";
}

/** Public reasoning summary parts. Empty when there is no summary text. */
function summaryPartsForText(text: string): Array<{ type: "summary_text"; text: string }> {
  if (text.length === 0) return [];
  return [{ type: "summary_text", text }];
}

export function chatResponseToResponses(
  chat: Record<string, unknown>,
  options: {
    model?: string;
    responseId?: string;
    metadata?: Record<string, unknown>;
    parallelToolCalls?: boolean;
    requestTools?: unknown[];
  } = {},
): Record<string, unknown> {
  const responseId =
    options.responseId ??
    (typeof chat["id"] === "string" && chat["id"].startsWith("resp_") ? chat["id"] : newId("resp"));
  const model = options.model ?? asString(chat["model"]);
  const created =
    typeof chat["created"] === "number" ? chat["created"] : Math.floor(Date.now() / 1000);

  const choices = Array.isArray(chat["choices"]) ? chat["choices"] : [];
  const first = isObject(choices[0]) ? choices[0] : {};
  const message = isObject(first["message"]) ? first["message"] : {};
  const finishReason = first["finish_reason"];
  const status = finishReasonToStatus(finishReason);

  const output: Array<Record<string, unknown>> = [];
  const text = extractTextFromContent(message["content"]);
  const messageId = newId("msg");

  const reasoning =
    typeof message["reasoning_content"] === "string"
      ? message["reasoning_content"]
      : typeof message["reasoning"] === "string"
        ? message["reasoning"]
        : "";
  if (reasoning.length > 0) {
    output.push({
      type: "reasoning",
      id: newId("rsn"),
      status: status === "incomplete" ? "incomplete" : "completed",
      summary: summaryPartsForText(reasoning),
      content: [{ type: "reasoning_text", text: reasoning }],
    });
  }

  const refusal = typeof message["refusal"] === "string" ? message["refusal"] : "";

  if (
    text.length > 0 ||
    refusal.length > 0 ||
    !Array.isArray(message["tool_calls"]) ||
    message["tool_calls"].length === 0
  ) {
    const content: Array<Record<string, unknown>> = [];
    if (text.length > 0 || refusal.length === 0) {
      content.push({ type: "output_text", text, annotations: [] });
    }
    if (refusal.length > 0) content.push({ type: "refusal", refusal });
    output.push({
      type: "message",
      id: messageId,
      status: status === "incomplete" ? "incomplete" : "completed",
      role: "assistant",
      content,
    });
  }

  if (Array.isArray(message["tool_calls"])) {
    const toolIdentities = convertResponsesTools(options.requestTools).identities;
    for (const raw of message["tool_calls"]) {
      if (!isObject(raw)) continue;
      const fn = isObject(raw["function"]) ? raw["function"] : {};
      const callId = asString(raw["id"] || newId("call"));
      const identity = toolIdentityForChatName(asString(fn["name"]), toolIdentities);
      const call: Record<string, unknown> = {
        type: "function_call",
        id: newId("fc"),
        call_id: callId,
        name: identity.name,
        arguments: asString(fn["arguments"] ?? ""),
        status: "completed",
      };
      if (identity.namespace !== undefined) call["namespace"] = identity.namespace;
      output.push(call);
    }
  }

  const usageIn = isObject(chat["usage"]) ? chat["usage"] : {};
  const inputTokens = typeof usageIn["prompt_tokens"] === "number" ? usageIn["prompt_tokens"] : 0;
  const outputTokens =
    typeof usageIn["completion_tokens"] === "number" ? usageIn["completion_tokens"] : 0;
  const totalTokens =
    typeof usageIn["total_tokens"] === "number"
      ? usageIn["total_tokens"]
      : inputTokens + outputTokens;

  const response: Record<string, unknown> = {
    id: responseId,
    object: "response",
    created_at: created,
    status,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    model,
    output,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
    parallel_tool_calls: true,
  };

  if (options.parallelToolCalls !== undefined) {
    response["parallel_tool_calls"] = options.parallelToolCalls;
  }
  if (options.metadata !== undefined) response["metadata"] = options.metadata;

  const promptDetails = isObject(usageIn["prompt_tokens_details"])
    ? usageIn["prompt_tokens_details"]
    : undefined;
  const completionDetails = isObject(usageIn["completion_tokens_details"])
    ? usageIn["completion_tokens_details"]
    : undefined;
  if (promptDetails !== undefined && typeof promptDetails["cached_tokens"] === "number") {
    (response["usage"] as Record<string, unknown>)["input_tokens_details"] = {
      cached_tokens: promptDetails["cached_tokens"],
    };
  }
  if (
    completionDetails !== undefined &&
    typeof completionDetails["reasoning_tokens"] === "number"
  ) {
    (response["usage"] as Record<string, unknown>)["output_tokens_details"] = {
      reasoning_tokens: completionDetails["reasoning_tokens"],
    };
  }

  // Convenience field used by some clients / debugging.
  if (text.length > 0) {
    response["output_text"] = text;
  }

  return response;
}

export interface ResponsesStreamState {
  responseId: string;
  model: string;
  createdAt: number;
  textItemId: string;
  reasoningItemId: string;
  textContentIndex: number;
  outputIndex: number;
  started: boolean;
  textStarted: boolean;
  reasoningStarted: boolean;
  text: string;
  reasoningText: string;
  toolCalls: Map<
    number,
    {
      itemId: string;
      callId: string;
      name: string;
      namespace?: string;
      arguments: string;
      started: boolean;
    }
  >;
  toolIdentities: Map<string, ResponsesToolIdentity>;
  usage: Record<string, unknown> | undefined;
  finishReason: string | null;
  sequence: number;
  /** Partial upstream SSE data retained across fetch reads. */
  sseBuffer: string;
}

export function createResponsesStreamState(
  model: string,
  responseId?: string,
  requestTools?: unknown[],
): ResponsesStreamState {
  return {
    responseId: responseId ?? newId("resp"),
    model,
    createdAt: Math.floor(Date.now() / 1000),
    textItemId: newId("msg"),
    reasoningItemId: newId("rsn"),
    textContentIndex: 0,
    outputIndex: 0,
    started: false,
    textStarted: false,
    reasoningStarted: false,
    text: "",
    reasoningText: "",
    toolCalls: new Map(),
    toolIdentities: convertResponsesTools(requestTools).identities,
    usage: undefined,
    finishReason: null,
    sequence: 0,
    sseBuffer: "",
  };
}

/** Reconstruct a chat-shaped response for persistence after a streamed response. */
export function responsesStreamStateToChatResponse(
  state: ResponsesStreamState,
): Record<string, unknown> {
  const toolCalls = [...state.toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => {
      let chatName = entry.name;
      if (entry.namespace !== undefined) {
        for (const [candidate, identity] of state.toolIdentities) {
          if (identity.namespace === entry.namespace && identity.name === entry.name) {
            chatName = candidate;
            break;
          }
        }
      }
      return {
        id: entry.callId,
        type: "function",
        function: { name: chatName, arguments: entry.arguments },
      };
    });
  const message: Record<string, unknown> = {
    role: "assistant",
    content: state.text || null,
  };
  if (state.reasoningText.length > 0) message["reasoning_content"] = state.reasoningText;
  if (toolCalls.length > 0) message["tool_calls"] = toolCalls;
  return {
    id: `chatcmpl-${state.responseId}`,
    object: "chat.completion",
    created: state.createdAt,
    model: state.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: state.finishReason ?? "stop",
      },
    ],
    ...(state.usage !== undefined ? { usage: state.usage } : {}),
  };
}

export type ResponsesEvent = Record<string, unknown> & { type: string; sequence_number: number };

function pushEvent(
  state: ResponsesStreamState,
  type: string,
  payload: Record<string, unknown>,
  out: ResponsesEvent[],
): void {
  out.push({
    ...payload,
    type,
    sequence_number: state.sequence++,
  });
}

/** Direct SSE string formatting for the legacy code paths that emit string[]. */
export function responsesEventToSse(event: ResponsesEvent): string {
  const type = asString(event["type"]);
  return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function responsesEventsToSse(events: ResponsesEvent[]): string[] {
  return events.map(responsesEventToSse);
}

function ensureStarted(state: ResponsesStreamState, out: ResponsesEvent[]): void {
  if (state.started) return;
  state.started = true;
  const response = {
    id: state.responseId,
    object: "response",
    created_at: state.createdAt,
    status: "in_progress",
    model: state.model,
    output: [],
    error: null,
  };
  pushEvent(state, "response.created", { response }, out);
  pushEvent(state, "response.in_progress", { response }, out);
}

function ensureTextItem(state: ResponsesStreamState, out: ResponsesEvent[]): void {
  if (state.textStarted) return;
  state.textStarted = true;
  const item = {
    type: "message",
    id: state.textItemId,
    status: "in_progress",
    role: "assistant",
    content: [],
  };
  pushEvent(
    state,
    "response.output_item.added",
    {
      output_index: state.outputIndex + (state.reasoningStarted ? 1 : 0),
      item,
    },
    out,
  );
  pushEvent(
    state,
    "response.content_part.added",
    {
      item_id: state.textItemId,
      output_index: state.outputIndex + (state.reasoningStarted ? 1 : 0),
      content_index: state.textContentIndex,
      part: { type: "output_text", text: "", annotations: [] },
    },
    out,
  );
}

function emitReasoningDelta(
  state: ResponsesStreamState,
  delta: string,
  out: ResponsesEvent[],
): void {
  if (delta.length === 0) return;
  ensureStarted(state, out);
  if (!state.reasoningStarted) {
    state.reasoningStarted = true;
    pushEvent(
      state,
      "response.output_item.added",
      {
        output_index: state.outputIndex,
        item: {
          type: "reasoning",
          id: state.reasoningItemId,
          status: "in_progress",
          summary: [],
          content: [],
        },
      },
      out,
    );
  }
  state.reasoningText += delta;
  pushEvent(
    state,
    "response.reasoning_text.delta",
    {
      item_id: state.reasoningItemId,
      output_index: state.outputIndex,
      content_index: 0,
      delta,
    },
    out,
  );
  pushEvent(
    state,
    "response.reasoning_summary_text.delta",
    {
      item_id: state.reasoningItemId,
      output_index: state.outputIndex,
      summary_index: 0,
      delta,
    },
    out,
  );
}

function emitTextDelta(state: ResponsesStreamState, delta: string, out: ResponsesEvent[]): void {
  if (delta.length === 0) return;
  ensureStarted(state, out);
  ensureTextItem(state, out);
  state.text += delta;
  pushEvent(
    state,
    "response.output_text.delta",
    {
      item_id: state.textItemId,
      output_index: state.outputIndex + (state.reasoningStarted ? 1 : 0),
      content_index: state.textContentIndex,
      delta,
    },
    out,
  );
}

function emitToolCallDelta(
  state: ResponsesStreamState,
  index: number,
  piece: Record<string, unknown>,
  out: ResponsesEvent[],
): void {
  ensureStarted(state, out);
  let entry = state.toolCalls.get(index);
  if (entry === undefined) {
    const callId = asString(piece["id"] || newId("call"));
    const fn = isObject(piece["function"]) ? piece["function"] : {};
    const identity = toolIdentityForChatName(asString(fn["name"]), state.toolIdentities);
    entry = {
      itemId: newId("fc"),
      callId,
      name: identity.name,
      ...(identity.namespace !== undefined ? { namespace: identity.namespace } : {}),
      arguments: asString(fn["arguments"] ?? ""),
      started: false,
    };
    state.toolCalls.set(index, entry);
  } else {
    if (typeof piece["id"] === "string" && piece["id"].length > 0) {
      entry.callId = piece["id"];
    }
    const fn = isObject(piece["function"]) ? piece["function"] : {};
    if (typeof fn["name"] === "string" && fn["name"].length > 0) {
      const identity = toolIdentityForChatName(fn["name"], state.toolIdentities);
      entry.name = identity.name;
      if (identity.namespace !== undefined) entry.namespace = identity.namespace;
    }
    if (typeof fn["arguments"] === "string") {
      entry.arguments += fn["arguments"];
    }
  }

  if (!entry.started) {
    entry.started = true;
    const outputIndex =
      state.outputIndex + (state.reasoningStarted ? 1 : 0) + (state.textStarted ? 1 : 0) + index;
    pushEvent(
      state,
      "response.output_item.added",
      {
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: entry.itemId,
          call_id: entry.callId,
          ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
          name: entry.name,
          arguments: "",
          status: "in_progress",
        },
      },
      out,
    );
  }

  const fn = isObject(piece["function"]) ? piece["function"] : {};
  const argsDelta = typeof fn["arguments"] === "string" ? fn["arguments"] : "";
  if (argsDelta.length > 0) {
    const outputIndex =
      state.outputIndex + (state.reasoningStarted ? 1 : 0) + (state.textStarted ? 1 : 0) + index;
    pushEvent(
      state,
      "response.function_call_arguments.delta",
      {
        item_id: entry.itemId,
        output_index: outputIndex,
        delta: argsDelta,
      },
      out,
    );
  }
}

function parseSseDataLine(line: string): unknown | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return undefined;
  const payload = trimmed.slice("data:".length).trim();
  if (payload === "" || payload === "[DONE]") return undefined;
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Convert one OpenAI chat-completions SSE frame (or multi-line chunk)
 * into zero or more Responses SSE events.
 */
export function chatStreamChunkToResponsesEvents(
  chunk: string,
  state: ResponsesStreamState,
): string[] {
  const out: ResponsesEvent[] = [];
  state.sseBuffer += chunk;
  const lines = state.sseBuffer.split(/\r?\n/);
  state.sseBuffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith(":")) continue;
    if (trimmed === "data: [DONE]") continue;

    const parsed = parseSseDataLine(trimmed);
    if (!isObject(parsed)) continue;

    // Upstream error payloads
    if (isObject(parsed["error"])) {
      ensureStarted(state, out);
      pushEvent(state, "error", { error: parsed["error"] }, out);
      continue;
    }

    if (typeof parsed["model"] === "string" && parsed["model"].length > 0) {
      state.model = parsed["model"];
    }
    if (isObject(parsed["usage"])) {
      state.usage = parsed["usage"];
    }

    const choices = Array.isArray(parsed["choices"]) ? parsed["choices"] : [];
    const choice = isObject(choices[0]) ? choices[0] : undefined;
    if (choice === undefined) {
      ensureStarted(state, out);
      continue;
    }

    if (typeof choice["finish_reason"] === "string") {
      state.finishReason = choice["finish_reason"];
    }

    const delta = isObject(choice["delta"]) ? choice["delta"] : {};
    if (typeof delta["content"] === "string") {
      emitTextDelta(state, delta["content"], out);
    }
    if (typeof delta["reasoning_content"] === "string") {
      emitReasoningDelta(state, delta["reasoning_content"], out);
    }
    if (Array.isArray(delta["tool_calls"])) {
      for (const tc of delta["tool_calls"]) {
        if (!isObject(tc)) continue;
        const index = typeof tc["index"] === "number" ? tc["index"] : 0;
        emitToolCallDelta(state, index, tc, out);
      }
    }
  }
  return responsesEventsToSse(out);
}

/**
 * Merge one Anthropic usage payload (message_start or message_delta) into the
 * accumulated chat-shaped usage. Anthropic `input_tokens` excludes cache
 * reads/writes, while OpenAI `prompt_tokens` includes them, so cached tokens
 * are folded back in and surfaced via `prompt_tokens_details.cached_tokens`.
 */
function mergeAnthropicUsageIntoChatUsage(
  usage: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const prev = previous ?? {};
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const prevDetails = isObject(prev["prompt_tokens_details"])
    ? prev["prompt_tokens_details"]
    : undefined;

  const cacheRead = num(usage["cache_read_input_tokens"]) ?? num(prevDetails?.["cached_tokens"]);
  const cacheCreation =
    num(usage["cache_creation_input_tokens"]) ?? num(prev["cache_creation_input_tokens"]);
  const inputTokens = num(usage["input_tokens"]);
  const promptTokens =
    inputTokens !== undefined
      ? inputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0)
      : num(prev["prompt_tokens"]);
  const completionTokens = num(usage["output_tokens"]) ?? num(prev["completion_tokens"]);

  const merged: Record<string, unknown> = { ...prev };
  if (promptTokens !== undefined) merged["prompt_tokens"] = promptTokens;
  if (completionTokens !== undefined) merged["completion_tokens"] = completionTokens;
  if (promptTokens !== undefined || completionTokens !== undefined) {
    merged["total_tokens"] = (promptTokens ?? 0) + (completionTokens ?? 0);
  }
  if (cacheRead !== undefined) {
    merged["prompt_tokens_details"] = { cached_tokens: cacheRead };
  }
  if (cacheCreation !== undefined) {
    merged["cache_creation_input_tokens"] = cacheCreation;
  }
  return merged;
}

/** Convert Anthropic Messages SSE frames into Responses SSE events. */
export function anthropicStreamChunkToResponsesEvents(
  chunk: string,
  state: ResponsesStreamState,
): string[] {
  const out: ResponsesEvent[] = [];
  state.sseBuffer += chunk;
  const lines = state.sseBuffer.split(/\r?\n/);
  state.sseBuffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!isObject(parsed)) continue;
    const type = asString(parsed["type"]);
    if (type === "message_start") {
      const message = isObject(parsed["message"]) ? parsed["message"] : {};
      if (typeof message["model"] === "string") state.model = message["model"];
      // Anthropic reports input/cache token counts on message_start.
      const startUsage = isObject(message["usage"]) ? message["usage"] : undefined;
      if (startUsage !== undefined) {
        state.usage = mergeAnthropicUsageIntoChatUsage(startUsage, state.usage);
      }
      ensureStarted(state, out);
      continue;
    }
    if (type === "content_block_start") {
      const block = isObject(parsed["content_block"]) ? parsed["content_block"] : {};
      if (block["type"] === "tool_use") {
        const index = typeof parsed["index"] === "number" ? parsed["index"] : 0;
        emitToolCallDelta(
          state,
          index,
          {
            id: block["id"],
            function: { name: block["name"], arguments: "" },
          },
          out,
        );
      }
      continue;
    }
    if (type === "content_block_delta") {
      const delta = isObject(parsed["delta"]) ? parsed["delta"] : {};
      if (typeof delta["text"] === "string") emitTextDelta(state, delta["text"], out);
      if (typeof delta["thinking"] === "string") emitReasoningDelta(state, delta["thinking"], out);
      if (typeof delta["partial_json"] === "string") {
        const index = typeof parsed["index"] === "number" ? parsed["index"] : 0;
        emitToolCallDelta(
          state,
          index,
          {
            function: { arguments: delta["partial_json"] },
          },
          out,
        );
      }
      continue;
    }
    if (type === "message_delta") {
      const delta = isObject(parsed["delta"]) ? parsed["delta"] : {};
      const stopReason = delta["stop_reason"];
      if (typeof stopReason === "string") {
        state.finishReason =
          stopReason === "max_tokens"
            ? "length"
            : stopReason === "tool_use"
              ? "tool_calls"
              : "stop";
      }
      const usage = isObject(parsed["usage"]) ? parsed["usage"] : undefined;
      if (usage !== undefined) {
        state.usage = mergeAnthropicUsageIntoChatUsage(usage, state.usage);
      }
      continue;
    }
    if (type === "error") {
      ensureStarted(state, out);
      pushEvent(state, "error", { error: parsed["error"] ?? parsed }, out);
    }
  }
  return responsesEventsToSse(out);
}

export function finalizeResponsesStream(state: ResponsesStreamState): string[] {
  const out: ResponsesEvent[] = [];
  ensureStarted(state, out);

  if (state.reasoningStarted) {
    pushEvent(
      state,
      "response.output_item.done",
      {
        output_index: state.outputIndex,
        item: {
          type: "reasoning",
          id: state.reasoningItemId,
          status: "completed",
          summary: summaryPartsForText(state.reasoningText),
          content: [{ type: "reasoning_text", text: state.reasoningText }],
        },
      },
      out,
    );
  }

  if (state.textStarted) {
    const textOutputIndex = state.outputIndex + (state.reasoningStarted ? 1 : 0);
    pushEvent(
      state,
      "response.output_text.done",
      {
        item_id: state.textItemId,
        output_index: textOutputIndex,
        content_index: state.textContentIndex,
        text: state.text,
      },
      out,
    );
    pushEvent(
      state,
      "response.content_part.done",
      {
        item_id: state.textItemId,
        output_index: textOutputIndex,
        content_index: state.textContentIndex,
        part: { type: "output_text", text: state.text, annotations: [] },
      },
      out,
    );
    pushEvent(
      state,
      "response.output_item.done",
      {
        output_index: textOutputIndex,
        item: {
          type: "message",
          id: state.textItemId,
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: state.text, annotations: [] }],
        },
      },
      out,
    );
  }

  const toolEntries = [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
  for (const [index, entry] of toolEntries) {
    const outputIndex =
      state.outputIndex + (state.reasoningStarted ? 1 : 0) + (state.textStarted ? 1 : 0) + index;
    pushEvent(
      state,
      "response.function_call_arguments.done",
      {
        item_id: entry.itemId,
        output_index: outputIndex,
        arguments: entry.arguments,
      },
      out,
    );
    pushEvent(
      state,
      "response.output_item.done",
      {
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: entry.itemId,
          call_id: entry.callId,
          ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
          name: entry.name,
          arguments: entry.arguments,
          status: "completed",
        },
      },
      out,
    );
  }

  const status = finishReasonToStatus(state.finishReason);
  const inputTokens =
    typeof state.usage?.["prompt_tokens"] === "number" ? state.usage["prompt_tokens"] : 0;
  const outputTokens =
    typeof state.usage?.["completion_tokens"] === "number"
      ? state.usage["completion_tokens"]
      : Math.ceil(state.text.length / 4);
  const totalTokens =
    typeof state.usage?.["total_tokens"] === "number"
      ? state.usage["total_tokens"]
      : inputTokens + outputTokens;
  const promptDetails = isObject(state.usage?.["prompt_tokens_details"])
    ? state.usage["prompt_tokens_details"]
    : undefined;
  const cachedTokens =
    typeof promptDetails?.["cached_tokens"] === "number"
      ? promptDetails["cached_tokens"]
      : undefined;

  const output: Array<Record<string, unknown>> = [];
  if (state.reasoningStarted) {
    output.push({
      type: "reasoning",
      id: state.reasoningItemId,
      status: status === "incomplete" ? "incomplete" : "completed",
      summary: summaryPartsForText(state.reasoningText),
      content: [{ type: "reasoning_text", text: state.reasoningText }],
    });
  }
  if (state.textStarted || toolEntries.length === 0) {
    output.push({
      type: "message",
      id: state.textItemId,
      status: status === "incomplete" ? "incomplete" : "completed",
      role: "assistant",
      content: [{ type: "output_text", text: state.text, annotations: [] }],
    });
  }
  for (const [, entry] of toolEntries) {
    output.push({
      type: "function_call",
      id: entry.itemId,
      call_id: entry.callId,
      ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
      name: entry.name,
      arguments: entry.arguments,
      status: "completed",
    });
  }

  const response = {
    id: state.responseId,
    object: "response",
    created_at: state.createdAt,
    status,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    model: state.model,
    output,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      ...(cachedTokens !== undefined
        ? { input_tokens_details: { cached_tokens: cachedTokens } }
        : {}),
    },
    output_text: state.text,
  };

  pushEvent(state, "response.completed", { response }, out);
  return responsesEventsToSse(out);
}

/** Convert Chat Completions tool declarations to Responses API shape. */
export function chatToolsToResponsesTools(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return tool;
    const t = tool as Record<string, unknown>;
    const fn = t["function"];
    // Chat shape: { type:"function", function:{ name, description, parameters } }
    // Responses shape: { type:"function", name, description, parameters }
    if (
      t["type"] === "function" &&
      typeof fn === "object" &&
      fn !== null &&
      !Array.isArray(fn) &&
      typeof t["name"] !== "string"
    ) {
      const f = fn as Record<string, unknown>;
      const shaped: Record<string, unknown> = {
        type: "function",
        name: f["name"],
      };
      if (f["description"] !== undefined) shaped["description"] = f["description"];
      if (f["parameters"] !== undefined) shaped["parameters"] = f["parameters"];
      if (f["strict"] !== undefined) shaped["strict"] = f["strict"];
      return shaped;
    }
    return tool;
  });
}

export function extractResponsesOutputText(response: Record<string, unknown>): string {
  if (typeof response["output_text"] === "string" && response["output_text"].length > 0) {
    return response["output_text"];
  }
  const output = Array.isArray(response["output"]) ? response["output"] : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!isObject(item)) continue;
    if (item["type"] === "message") {
      parts.push(extractTextFromContent(item["content"]));
      continue;
    }
    // Some gateways emit bare output_text items at the top level of `output`.
    if (item["type"] === "output_text" || item["type"] === "text") {
      parts.push(asString(item["text"] ?? item["content"] ?? ""));
    }
  }
  return parts.join("");
}

/** Terminal Responses SSE event types that carry a final `response` object. */
export const TERMINAL_RESPONSES_SSE_TYPES = new Set(["response.completed", "response.incomplete"]);

/**
 * If `parsed` is a terminal Responses SSE data payload, return its nested
 * `response` object. Accepts both completed and incomplete -- token-budget
 * exhaustion ends as incomplete, not completed.
 */
export function responseFromTerminalResponsesEvent(
  parsed: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const type = parsed["type"];
  if (typeof type !== "string" || !TERMINAL_RESPONSES_SSE_TYPES.has(type)) {
    return undefined;
  }
  const response = parsed["response"];
  if (typeof response === "object" && response !== null && !Array.isArray(response)) {
    return response as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Fill `output_text` from message/content parts when the upstream left it
 * null/empty (common on OpenAI-compatible Responses gateways).
 */
export function normalizeResponsesResponse(
  response: Record<string, unknown>,
): Record<string, unknown> {
  const text = extractResponsesOutputText(response);
  if (text.length === 0) return response;
  if (typeof response["output_text"] === "string" && response["output_text"].length > 0) {
    return response;
  }
  return { ...response, output_text: text };
}

/** Mutable state for aggregating a Responses SSE stream into one response. */
export interface ResponsesSseAggregateState {
  terminal: Record<string, unknown> | undefined;
  /** output_index -> completed output item from output_item.done */
  itemsByIndex: Map<number, Record<string, unknown>>;
  /** Concatenated response.output_text.delta payloads */
  textDeltas: string;
}

export function createResponsesSseAggregateState(): ResponsesSseAggregateState {
  return {
    terminal: undefined,
    itemsByIndex: new Map(),
    textDeltas: "",
  };
}

/**
 * Fold one parsed Responses SSE `data:` payload into aggregate state.
 * Collects terminal response objects, completed output items, and text deltas
 * so callers can rebuild an empty terminal `output` array.
 */
export function aggregateResponsesSseEvent(
  state: ResponsesSseAggregateState,
  parsed: Record<string, unknown>,
): void {
  const type = parsed["type"];
  if (typeof type !== "string") return;

  const fromTerminal = responseFromTerminalResponsesEvent(parsed);
  if (fromTerminal !== undefined) {
    state.terminal = fromTerminal;
  }

  if (type === "response.output_item.done") {
    const item = parsed["item"];
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const indexRaw = parsed["output_index"];
      const index = typeof indexRaw === "number" ? indexRaw : state.itemsByIndex.size;
      state.itemsByIndex.set(index, item as Record<string, unknown>);
    }
    return;
  }

  if (type === "response.output_text.delta") {
    const delta = parsed["delta"];
    if (typeof delta === "string" && delta.length > 0) {
      state.textDeltas += delta;
    }
  }
}

/**
 * Produce the final Responses object from aggregate state.
 * Prefer the terminal event's `output` when non-empty; otherwise rebuild from
 * collected output_item.done events. Always fill `output_text` when possible.
 */
export function finalizeAggregatedResponses(
  state: ResponsesSseAggregateState,
): Record<string, unknown> {
  if (state.terminal === undefined) {
    throw new Error("Responses stream ended without a terminal response event");
  }
  let response: Record<string, unknown> = { ...state.terminal };
  const existing = response["output"];
  const hasOutput = Array.isArray(existing) && existing.length > 0;
  if (!hasOutput && state.itemsByIndex.size > 0) {
    const indexes = [...state.itemsByIndex.keys()].sort((a, b) => a - b);
    response = {
      ...response,
      output: indexes.map((i) => state.itemsByIndex.get(i)!),
    };
  }
  const normalized = normalizeResponsesResponse(response);
  if (
    (typeof normalized["output_text"] !== "string" || normalized["output_text"].length === 0) &&
    state.textDeltas.length > 0
  ) {
    return { ...normalized, output_text: state.textDeltas };
  }
  return normalized;
}
