import {
  anthropicToOpenaiRequest,
  anthropicToOpenaiResponse,
  openaiToAnthropicRequest,
  openaiToAnthropicResponse,
} from "../format/converters.ts";
import {
  aggregateResponsesSseEvent,
  anthropicStreamChunkToResponsesEvents,
  chatResponseToResponses,
  chatStreamChunkToResponsesEvents,
  createResponsesSseAggregateState,
  createResponsesStreamState,
  finalizeAggregatedResponses,
  finalizeResponsesStream,
  chatToolsToResponsesTools,
  normalizeResponsesResponse,
  responsesRequestToChat,
} from "../format/responses.ts";
import {
  compactionResponseToSse,
  expandProxyCompactionsForNative,
  hasCompactionTrigger,
  toCompactionResponse,
} from "../format/compaction.ts";
import {
  forceRefreshAccountContext,
  isAccountCredential,
  resolveAccountContext,
} from "../accounts/account-auth.ts";
import { createLogger } from "../observability/logger.ts";
import type {
  AnthropicCallArgs,
  BaseProvider,
  DecisionsCallArgs,
  DecisionsRawResponse,
  OpenAICallArgs,
  ProviderCallContext,
  ResponsesCallArgs,
} from "../providers/base.ts";
import { DECISIONS_RAW_RESPONSE } from "../providers/base.ts";
import {
  DecisionsProtocolMismatchError,
  ProviderAPIError,
  ProviderTimeoutError,
  RouteExecutionError,
} from "../providers/errors.ts";
import { providerRegistry } from "../providers/registry.ts";
import {
  bindSession,
  observeResponseHeaders,
  observeUpstreamError,
  poolFamilyOf,
  recordAccountSuccess,
} from "../accounts/pool.ts";
import type { PoolFamily } from "../accounts/quota.ts";
import { getAccount, parseAccountRef } from "../storage/account-store.ts";
import { isObject } from "../shared/utils.ts";
import { forwardedReasoningEffort } from "@model-proxy/contracts/schemas/reasoning.ts";
import type { ResolvedRoute } from "@model-proxy/contracts/schemas/routing.ts";

const log = createLogger("routing.executor");

/** Protocols the executor can dispatch, including the Decisions API passthrough. */
export type ExecProtocol = "openai" | "anthropic" | "responses" | "decisions";

export interface ExecuteArgs {
  route: ResolvedRoute;
  requestData: Record<string, unknown>;
  targetProtocol: ExecProtocol;
  signal?: AbortSignal;
  validateResponse?: boolean;
}

function buildContext(route: ResolvedRoute, signal: AbortSignal | undefined): ProviderCallContext {
  const ctx: ProviderCallContext = {
    apiKey: route.apiKey,
    baseUrlOverride: route.baseUrl,
    timeoutSeconds: route.timeoutSeconds,
    signal,
  };
  if (route.streamIdleTimeoutSeconds !== undefined) {
    ctx.streamIdleTimeoutSeconds = route.streamIdleTimeoutSeconds;
  }
  if (route.egressProxyUrl !== undefined) ctx.egressProxyUrl = route.egressProxyUrl;
  if (route.extraHeaders !== undefined) ctx.extraHeaders = route.extraHeaders;
  if (route.clientHeaders !== undefined) ctx.clientHeaders = route.clientHeaders;
  if (route.bufferPartialToolCalls !== undefined) {
    ctx.bufferPartialToolCalls = route.bufferPartialToolCalls;
  }
  if (route.smoothStreaming === true) {
    ctx.smoothStreaming = true;
  }
  return ctx;
}

// Upstream hard caps on output tokens. Requests above these are rejected with
// HTTP 400 (e.g. Groq: "max_completion_tokens must be <= 65536"), so clamp
// instead of failing every key and falling through to slower routes.
const PROVIDER_MAX_OUTPUT_TOKENS: Record<string, number> = { groq: 65536 };

export function clampOutputTokens(
  value: unknown,
  provider: string | undefined,
): number | undefined {
  if (typeof value !== "number") return undefined;
  const cap = provider !== undefined ? PROVIDER_MAX_OUTPUT_TOKENS[provider] : undefined;
  return cap !== undefined && value > cap ? cap : value;
}

function openaiArgsFromRequest(
  request: Record<string, unknown>,
  model: string,
  provider?: string,
): OpenAICallArgs {
  return {
    model,
    messages: (request["messages"] as unknown[]) ?? [],
    temperature: request["temperature"] as number | undefined,
    top_p: request["top_p"] as number | undefined,
    n: request["n"] as number | undefined,
    stream: Boolean(request["stream"]),
    stop: request["stop"] as string | string[] | undefined,
    max_tokens: clampOutputTokens(request["max_tokens"], provider),
    max_completion_tokens: clampOutputTokens(request["max_completion_tokens"], provider),
    presence_penalty: request["presence_penalty"] as number | undefined,
    frequency_penalty: request["frequency_penalty"] as number | undefined,
    logit_bias: request["logit_bias"] as Record<string, number> | undefined,
    user: request["user"] as string | undefined,
    seed: request["seed"] as number | undefined,
    prompt_cache_key: request["prompt_cache_key"] as string | undefined,
    stream_options: request["stream_options"] as Record<string, unknown> | undefined,
    tools: request["tools"] as unknown[] | undefined,
    tool_choice: request["tool_choice"],
    parallel_tool_calls: request["parallel_tool_calls"] as boolean | undefined,
    response_format: request["response_format"],
    reasoning: request["reasoning"],
    reasoning_effort: request["reasoning_effort"] as string | undefined,
    // Top-level thinking budget (e.g. NIM / vLLM-style `thinking_budget`).
    ...(request["thinking_budget"] !== undefined
      ? { thinking_budget: request["thinking_budget"] }
      : {}),
    chat_template_kwargs: request["chat_template_kwargs"] as Record<string, unknown> | undefined,
    // Prism (OpenAI Prism / Codex) conversation continuity. Clients that
    // round-trip the `prism` block (or the flat ids) from a previous
    // completion resume the SAME upstream conversation instead of replaying
    // the whole transcript into a fresh one. Ignored by every other provider.
    ...(request["prism"] !== undefined ? { prism: request["prism"] } : {}),
    ...(request["conversation_id"] !== undefined
      ? { conversation_id: request["conversation_id"] }
      : {}),
    ...(request["previous_response_id"] !== undefined
      ? { previous_response_id: request["previous_response_id"] }
      : {}),
    ...(request["codex_listen_snapshot"] !== undefined
      ? { codex_listen_snapshot: request["codex_listen_snapshot"] }
      : {}),
  };
}

function anthropicArgsFromRequest(
  request: Record<string, unknown>,
  model: string,
): AnthropicCallArgs {
  const maxTokens = request["max_tokens"];
  return {
    model,
    messages: (request["messages"] as unknown[]) ?? [],
    max_tokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? maxTokens : 4096,
    system: request["system"],
    temperature: request["temperature"] as number | undefined,
    top_p: request["top_p"] as number | undefined,
    top_k: request["top_k"] as number | undefined,
    stream: Boolean(request["stream"]),
    stop_sequences: request["stop_sequences"] as string[] | undefined,
    tools: request["tools"] as unknown[] | undefined,
    tool_choice: request["tool_choice"],
    thinking: request["thinking"],
  };
}

function anthropicArgsFor(
  provider: BaseProvider,
  request: Record<string, unknown>,
  model: string,
): AnthropicCallArgs {
  if (provider.passthroughAnthropic === true) {
    return { ...anthropicArgsFromRequest(request, model), ...request, model } as AnthropicCallArgs;
  }
  return anthropicArgsFromRequest(request, model);
}

export function convertRequest(
  request: Record<string, unknown>,
  from: ExecProtocol,
  to: ExecProtocol,
): Record<string, unknown> {
  if (from === to) {
    return from === "responses" ? expandProxyCompactionsForNative(request) : request;
  }
  if (from === "anthropic" && to === "openai") return anthropicToOpenaiRequest(request);
  if (from === "openai" && to === "anthropic") return openaiToAnthropicRequest(request);
  if (from === "responses" && to === "openai") return responsesRequestToChat(request);
  if (from === "responses" && to === "anthropic") {
    return openaiToAnthropicRequest(responsesRequestToChat(request));
  }
  if (from === "openai" && to === "responses") return openaiToResponsesRequest(request);
  if (from === "anthropic" && to === "responses") {
    return openaiToResponsesRequest(anthropicToOpenaiRequest(request));
  }
  return request;
}

function openaiToResponsesRequest(request: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(request["messages"]) ? request["messages"] : [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (typeof msg !== "object" || msg === null) continue;
    const m = msg as Record<string, unknown>;
    const role = m["role"];

    if (role === "system") {
      // Skip system messages - they become instructions
      continue;
    }

    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m["tool_call_id"],
        output: m["content"],
      });
    } else if (role === "assistant" && Array.isArray(m["tool_calls"])) {
      for (const tc of m["tool_calls"] as Array<Record<string, unknown>>) {
        input.push({
          type: "function_call",
          id: tc["id"],
          call_id: tc["id"],
          name: (tc["function"] as Record<string, unknown>)?.["name"],
          arguments: (tc["function"] as Record<string, unknown>)?.["arguments"],
        });
      }
    } else {
      // OpenCode Zen Responses (and some other Responses backends) reject
      // plain string message content and hang the stream; wrap strings as
      // input_text / output_text parts the way the official client does.
      const raw = m["content"];
      let content: unknown = raw;
      if (typeof raw === "string") {
        content = [
          {
            type: role === "assistant" ? "output_text" : "input_text",
            text: raw,
          },
        ];
      }
      input.push({
        type: "message",
        role,
        content,
      });
    }
  }

  const responses: Record<string, unknown> = {
    model: request["model"],
    input,
  };

  if (request["temperature"] !== undefined) responses["temperature"] = request["temperature"];
  if (request["top_p"] !== undefined) responses["top_p"] = request["top_p"];
  if (request["stream"] !== undefined) responses["stream"] = request["stream"];
  if (request["stop"] !== undefined) responses["stop"] = request["stop"];
  if (request["presence_penalty"] !== undefined)
    responses["presence_penalty"] = request["presence_penalty"];
  if (request["frequency_penalty"] !== undefined)
    responses["frequency_penalty"] = request["frequency_penalty"];
  if (request["user"] !== undefined) responses["user"] = request["user"];
  if (request["seed"] !== undefined) responses["seed"] = request["seed"];
  if (request["tool_choice"] !== undefined) responses["tool_choice"] = request["tool_choice"];
  if (request["parallel_tool_calls"] !== undefined)
    responses["parallel_tool_calls"] = request["parallel_tool_calls"];
  if (request["response_format"] !== undefined)
    responses["text"] = { format: request["response_format"] };
  // The Responses API only understands `effort`/`summary` inside `reasoning`;
  // forwarding chat-style objects verbatim (e.g. OpenRouter's `max_tokens`)
  // would 400 upstream, so whitelist the known keys. Effort is an opaque
  // string (including xhigh/max), matching Chat Completions.
  const reasoningObject = isObject(request["reasoning"]) ? request["reasoning"] : undefined;
  const reasoningEffort =
    forwardedReasoningEffort(reasoningObject?.["effort"]) ??
    forwardedReasoningEffort(request["reasoning_effort"]);
  const reasoningSummary =
    typeof reasoningObject?.["summary"] === "string" ? reasoningObject["summary"] : undefined;
  if (reasoningEffort !== undefined || reasoningSummary !== undefined) {
    responses["reasoning"] = {
      ...(reasoningEffort !== undefined ? { effort: reasoningEffort } : {}),
      ...(reasoningSummary !== undefined ? { summary: reasoningSummary } : {}),
    };
  }

  const maxTokens = request["max_tokens"] ?? request["max_completion_tokens"];
  if (typeof maxTokens === "number") responses["max_output_tokens"] = maxTokens;

  if (Array.isArray(request["tools"])) {
    responses["tools"] = chatToolsToResponsesTools(request["tools"]);
  }

  return responses;
}

function applyRouteBodyExtensions(
  request: Record<string, unknown>,
  route: ResolvedRoute,
): Record<string, unknown> {
  if (route.wireProtocol !== "openai") {
    return request;
  }
  return {
    ...routeBodyDefaultsFor(request, route.openaiBodyDefaults),
    ...request,
    ...(route.openaiBodyExtensions ?? {}),
  };
}

const OUTPUT_CAP_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

/**
 * Route body defaults only fill fields the client left out. An output-token
 * default is skipped entirely when the client set ANY output cap: the client's
 * `max_completion_tokens` must not be overridden by a route `max_tokens`
 * default (the provider prefers `max_tokens` when both are present).
 */
export function routeBodyDefaultsFor(
  request: Record<string, unknown>,
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (defaults === undefined) return {};
  const clientCap = OUTPUT_CAP_FIELDS.some((f) => request[f] !== undefined && request[f] !== null);
  if (!clientCap) return defaults;
  const out: Record<string, unknown> = { ...defaults };
  for (const f of OUTPUT_CAP_FIELDS) delete out[f];
  return out;
}

export function convertResponse(
  response: Record<string, unknown>,
  from: ExecProtocol,
  to: ExecProtocol,
  modelName: string,
  requestData?: Record<string, unknown>,
): Record<string, unknown> {
  if (from === to) return response;
  if (from === "openai" && to === "anthropic")
    return openaiToAnthropicResponse(response, modelName);
  if (from === "anthropic" && to === "openai")
    return anthropicToOpenaiResponse(response, modelName);
  if (from === "openai" && to === "responses") {
    return chatResponseToResponses(response, {
      model: modelName,
      metadata: responseMetadata(requestData),
      parallelToolCalls: responseParallelToolCalls(requestData),
      requestTools: Array.isArray(requestData?.["tools"]) ? requestData["tools"] : undefined,
    });
  }
  if (from === "anthropic" && to === "responses") {
    return chatResponseToResponses(anthropicToOpenaiResponse(response, modelName), {
      model: modelName,
      metadata: responseMetadata(requestData),
      parallelToolCalls: responseParallelToolCalls(requestData),
      requestTools: Array.isArray(requestData?.["tools"]) ? requestData["tools"] : undefined,
    });
  }
  if (from === "responses" && to === "openai")
    return responsesToOpenaiResponse(response, modelName);
  if (from === "responses" && to === "anthropic")
    return openaiToAnthropicResponse(responsesToOpenaiResponse(response, modelName), modelName);
  return response;
}

function responseMetadata(
  request: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const metadata = request?.["metadata"];
  return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : undefined;
}

function responseParallelToolCalls(
  request: Record<string, unknown> | undefined,
): boolean | undefined {
  return typeof request?.["parallel_tool_calls"] === "boolean"
    ? (request["parallel_tool_calls"] as boolean)
    : undefined;
}

function responsesToOpenaiResponse(
  response: Record<string, unknown>,
  modelName: string,
): Record<string, unknown> {
  const normalized = normalizeResponsesResponse(response);
  const output = Array.isArray(normalized["output"]) ? normalized["output"] : [];
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const item of output) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;

    if (obj["type"] === "reasoning") {
      const bits: string[] = [];
      const summary = obj["summary"];
      if (Array.isArray(summary)) {
        for (const part of summary) {
          if (typeof part !== "object" || part === null) continue;
          const summaryPart = part as Record<string, unknown>;
          if (
            summaryPart["type"] === "encrypted_content" ||
            summaryPart["type"] === "reasoning_text"
          )
            continue;
          if (typeof summaryPart["text"] === "string" && summaryPart["text"].length > 0)
            bits.push(summaryPart["text"]);
        }
      }
      if (bits.length === 0 && Array.isArray(obj["content"])) {
        for (const part of obj["content"]) {
          if (typeof part !== "object" || part === null) continue;
          const contentPart = part as Record<string, unknown>;
          if (
            contentPart["type"] === "reasoning_text" &&
            typeof contentPart["text"] === "string" &&
            contentPart["text"].length > 0
          ) {
            bits.push(contentPart["text"]);
          }
        }
      }
      reasoningParts.push(...bits);
    } else if (obj["type"] === "message") {
      const content = obj["content"];
      if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "object" && part !== null) {
            const p = part as Record<string, unknown>;
            if (
              (p["type"] === "output_text" || p["type"] === "text") &&
              typeof p["text"] === "string"
            ) {
              textParts.push(p["text"]);
            }
          }
        }
      } else if (typeof content === "string" && content.length > 0) {
        textParts.push(content);
      }
    } else if (obj["type"] === "output_text" || obj["type"] === "text") {
      if (typeof obj["text"] === "string") textParts.push(obj["text"]);
    } else if (obj["type"] === "function_call") {
      toolCalls.push({
        id: obj["call_id"] ?? obj["id"],
        type: "function",
        function: {
          name: obj["name"],
          arguments: obj["arguments"],
        },
      });
    }
  }

  const usage = normalized["usage"] as Record<string, unknown> | undefined;
  const joinedText =
    textParts.join("") ||
    (typeof normalized["output_text"] === "string" ? normalized["output_text"] : "") ||
    "";
  const finishReason =
    toolCalls.length > 0 ? "tool_calls" : normalized["status"] === "incomplete" ? "length" : "stop";

  return {
    id:
      typeof normalized["id"] === "string" && normalized["id"].length > 0
        ? `chatcmpl_${normalized["id"]}`
        : `chatcmpl_${Date.now()}`,
    object: "chat.completion",
    created:
      typeof normalized["created_at"] === "number"
        ? normalized["created_at"]
        : Math.floor(Date.now() / 1000),
    model:
      typeof normalized["model"] === "string" && normalized["model"].length > 0
        ? normalized["model"]
        : modelName,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: joinedText.length > 0 ? joinedText : null,
          ...(reasoningParts.length > 0
            ? {
                reasoning_content: reasoningParts.join("\n\n"),
                reasoning: reasoningParts.join("\n\n"),
              }
            : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: usage?.["input_tokens"] ?? 0,
      completion_tokens: usage?.["output_tokens"] ?? 0,
      total_tokens: usage?.["total_tokens"] ?? 0,
      ...(cachedTokensFromResponsesUsage(usage) !== undefined
        ? { prompt_tokens_details: { cached_tokens: cachedTokensFromResponsesUsage(usage) } }
        : {}),
    },
  };
}

function cachedTokensFromResponsesUsage(
  usage: Record<string, unknown> | undefined,
): number | undefined {
  const details = usage?.["input_tokens_details"];
  if (typeof details !== "object" || details === null) return undefined;
  const cached = (details as Record<string, unknown>)["cached_tokens"];
  return typeof cached === "number" && Number.isFinite(cached) ? cached : undefined;
}

function normalizeConvertedResponse(
  response: Record<string, unknown>,
  targetProtocol: ExecProtocol,
  modelName: string,
): Record<string, unknown> {
  if (targetProtocol === "anthropic") return response;
  if (targetProtocol === "responses") {
    const now = Math.floor(Date.now() / 1000);
    const normalized: Record<string, unknown> = { ...response };
    if (typeof normalized["id"] !== "string" || normalized["id"].length === 0) {
      normalized["id"] = `resp_${crypto.randomUUID().replace(/-/g, "")}`;
    }
    if (typeof normalized["object"] !== "string" || normalized["object"].length === 0) {
      normalized["object"] = "response";
    }
    if (
      typeof normalized["created_at"] !== "number" ||
      !Number.isFinite(normalized["created_at"])
    ) {
      normalized["created_at"] = now;
    }
    if (typeof normalized["model"] !== "string" || normalized["model"].length === 0) {
      normalized["model"] = modelName;
    }
    return normalized;
  }
  const now = Math.floor(Date.now() / 1000);
  const normalized: Record<string, unknown> = { ...response };
  if (typeof normalized["id"] !== "string" || normalized["id"].length === 0) {
    normalized["id"] = `chatcmpl-${now}`;
  }
  if (typeof normalized["object"] !== "string" || normalized["object"].length === 0) {
    normalized["object"] = "chat.completion";
  }
  if (typeof normalized["created"] !== "number" || !Number.isFinite(normalized["created"])) {
    normalized["created"] = now;
  }
  if (typeof normalized["model"] !== "string" || normalized["model"].length === 0) {
    normalized["model"] = modelName;
  }
  if (Array.isArray(normalized["choices"])) {
    normalized["choices"] = normalized["choices"].map((choice, index) =>
      normalizeOpenAIChoice(choice, index),
    );
  }
  return normalized;
}

function normalizeOpenAIChoice(choice: unknown, index: number): unknown {
  if (typeof choice !== "object" || choice === null || Array.isArray(choice)) return choice;
  const normalized: Record<string, unknown> = { ...(choice as Record<string, unknown>) };
  if (typeof normalized["index"] !== "number" || !Number.isFinite(normalized["index"])) {
    normalized["index"] = index;
  }
  const message = normalized["message"];
  if (typeof message === "object" && message !== null && !Array.isArray(message)) {
    normalized["message"] = normalizeOpenAIMessage(message as Record<string, unknown>);
  }
  return normalized;
}

function normalizeOpenAIMessage(message: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...message };
  if (typeof normalized["role"] !== "string" || normalized["role"].length === 0) {
    normalized["role"] = "assistant";
  }
  const content = normalized["content"];
  if (
    content !== undefined &&
    typeof content !== "string" &&
    !Array.isArray(content) &&
    hasReasoningText(normalized)
  ) {
    normalized["content"] = "";
  }
  // Reasoning / chain-of-thought fields pass through untouched. Promoting
  // reasoning into "content" corrupts real reasoning models (duplicated
  // thinking text in the visible answer), so it is deliberately not done here.
  if (Array.isArray(normalized["tool_calls"])) {
    normalized["tool_calls"] = normalizeToolCalls(normalized["tool_calls"]);
  }
  return normalized;
}

function hasReasoningText(obj: Record<string, unknown>): boolean {
  for (const field of ["reasoning", "reasoning_content"]) {
    const value = obj[field];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

function normalizeToolCalls(toolCalls: unknown[]): Array<Record<string, unknown>> {
  return toolCalls
    .filter(
      (toolCall): toolCall is Record<string, unknown> =>
        typeof toolCall === "object" && toolCall !== null && !Array.isArray(toolCall),
    )
    .map((toolCall, index) => {
      const normalized: Record<string, unknown> = { ...toolCall };
      if (typeof normalized["id"] !== "string" || normalized["id"].length === 0) {
        normalized["id"] = `call_${index}`;
      }
      if (typeof normalized["type"] !== "string" || normalized["type"].length === 0) {
        normalized["type"] = "function";
      }
      const fn = normalized["function"];
      if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) {
        const normalizedFn: Record<string, unknown> = { ...(fn as Record<string, unknown>) };
        if (typeof normalizedFn["name"] !== "string" || normalizedFn["name"].length === 0) {
          normalizedFn["name"] = "tool";
        }
        if (typeof normalizedFn["arguments"] !== "string") {
          normalizedFn["arguments"] = stringifyArguments(normalizedFn["arguments"]);
        }
        normalized["function"] = normalizedFn;
      } else {
        normalized["function"] = { name: "tool", arguments: "" };
      }
      return normalized;
    });
}

function stringifyArguments(value: unknown): string {
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function validateConvertedResponse(
  response: Record<string, unknown>,
  targetProtocol: ExecProtocol,
  route: ResolvedRoute,
): void {
  if (targetProtocol === "anthropic") return;
  if (targetProtocol === "responses") {
    const output = response["output"];
    if (!Array.isArray(output) || output.length === 0) {
      throwBadResponse(route, "missing output", response);
    }
    return;
  }
  const choices = response["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    throwBadResponse(route, "missing choices", response);
  }
  const first = choices[0];
  if (typeof first !== "object" || first === null) {
    throwBadResponse(route, "malformed choice", response);
  }
  const message = (first as Record<string, unknown>)["message"];
  if (typeof message !== "object" || message === null) {
    throwBadResponse(route, "missing assistant message", response);
  }
  const messageObj = message as Record<string, unknown>;
  const content = messageObj["content"];
  const toolCalls = messageObj["tool_calls"];
  const hasText =
    (typeof content === "string" && content.trim().length > 0) ||
    (Array.isArray(content) && content.length > 0);
  const hasReasoning = hasReasoningText(messageObj);
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
  if (!hasText && !hasReasoning && !hasToolCalls) {
    throwBadResponse(route, "empty assistant message", response);
  }
}

function throwBadResponse(
  route: ResolvedRoute,
  reason: string,
  response: Record<string, unknown>,
): never {
  let body: string | undefined;
  try {
    body = JSON.stringify(response).slice(0, 1000);
  } catch {
    body = undefined;
  }
  throw new ProviderAPIError(
    `${route.provider} returned an unusable chat response: ${reason}`,
    502,
    { provider: route.provider, body },
  );
}

// -- Subscription pool accounts -------------------------------------------------

interface PoolAttempt {
  accountId: string;
  /** Undefined for non-pool legacy accounts: refresh-and-retry only. */
  family: PoolFamily | undefined;
  lastHeaders: Headers | undefined;
}

/**
 * Swap an `account:<id>` reference for its live access token right before the
 * upstream call, and observe every response so the pool learns the account's
 * usage windows. Ordinary API keys pass through untouched.
 */
async function preparePoolContext(
  provider: BaseProvider,
  ctx: ProviderCallContext,
  options: { forceRefresh?: boolean } = {},
): Promise<{ ctx: ProviderCallContext; pool: PoolAttempt | undefined }> {
  const ref = ctx.accountRef ?? ctx.apiKey;
  if (!isAccountCredential(ref)) return { ctx, pool: undefined };
  const accountId = parseAccountRef(ref)!;
  // Non-pool legacy accounts (e.g. SuperGrok) still get refresh-and-retry,
  // but no quota bookkeeping.
  const family = poolFamilyOf(provider.config.type, provider.providerName);
  const resolved =
    options.forceRefresh === true
      ? await forceRefreshAccountContext(ctx)
      : await resolveAccountContext(ctx);
  if (resolved === undefined) throw new Error("account is not refreshable");
  const pool: PoolAttempt = { accountId, family, lastHeaders: undefined };
  resolved.onUpstreamResponse = (response) => {
    pool.lastHeaders = response.headers;
    if (family !== undefined && response.status < 400) {
      observeResponseHeaders(accountId, family, response.headers);
    }
  };
  return { ctx: resolved, pool };
}

function poolSucceeded(pool: PoolAttempt | undefined, route: ResolvedRoute): void {
  if (pool === undefined) return;
  recordAccountSuccess(pool.accountId);
  bindSession(route.sessionKey, pool.accountId);
}

function poolFailed(pool: PoolAttempt | undefined, route: ResolvedRoute, error: unknown): void {
  if (pool?.family === undefined || !(error instanceof ProviderAPIError)) return;
  observeUpstreamError(
    pool.accountId,
    pool.family,
    error.status,
    pool.lastHeaders,
    error.body,
    route.model,
  );
}

/** Refresh an OAuth account after a 401; undefined when it cannot be refreshed. */
async function refreshedPoolContext(
  provider: BaseProvider,
  ctx: ProviderCallContext,
): Promise<{ ctx: ProviderCallContext; pool: PoolAttempt | undefined } | undefined> {
  const id = parseAccountRef(ctx.accountRef ?? ctx.apiKey);
  const account = id !== undefined ? getAccount(id) : undefined;
  if (account?.kind !== "oauth" || account.refreshToken === undefined) return undefined;
  try {
    return await preparePoolContext(provider, ctx, { forceRefresh: true });
  } catch (error) {
    log.warn("subscription account refresh after 401 failed", {
      accountId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof ProviderAPIError && error.status === 401;
}

async function callProvider(
  provider: BaseProvider,
  protocol: ExecProtocol,
  request: Record<string, unknown>,
  route: ResolvedRoute,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const baseContext = buildContext(route, signal);
  if (route.nonstreamTimeoutSeconds !== undefined) {
    baseContext.timeoutSeconds = route.nonstreamTimeoutSeconds;
  }
  let { ctx, pool } = await preparePoolContext(provider, baseContext);
  try {
    const result = await callProviderWithContext(provider, protocol, request, route, ctx);
    poolSucceeded(pool, route);
    return result;
  } catch (error) {
    if (pool === undefined) throw error;
    const refreshed = isAuthFailure(error) ? await refreshedPoolContext(provider, ctx) : undefined;
    if (refreshed !== undefined) {
      // An expired or revoked access token: refreshed once, retry once.
      ({ ctx, pool } = refreshed);
      try {
        const result = await callProviderWithContext(provider, protocol, request, route, ctx);
        poolSucceeded(pool, route);
        return result;
      } catch (retryError) {
        poolFailed(pool, route, retryError);
        throw retryError;
      }
    }
    poolFailed(pool, route, error);
    throw error;
  }
}

async function callProviderWithContext(
  provider: BaseProvider,
  protocol: ExecProtocol,
  request: Record<string, unknown>,
  route: ResolvedRoute,
  ctx: ProviderCallContext,
): Promise<Record<string, unknown>> {
  if (protocol === "anthropic") {
    if (provider.callAnthropic === undefined) {
      throw new Error(`Provider '${provider.providerName}' does not support Anthropic protocol`);
    }
    return await provider.callAnthropic(anthropicArgsFor(provider, request, route.model), ctx);
  }
  if (protocol === "responses") {
    if (provider.callResponses === undefined) {
      throw new Error(`Provider '${provider.providerName}' does not support Responses protocol`);
    }
    return await provider.callResponses(
      { ...request, model: route.model } as ResponsesCallArgs,
      ctx,
    );
  }
  if (provider.callOpenAI === undefined) {
    throw new Error(`Provider '${provider.providerName}' does not support OpenAI protocol`);
  }
  return await provider.callOpenAI(
    openaiArgsFromRequest(request, route.model, route.provider),
    ctx,
  );
}

async function* streamProvider(
  provider: BaseProvider,
  protocol: ExecProtocol,
  request: Record<string, unknown>,
  route: ResolvedRoute,
  signal: AbortSignal | undefined,
): AsyncGenerator<string, void, unknown> {
  const baseContext = buildContext(route, signal);
  let { ctx, pool } = await preparePoolContext(provider, baseContext);
  if (pool === undefined) {
    yield* streamProviderWithContext(provider, protocol, request, route, ctx);
    return;
  }
  let emitted = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      for await (const chunk of streamProviderWithContext(
        provider,
        protocol,
        request,
        route,
        ctx,
      )) {
        if (!emitted) {
          emitted = true;
          poolSucceeded(pool, route);
        }
        yield chunk;
      }
      return;
    } catch (error) {
      const refreshed =
        !emitted && attempt === 0 && isAuthFailure(error)
          ? await refreshedPoolContext(provider, ctx)
          : undefined;
      if (refreshed !== undefined) {
        ({ ctx, pool } = refreshed);
        continue;
      }
      poolFailed(pool, route, error);
      throw error;
    }
  }
}

async function* streamProviderWithContext(
  provider: BaseProvider,
  protocol: ExecProtocol,
  request: Record<string, unknown>,
  route: ResolvedRoute,
  ctx: ProviderCallContext,
): AsyncGenerator<string, void, unknown> {
  if (protocol === "anthropic") {
    if (provider.streamAnthropic === undefined) {
      throw new Error(`Provider '${provider.providerName}' does not support Anthropic streaming`);
    }
    yield* provider.streamAnthropic(anthropicArgsFor(provider, request, route.model), ctx);
    return;
  }
  if (protocol === "responses") {
    if (provider.streamResponses === undefined) {
      throw new Error(`Provider '${provider.providerName}' does not support Responses streaming`);
    }
    yield* provider.streamResponses({ ...request, model: route.model } as ResponsesCallArgs, ctx);
    return;
  }
  if (provider.streamOpenAI === undefined) {
    throw new Error(`Provider '${provider.providerName}' does not support OpenAI streaming`);
  }
  yield* provider.streamOpenAI(openaiArgsFromRequest(request, route.model, route.provider), ctx);
}

export async function execute({
  route,
  requestData,
  targetProtocol,
  signal,
  validateResponse = true,
}: ExecuteArgs): Promise<Record<string, unknown>> {
  const sourceProtocol = route.wireProtocol;
  log.debug("executing route", {
    provider: route.provider,
    model: route.model,
    sourceProtocol,
    targetProtocol,
  });

  try {
    const provider = providerRegistry.getProvider(route.provider);
    if (targetProtocol === "decisions" || sourceProtocol === "decisions") {
      return await executeDecisions(provider, route, requestData, targetProtocol, signal);
    }
    const converted = applyRouteBodyExtensions(
      convertRequest(requestData, targetProtocol, sourceProtocol),
      route,
    );
    const response = await callProvider(provider, sourceProtocol, converted, route, signal);
    const modelName =
      typeof requestData["model"] === "string" ? (requestData["model"] as string) : route.model;
    const convertedResponse = normalizeConvertedResponse(
      convertResponse(response, sourceProtocol, targetProtocol, modelName, requestData),
      targetProtocol,
      modelName,
    );
    if (validateResponse) validateConvertedResponse(convertedResponse, targetProtocol, route);
    if (isEmulatedCompaction(requestData, sourceProtocol, targetProtocol)) {
      return toCompactionResponse(convertedResponse);
    }
    return convertedResponse;
  } catch (err) {
    if (err instanceof RouteExecutionError) throw err;
    throw wrapExecError(err, route);
  }
}

export async function* executeStream({
  route,
  requestData,
  targetProtocol,
  signal,
}: ExecuteArgs): AsyncGenerator<string, void, unknown> {
  const sourceProtocol = route.wireProtocol;
  if (targetProtocol === "decisions" || route.wireProtocol === "decisions") {
    throw new RouteExecutionError(
      "Decisions models do not stream; call POST /v1/decisions without streaming",
      {
        statusCode: 400,
      },
    );
  }

  log.debug("executing streaming route", {
    provider: route.provider,
    model: route.model,
    sourceProtocol,
    targetProtocol,
  });

  try {
    const provider = providerRegistry.getProvider(route.provider);
    const converted = applyRouteBodyExtensions(
      convertRequest(requestData, targetProtocol, sourceProtocol),
      route,
    );
    const sourceStream = streamProvider(provider, sourceProtocol, converted, route, signal);
    const modelName =
      typeof requestData["model"] === "string" ? (requestData["model"] as string) : route.model;

    // Same-protocol streams pass through unchanged.
    if (sourceProtocol === targetProtocol) {
      yield* sourceStream;
      return;
    }

    // Chat/Anthropic upstream -> Responses client.
    if (targetProtocol === "responses") {
      const state = createResponsesStreamState(
        modelName,
        undefined,
        Array.isArray(requestData["tools"]) ? requestData["tools"] : undefined,
      );
      // An emulated compaction is answered as one compaction item, so the
      // summary text is collected rather than streamed.
      const compacting = isEmulatedCompaction(requestData, sourceProtocol, targetProtocol);
      const held: string[] = [];
      for await (const chunk of sourceStream) {
        const events =
          sourceProtocol === "anthropic"
            ? anthropicStreamChunkToResponsesEvents(chunk, state)
            : chatStreamChunkToResponsesEvents(chunk, state);
        for (const event of events) {
          if (compacting) held.push(event);
          else yield event;
        }
      }
      for (const event of finalizeResponsesStream(state)) {
        if (compacting) held.push(event);
        else yield event;
      }
      if (compacting) {
        const finished = terminalResponseFromSse(held);
        if (finished === undefined) {
          throw new ProviderAPIError("compaction stream ended without a response", 502, {
            provider: route.provider,
          });
        }
        for (const frame of compactionResponseToSse(toCompactionResponse(finished))) yield frame;
      }
      return;
    }

    // Responses upstream -> Chat Completions client. Aggregate the Responses
    // SSE (gateways often leave output_text null / incomplete terminals) then
    // emit an OpenAI chat.completion.chunk stream. Event-by-event conversion
    // can be added later; correctness for every responses-routed model first.
    if (sourceProtocol === "responses" && targetProtocol === "openai") {
      const aggregate = createResponsesSseAggregateState();
      for await (const frame of sourceStream) {
        for (const line of frame.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice("data:".length).trim();
          if (payload === "" || payload === "[DONE]") continue;
          try {
            aggregateResponsesSseEvent(aggregate, JSON.parse(payload) as Record<string, unknown>);
          } catch {
            // ignore partial / non-JSON frames
          }
        }
      }
      const finalized = finalizeAggregatedResponses(aggregate);
      const chat = responsesToOpenaiResponse(finalized, modelName);
      yield* synthesizeChatCompletionStream(chat);
      return;
    }

    // Responses -> Anthropic: convert via chat then anthropic response stream.
    if (sourceProtocol === "responses" && targetProtocol === "anthropic") {
      const aggregate = createResponsesSseAggregateState();
      for await (const frame of sourceStream) {
        for (const line of frame.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice("data:".length).trim();
          if (payload === "" || payload === "[DONE]") continue;
          try {
            aggregateResponsesSseEvent(aggregate, JSON.parse(payload) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
      }
      const finalized = finalizeAggregatedResponses(aggregate);
      const chat = responsesToOpenaiResponse(finalized, modelName);
      const anthropic = openaiToAnthropicResponse(chat, modelName);
      yield* synthesizeAnthropicMessageStream(anthropic);
      return;
    }

    // Fallback: pass through (should be unreachable for supported pairs).
    yield* sourceStream;
  } catch (err) {
    if (err instanceof RouteExecutionError) throw err;
    throw wrapExecError(err, route);
  }
}

/** Responses client, translated route, and the request asks for a compaction. */
function isEmulatedCompaction(
  requestData: Record<string, unknown>,
  sourceProtocol: ExecProtocol,
  targetProtocol: ExecProtocol,
): boolean {
  return (
    targetProtocol === "responses" &&
    sourceProtocol !== "responses" &&
    hasCompactionTrigger(requestData)
  );
}

/** The `response` object of the terminal event among Responses SSE frames. */
function terminalResponseFromSse(frames: string[]): Record<string, unknown> | undefined {
  for (let i = frames.length - 1; i >= 0; i--) {
    for (const line of (frames[i] ?? "").split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const event = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
        if (
          (event["type"] === "response.completed" || event["type"] === "response.incomplete") &&
          typeof event["response"] === "object" &&
          event["response"] !== null
        ) {
          return event["response"] as Record<string, unknown>;
        }
      } catch {
        // not JSON
      }
    }
  }
  return undefined;
}

async function* synthesizeChatCompletionStream(
  completion: Record<string, unknown>,
): AsyncGenerator<string, void, unknown> {
  const model = typeof completion["model"] === "string" ? completion["model"] : "unknown";
  const id = typeof completion["id"] === "string" ? completion["id"] : `chatcmpl_${Date.now()}`;
  const created =
    typeof completion["created"] === "number"
      ? completion["created"]
      : Math.floor(Date.now() / 1000);
  const choices = Array.isArray(completion["choices"]) ? completion["choices"] : [];
  const first = (choices[0] as Record<string, unknown> | undefined) ?? {};
  const message = (first["message"] as Record<string, unknown> | undefined) ?? {};
  const content = typeof message["content"] === "string" ? message["content"] : "";
  const toolCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : undefined;
  const finish = typeof first["finish_reason"] === "string" ? first["finish_reason"] : "stop";

  const delta: Record<string, unknown> = { role: "assistant" };
  if (content.length > 0) delta["content"] = content;
  if (toolCalls !== undefined) delta["tool_calls"] = toolCalls;
  if (typeof message["reasoning"] === "string") delta["reasoning"] = message["reasoning"];
  if (typeof message["reasoning_content"] === "string") {
    delta["reasoning_content"] = message["reasoning_content"];
  }

  const chunk: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  };
  yield `data: ${JSON.stringify(chunk)}\n\n`;

  const end: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  };
  if (typeof completion["usage"] === "object" && completion["usage"] !== null) {
    end["usage"] = completion["usage"];
  }
  yield `data: ${JSON.stringify(end)}\n\n`;
  yield "data: [DONE]\n\n";
}

async function* synthesizeAnthropicMessageStream(
  message: Record<string, unknown>,
): AsyncGenerator<string, void, unknown> {
  // Minimal Anthropic SSE: message_start, content deltas, message_stop.
  const id = typeof message["id"] === "string" ? message["id"] : `msg_${Date.now()}`;
  const model = typeof message["model"] === "string" ? message["model"] : "unknown";
  yield `event: message_start\ndata: ${JSON.stringify({
    type: "message_start",
    message: { ...message, content: [] },
  })}\n\n`;
  const content = Array.isArray(message["content"]) ? message["content"] : [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    yield `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: i,
      content_block: { type: b["type"] ?? "text", text: "" },
    })}\n\n`;
    if (typeof b["text"] === "string" && b["text"].length > 0) {
      yield `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: i,
        delta: { type: "text_delta", text: b["text"] },
      })}\n\n`;
    }
    yield `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index: i,
    })}\n\n`;
  }
  yield `event: message_delta\ndata: ${JSON.stringify({
    type: "message_delta",
    delta: { stop_reason: message["stop_reason"] ?? "end_turn" },
    usage: message["usage"] ?? {},
  })}\n\n`;
  yield `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
  void id;
  void model;
}

/**
 * Decisions passthrough: only a route configured with wire_protocol
 * "decisions" can serve a decisions request, and a decisions route only serves
 * decisions requests. The body is forwarded as sent with only the model
 * rewritten; the raw upstream response rides back under DECISIONS_RAW_RESPONSE.
 */
async function executeDecisions(
  provider: BaseProvider,
  route: ResolvedRoute,
  requestData: Record<string, unknown>,
  targetProtocol: ExecProtocol,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  if (targetProtocol !== "decisions") {
    throw new DecisionsProtocolMismatchError(
      "Model '" +
        route.sourceLogicalModel +
        "' is a decisions model; call POST /v1/decisions instead",
      400,
      { provider: route.provider },
    );
  }
  if (route.wireProtocol !== "decisions") {
    throw new DecisionsProtocolMismatchError(
      "Route " +
        route.provider +
        "/" +
        route.model +
        " is not a decisions route (wire_protocol '" +
        route.wireProtocol +
        "')",
      400,
      { provider: route.provider },
    );
  }
  if (provider.callDecisions === undefined) {
    throw new DecisionsProtocolMismatchError(
      "Provider '" + provider.providerName + "' does not support the Decisions protocol",
      400,
      { provider: route.provider },
    );
  }
  const baseContext = buildContext(route, signal);
  if (route.nonstreamTimeoutSeconds !== undefined) {
    baseContext.timeoutSeconds = route.nonstreamTimeoutSeconds;
  }
  let { ctx, pool } = await preparePoolContext(provider, baseContext);
  const args = { ...requestData, model: route.model } as DecisionsCallArgs;
  try {
    let raw: DecisionsRawResponse;
    try {
      raw = await provider.callDecisions(args, ctx);
    } catch (error) {
      const refreshed =
        pool !== undefined && isAuthFailure(error)
          ? await refreshedPoolContext(provider, ctx)
          : undefined;
      if (refreshed === undefined) throw error;
      ({ ctx, pool } = refreshed);
      raw = await provider.callDecisions(args, ctx);
    }
    poolSucceeded(pool, route);
    return { [DECISIONS_RAW_RESPONSE]: raw };
  } catch (error) {
    poolFailed(pool, route, error);
    throw error;
  }
}

function wrapExecError(err: unknown, route: ResolvedRoute): RouteExecutionError {
  if (err instanceof ProviderTimeoutError) {
    return new RouteExecutionError(
      `Provider ${route.provider}/${route.model} timed out after ${Math.round(err.timeoutMs / 1000)}s`,
      { statusCode: 504, cause: err },
    );
  }
  if (err instanceof ProviderAPIError) {
    return new RouteExecutionError(
      `Provider ${route.provider}/${route.model} failed: ${err.message}`,
      { statusCode: err.status, cause: err },
    );
  }
  if (err instanceof Error) {
    return new RouteExecutionError(
      `Provider ${route.provider}/${route.model} failed: ${err.message}`,
      { cause: err },
    );
  }
  return new RouteExecutionError(
    `Provider ${route.provider}/${route.model} failed: ${String(err)}`,
    { cause: err },
  );
}
