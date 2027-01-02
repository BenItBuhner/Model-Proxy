import { chatConfig, ConnectRouter } from "../../connect/router.ts";
import { available } from "../../connect/runtime.ts";
import {
  retiredModelInfo,
  retiredModelMessage,
  RETIRED_MODEL_CODE,
  RETIRED_MODEL_STATUS,
} from "../../config/retired-models.ts";
import { parsePositiveInt } from "../../shared/utils.ts";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  OpenAIChatCompletionRequest,
  OpenAIResponsesRequest,
} from "@model-proxy/contracts/schemas/openai-wire.ts";
import { RoutingError, type ModelRoutingConfig } from "@model-proxy/contracts/schemas/routing.ts";
import {
  ConfigNotFoundError,
  ConfigParseError,
  ConfigValidationError,
  modelConfigLoader,
} from "../../config/model-loader.ts";
import {
  chatResponseToResponses,
  chatStreamChunkToResponsesEvents,
  createResponsesStreamState,
  finalizeResponsesStream,
  responsesStreamStateToChatResponse,
  responsesRequestToChat,
  responsesInputItemsForStorage,
  normalizeResponsesResponse,
  aggregateResponsesSseEvent,
  createResponsesSseAggregateState,
  finalizeAggregatedResponses,
} from "../../format/responses.ts";
import { compactEndpointOutput } from "../../format/compaction.ts";
import {
  getGlobalResponseStore,
  previousResponseNotFoundError,
} from "../../format/response-store.ts";
import { createLogger } from "../../observability/logger.ts";
import { emit, nowIso, runWithRequestContext } from "../../observability/request-context.ts";
import { StreamUsageTracker } from "../../observability/stream-usage.ts";
import { RouteExecutionError } from "../../providers/errors.ts";
import { EnforceRouter, EnforceValidationError } from "../../routing/enforce/index.ts";
import {
  buildLogicalModelListEntry,
  buildOpenAIModelListEntry,
  SYSTEM_DEFAULT_CONTEXT_WINDOW,
} from "../../routing/context-window.ts";
import {
  AccessDeniedError,
  assertCanUseLogicalModel,
  canListModel,
} from "../../policy/access-control.ts";
import { FallbackRouter, type ServedRouteInfo } from "../../routing/fallback.ts";
import { getProviderWireProtocol } from "../../providers/provider-helpers.ts";
// Fusion is an optional module: only type imports are static; the runtime
// implementation is loaded lazily when a fusion-enabled model is requested.
import type { FusionRouter } from "../../routing/fusion/fusion-router.ts";
import type { FusionRequestContext } from "../../routing/fusion/types.ts";
import {
  buildUpstreamExtraHeaders,
  captureClientHeaders,
  completionPersistenceForRequest,
  fusionUsageFromTrace,
  shouldPersistCompletion,
} from "./route-helpers.ts";
import { principal, requireAuth } from "../auth.ts";
import { formatOpenAIError } from "../error-formatters.ts";
import {
  recordRequestAbort,
  recordRequestFinish,
  recordRequestProgress,
  reserveAndRecordRequestStart,
} from "../request-log.ts";
import type { PrivacyContext } from "../../privacy/context.ts";
import {
  createPrivacyStreamProcessor,
  privacyBlockedResponse,
  privacyContextForRequest,
  requestToolsFromRequest,
  sealVaultBlob,
} from "../../privacy/integration.ts";

const log = createLogger("routes.openai");
const MAX_CAPTURED_STREAM_CHARS = parsePositiveInt(process.env.STREAM_CAPTURE_MAX_CHARS) ?? 250_000;
const STREAM_HEARTBEAT_MS = parsePositiveInt(process.env.STREAM_HEARTBEAT_MS) ?? 5_000;
const NONSTREAM_KEEPALIVE_MS = parsePositiveInt(process.env.NONSTREAM_KEEPALIVE_MS) ?? 15_000;

/**
 * Slow upstreams can hit a CDN's origin timeout on non-stream requests. Models
 * can opt into early response headers and whitespace keepalives with
 * `nonstream_keepalive`.
 */
export function wantsNonStreamKeepalive(mc: ModelRoutingConfig): boolean {
  return mc.nonstream_keepalive ?? false;
}

/**
 * If the response is ready within NONSTREAM_KEEPALIVE_MS it is returned untouched (real status codes). Otherwise
 * 200 + application/json headers go out immediately and a single space is dripped every NONSTREAM_KEEPALIVE_MS
 * (leading whitespace is valid JSON), followed by the final JSON body. An error that happens after the headers
 * were sent is delivered as the usual OpenAI `{"error":{...}}` JSON body (status stays 200; the real HTTP status is added as
 * `error.status`).
 */
export async function respondNonStreamWithKeepalive(
  work: () => Promise<Response>,
  enabled: boolean,
  extraHeaders: Record<string, string>,
  intervalMs: number = NONSTREAM_KEEPALIVE_MS,
  sanitize?: (text: string) => string,
): Promise<Response> {
  const pending = work();
  if (!enabled) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), intervalMs);
  });
  const first = await Promise.race([pending, early]);
  clearTimeout(timer);
  if (first) return first;

  const enc = new TextEncoder();
  let drip: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const put = (chunk: string): boolean => {
        if (closed) return false;
        try {
          ctrl.enqueue(enc.encode(chunk));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      put(" ");
      drip = setInterval(() => {
        if (!put(" ")) clearInterval(drip);
      }, intervalMs);
      pending
        .then(async (res) => {
          const text = await res.text();
          if (res.ok || text.trim().startsWith("{")) {
            if (!res.ok) {
              try {
                const body = JSON.parse(text) as Record<string, unknown>;
                const e = body["error"];
                if (e && typeof e === "object" && !("status" in e))
                  (e as Record<string, unknown>)["status"] = res.status;
                put(JSON.stringify(body));
                return;
              } catch {
                /* fall through */
              }
            }
            put(text);
          } else {
            put(
              JSON.stringify(
                formatOpenAIError(
                  res.status || 502,
                  sanitize !== undefined
                    ? sanitize(text.slice(0, 500)) || "upstream error"
                    : text.slice(0, 500) || "upstream error",
                  "api_error",
                ),
              ),
            );
          }
        })
        .catch((err: unknown) => {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = sanitize !== undefined ? sanitize(rawMessage) : rawMessage;
          put(
            JSON.stringify(
              formatOpenAIError(
                500,
                `Error processing request: ${message}`,
                "internal_server_error",
              ),
            ),
          );
        })
        .finally(() => {
          clearInterval(drip);
          if (!closed) {
            closed = true;
            try {
              ctrl.close();
            } catch {
              /* client gone */
            }
          }
        });
    },
    cancel() {
      closed = true;
      clearInterval(drip);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Nonstream-Keepalive": "1",
      ...extraHeaders,
    },
  });
}

function routingErrorStatus(err: RoutingError): {
  status: ContentfulStatusCode;
  type: "service_unavailable" | "gateway_timeout";
} {
  const statuses = err.errors
    .map((entry) => entry["status_code"])
    .filter((status): status is number => typeof status === "number");
  if (statuses.length > 0 && statuses.every((status) => status === 504)) {
    return { status: 504, type: "gateway_timeout" };
  }
  return { status: 503, type: "service_unavailable" };
}

/**
 * Resolve a RoutingError to the client-facing status/type/message/code. When
 * every route failure collapses to one actionable cause (e.g. an
 * authentication/usage rejection or an oversized payload), surface that
 * specific error verbatim instead of an opaque "all routes failed" 503 with a
 * null code.
 */
function resolveRoutingErrorResponse(
  err: RoutingError,
  model: string,
): {
  status: ContentfulStatusCode;
  type: string;
  message: string;
  code: string | undefined;
  retryAfterSeconds?: number;
} {
  const dominant = err.dominantError();
  if (dominant !== undefined) {
    const retryAfterSeconds =
      dominant.status === 429
        ? (dominant.retryAfterSeconds ?? 30)
        : dominant.status === 503
          ? err.retryAfterSeconds
          : undefined;
    return {
      status: dominant.status as ContentfulStatusCode,
      type: STATUS_TYPE_MAP[dominant.status] ?? "api_error",
      message: dominant.message,
      code: dominant.code,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }
  const { status, type } = routingErrorStatus(err);
  return {
    status,
    type,
    message: `All routes failed for model '${model}': ${err.summary()}`,
    code: undefined,
    ...(status === 503 && err.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: err.retryAfterSeconds }
      : {}),
  };
}

/**
 * Expose the planned route (and any text-only routes skipped for an image
 * request). No prompt-size estimate is computed or reported.
 */
function contextRoutingHeaders(
  fallback: FallbackRouter,
  model: string,
  requestDict: Record<string, unknown>,
  p: Parameters<FallbackRouter["planContextRouting"]>[2],
): Record<string, string> {
  try {
    const plan = fallback.planContextRouting(model, requestDict, p);
    const out: Record<string, string> = {};
    if (plan.plannedRoute !== undefined) {
      out["X-Model-Proxy-Context-Route"] =
        `${plan.plannedRoute.sourceModel}:${plan.plannedRoute.provider}/${plan.plannedRoute.model}`;
      if (plan.plannedRoute.contextWindow !== undefined) {
        out["X-Model-Proxy-Context-Window"] = String(plan.plannedRoute.contextWindow);
      }
    }
    if (plan.multimodalSkipped.length > 0) {
      out["X-Model-Proxy-Image-Skipped"] = plan.multimodalSkipped
        .map((sk) => `${sk.provider}/${sk.model}`)
        .join(", ");
    }
    return out;
  } catch {
    return {};
  }
}

const ROUTE_HEADER = "X-Model-Proxy-Context-Route";
const ROUTE_WINDOW_HEADER = "X-Model-Proxy-Context-Window";

/** `<logical>:<provider>/<model>` label for the route that actually served. */
export function formatServedRoute(served: ServedRouteInfo): string {
  return `${served.sourceModel}:${served.provider}/${served.model}`;
}

/**
 * Response headers naming the upstream that actually served the request.
 * The planned primary route is never reported here: a fallback that answered
 * is what the client sees. When the serving route is not known yet (streaming
 * header deadline passed) the route headers are omitted and
 * `X-Model-Proxy-Route-Pending: 1` is set; the served route is then announced
 * in-band as an SSE comment (`: model-proxy-route ...`).
 */
export function servedRouteHeaders(served: ServedRouteInfo | undefined): Record<string, string> {
  if (served === undefined) return { "X-Model-Proxy-Route-Pending": "1" };
  const out: Record<string, string> = {
    [ROUTE_HEADER]: formatServedRoute(served),
    "X-Model-Proxy-Route-Fallback": served.isFallback ? "1" : "0",
  };
  if (served.contextWindow !== undefined) out[ROUTE_WINDOW_HEADER] = String(served.contextWindow);
  return out;
}

function withoutPlannedRouteHeaders(headers: Record<string, string>): Record<string, string> {
  const out = { ...headers };
  delete out[ROUTE_HEADER];
  delete out[ROUTE_WINDOW_HEADER];
  return out;
}

/**
 * Max wait for the serving route before stream headers go out. Default 75 s
 * covers two 30 s TTFT cutoffs plus a fallback's first token, and stays
 * under Cloudflare's 100 s first-byte limit.
 */
function routeHeaderWaitMs(): number {
  const raw = Number(process.env.MODEL_PROXY_ROUTE_HEADER_WAIT_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 90_000) : 75_000;
}

const STATUS_TYPE_MAP: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  408: "timeout_error",
  413: "request_too_large",
  422: "invalid_request_error",
  429: "rate_limit_error",
  502: "bad_gateway",
  503: "service_unavailable",
  504: "gateway_timeout",
};

/**
 * Build the full chat-message array that should be stored for a response:
 * the chat body messages plus the assistant response message(s).
 */
function buildStoredMessages(
  chatMessages: Array<Record<string, unknown>>,
  chatResponse: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const messages = [...chatMessages];
  const choices = Array.isArray(chatResponse["choices"]) ? chatResponse["choices"] : [];
  for (const choice of choices) {
    if (typeof choice === "object" && choice !== null) {
      const msg = (choice as Record<string, unknown>)["message"];
      if (typeof msg === "object" && msg !== null) {
        messages.push(msg as Record<string, unknown>);
      }
    }
  }
  return messages;
}

function responsesResponseToChatResponse(
  response: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = normalizeResponsesResponse(response);
  const output = Array.isArray(normalized["output"]) ? normalized["output"] : [];
  const textParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  for (const raw of output) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (item["type"] === "message" && Array.isArray(item["content"])) {
      for (const rawPart of item["content"] as unknown[]) {
        if (typeof rawPart !== "object" || rawPart === null || Array.isArray(rawPart)) continue;
        const part = rawPart as Record<string, unknown>;
        if (
          (part["type"] === "output_text" || part["type"] === "text") &&
          typeof part["text"] === "string"
        ) {
          textParts.push(part["text"]);
        }
      }
    } else if (item["type"] === "output_text" || item["type"] === "text") {
      if (typeof item["text"] === "string") textParts.push(item["text"]);
    } else if (item["type"] === "function_call") {
      toolCalls.push({
        id: item["call_id"] ?? item["id"],
        type: "function",
        function: {
          name: item["name"],
          arguments: item["arguments"] ?? "",
        },
      });
    }
  }
  // Prefer synthesized output_text when parts were empty but the field was filled.
  const joined =
    textParts.join("") ||
    (typeof normalized["output_text"] === "string" ? normalized["output_text"] : "");
  const message: Record<string, unknown> = {
    role: "assistant",
    // Chat Completions clients expect a string (or null), not content-part arrays.
    content: joined.length > 0 ? joined : null,
  };
  if (toolCalls.length > 0) message["tool_calls"] = toolCalls;
  const usage = normalized["usage"];
  return {
    id: typeof normalized["id"] === "string" ? normalized["id"] : `chatcmpl_${crypto.randomUUID()}`,
    object: "chat.completion",
    created:
      typeof normalized["created_at"] === "number"
        ? normalized["created_at"]
        : Math.floor(Date.now() / 1000),
    model: normalized["model"],
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          normalized["status"] === "incomplete"
            ? "length"
            : toolCalls.length > 0
              ? "tool_calls"
              : "stop",
      },
    ],
    ...(typeof usage === "object" && usage !== null
      ? {
          usage: {
            prompt_tokens: (usage as Record<string, unknown>)["input_tokens"] ?? 0,
            completion_tokens: (usage as Record<string, unknown>)["output_tokens"] ?? 0,
            total_tokens: (usage as Record<string, unknown>)["total_tokens"] ?? 0,
          },
        }
      : {}),
  };
}

function foldResponsesSseChunk(
  state: ReturnType<typeof createResponsesSseAggregateState>,
  chunk: string,
): void {
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      aggregateResponsesSseEvent(state, parsed);
    } catch {
      // Partial or provider-specific SSE frames are ignored here.
    }
  }
}

function clientRequestedUsageChunks(request: Record<string, unknown>): boolean {
  const options = request["stream_options"];
  if (typeof options !== "object" || options === null) return false;
  return (options as Record<string, unknown>)["include_usage"] === true;
}

/**
 * True only when every data event in the chunk is a usage-only chunk (usage
 * object present, no choices) and nothing else - [DONE], content deltas, or
 * non-JSON payloads - rides along. Skipping is all-or-nothing per enqueued
 * chunk, so anything that must reach the client forces a forward.
 */
function isUsageOnlySseChunk(chunk: string): boolean {
  let usageOnlyEvents = 0;
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload.length === 0) continue;
    if (payload === "[DONE]") return false;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (typeof parsed !== "object" || parsed === null) return false;
      if (typeof parsed["usage"] !== "object" || parsed["usage"] === null) return false;
      const choices = parsed["choices"];
      if (Array.isArray(choices) && choices.length > 0) return false;
      usageOnlyEvents += 1;
    } catch {
      // Not JSON - forward untouched.
      return false;
    }
  }
  return usageOnlyEvents > 0;
}

function responseOwnerId(p: ReturnType<typeof principal>): string | undefined {
  return p?.userId ?? p?.id;
}

export function createOpenAIRoutes(): Hono {
  const app = new Hono();
  // Scope auth to OpenAI-only paths so this router does not gate
  // admin/auth/health endpoints when mounted at root.
  app.use("/v1/models", requireAuth({ allowSession: true }));
  app.use("/v1/chat/*", requireAuth({ allowSession: true }));
  app.use("/v1/responses", requireAuth({ allowSession: true }));
  app.use("/v1/responses/*", requireAuth({ allowSession: true }));

  app.get("/v1/models", async (c) => {
    const p = principal(c);
    const local = modelConfigLoader.getAvailableModels();
    const remote = available();
    const models = [...new Set([...local, ...remote.map((x) => x.route.logical)])].filter((name) =>
      canListModel(p, name),
    );
    const data = await Promise.all(
      models.map(async (name) => {
        try {
          if (!local.includes(name))
            return buildOpenAIModelListEntry(
              name,
              remote.find((x) => x.route.logical === name)?.route.context ??
                SYSTEM_DEFAULT_CONTEXT_WINDOW,
              "mp-connect",
            );
          return await buildLogicalModelListEntry(name);
        } catch (err) {
          log.warn("failed to resolve model for listing", {
            name,
            err: String(err),
          });
          return buildOpenAIModelListEntry(name, SYSTEM_DEFAULT_CONTEXT_WINDOW, "unknown");
        }
      }),
    );
    return c.json({ object: "list", data });
  });

  app.post("/v1/chat/completions", async (c) => handleChatCompletions(c, "/v1/chat/completions"));

  app.post("/v1/chat/completions/stream", async (c) =>
    handleChatCompletions(c, "/v1/chat/completions/stream", { forceStream: true }),
  );

  // Inside the request context so the request log records the serving
  // route and the verbose trace sees every attempt (as chat completions do).
  app.post("/v1/responses", async (c) =>
    runWithRequestContext(c.get("requestId"), () => handleResponsesNative(c, "/v1/responses")),
  );

  // Standalone compaction (OpenAI's `/v1/responses/compact`, Codex remote
  // compaction v1). Runs as a compaction-trigger turn: native routes compact
  // server-side, every other route gets the proxy's summary.
  app.post("/v1/responses/compact", async (c) =>
    runWithRequestContext(c.get("requestId"), () =>
      handleResponsesNative(c, "/v1/responses/compact", { compact: true }),
    ),
  );

  app.get("/v1/responses/:responseId", (c) => {
    const responseId = c.req.param("responseId");
    const entry = getGlobalResponseStore().get(responseId, responseOwnerId(principal(c)));
    if (entry === undefined) {
      return c.json(previousResponseNotFoundError(responseId), 404);
    }
    return c.json(entry.response);
  });

  app.delete("/v1/responses/:responseId", (c) => {
    const responseId = c.req.param("responseId");
    const store = getGlobalResponseStore();
    const ownerId = responseOwnerId(principal(c));
    if (store.get(responseId, ownerId) === undefined) {
      return c.json(previousResponseNotFoundError(responseId), 404);
    }
    store.delete(responseId, ownerId);
    return c.json({ id: responseId, object: "response", deleted: true });
  });

  return app;
}

/** First-class Responses route. The router may use native Responses upstreams or
 * convert the request through the existing OpenAI/Anthropic provider paths. */
async function handleResponsesNative(
  c: Context,
  endpointPath: string,
  options: { compact?: boolean } = {},
): Promise<Response> {
  const requestId = c.get("requestId");
  const p = principal(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(formatOpenAIError(400, "Invalid JSON body", "invalid_request_error"), 400);
  }
  const parsed = OpenAIResponsesRequest.safeParse(body);
  if (!parsed.success) {
    return c.json(
      formatOpenAIError(400, `Invalid request: ${parsed.error.message}`, "invalid_request_error"),
      400,
    );
  }

  const inputRequest = parsed.data as Record<string, unknown>;
  const storeEnabled = inputRequest["store"] !== false;
  const effectiveRequest = { ...inputRequest };
  let previousVaultBlob: string | undefined;
  const previousId =
    typeof inputRequest["previous_response_id"] === "string"
      ? inputRequest["previous_response_id"]
      : undefined;
  if (previousId !== undefined) {
    const previous = getGlobalResponseStore().get(previousId, responseOwnerId(p));
    if (previous === undefined) {
      return c.json(previousResponseNotFoundError(previousId), 400);
    }
    previousVaultBlob = previous.vaultBlob;
    // Rehydrate locally so the same semantics work for native Responses,
    // OpenAI-compatible, and Anthropic upstreams alike.
    effectiveRequest["input"] = previous.inputItems ?? previous.messages;
    const currentInput = inputRequest["input"];
    if (currentInput !== undefined) {
      const history = Array.isArray(effectiveRequest["input"])
        ? [...(effectiveRequest["input"] as unknown[])]
        : [effectiveRequest["input"]];
      const additions = Array.isArray(currentInput) ? currentInput : [currentInput];
      effectiveRequest["input"] = [...history, ...additions];
    }
    delete effectiveRequest["previous_response_id"];
  }

  const model = effectiveRequest["model"];
  if (typeof model !== "string" || model.length === 0) {
    return c.json(formatOpenAIError(400, "model is required", "invalid_request_error"), 400);
  }
  let requestDict = { ...effectiveRequest };
  let compactSource: Record<string, unknown> | undefined;
  if (options.compact === true) {
    compactSource = { ...requestDict };
    const input = requestDict["input"];
    const items = Array.isArray(input)
      ? [...(input as unknown[])]
      : input === undefined || input === null
        ? []
        : [typeof input === "string" ? { type: "message", role: "user", content: input } : input];
    requestDict["input"] = [...items, { type: "compaction_trigger" }];
    requestDict["stream"] = false;
    requestDict["store"] = false;
  }
  const isStream = requestDict["stream"] === true;
  try {
    assertCanUseLogicalModel(p, model);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return c.json(
        formatOpenAIError(404, `Model '${model}' not found`, "invalid_request_error"),
        404,
      );
    }
    throw err;
  }
  let modelConfig: ModelRoutingConfig;
  try {
    modelConfig = chatConfig(model);
  } catch (err) {
    if (err instanceof ConfigNotFoundError) {
      const retired = retiredModelInfo(model);
      if (retired !== undefined) {
        return c.json(
          formatOpenAIError(
            RETIRED_MODEL_STATUS,
            retiredModelMessage(model, retired),
            "invalid_request_error",
            RETIRED_MODEL_CODE,
          ),
          RETIRED_MODEL_STATUS,
        );
      }
    }
    if (
      err instanceof ConfigNotFoundError ||
      err instanceof ConfigParseError ||
      err instanceof ConfigValidationError
    ) {
      return c.json(
        formatOpenAIError(
          400,
          `Model '${model}' not found in routing configuration`,
          "invalid_request_error",
        ),
        400,
      );
    }
    throw err;
  }

  const privacy = privacyContextForRequest(c, {
    requestId,
    model,
    modelConfig,
    requestDict,
    ...(p !== undefined ? { principalId: p.userId ?? p.id } : {}),
    ...(previousVaultBlob !== undefined ? { previousVaultBlob } : {}),
  });
  let requestTools: unknown[] | undefined;
  if (privacy !== undefined) {
    await privacy.prepareRequest(requestDict);
    const sanitizedRequest = privacy.sanitizeRequest(requestDict, "responses");
    if (sanitizedRequest.blocked !== undefined) {
      return privacyBlockedResponse(c, "responses", sanitizedRequest.blocked);
    }
    requestDict = sanitizedRequest.request;
    requestTools = requestToolsFromRequest(requestDict);
    if (compactSource !== undefined) {
      compactSource = privacy.sanitizeForStorage(compactSource, {
        recordFindings: false,
      }) as Record<string, unknown>;
    }
  }

  const hasNativeResponsesRoute = modelConfig.model_routings.some((routing) => {
    if (routing.wire_protocol === "responses") return true;
    if (routing.wire_protocol !== undefined) return false;
    try {
      return getProviderWireProtocol(routing.provider) === "responses";
    } catch {
      return false;
    }
  });
  if (requestDict["background"] === true && !hasNativeResponsesRoute) {
    return c.json(
      formatOpenAIError(
        400,
        "background Responses are only supported by native Responses routes",
        "invalid_request_error",
      ),
      400,
    );
  }
  if (requestDict["conversation"] !== undefined && !hasNativeResponsesRoute) {
    return c.json(
      formatOpenAIError(
        400,
        "conversation state is only supported by native Responses routes",
        "invalid_request_error",
      ),
      400,
    );
  }

  if (modelConfig.fusion?.enabled === true) {
    return handleResponsesFusion(
      c,
      requestDict,
      model,
      modelConfig,
      isStream,
      endpointPath,
      privacy,
    );
  }

  const limitDecision = reserveAndRecordRequestStart(p, {
    requestId,
    endpoint: endpointPath,
    method: "POST",
    requestedModel: model,
    resolvedModel: model,
    wireProtocol: "responses",
    isStreaming: isStream,
    enforceMode: false,
    requestBody: requestDict,
    persistCompletions: completionPersistenceForRequest(p, undefined),
    userId: p?.userId,
    apiKeyId: p?.apiKeyId,
    principalRole: p?.role,
    ownerBypass: p?.ownerBypass,
  });
  if (!limitDecision.allowed) {
    return c.json(
      formatOpenAIError(429, limitDecision.reason ?? "Rate limit exceeded", "rate_limit_exceeded"),
      429,
    );
  }
  emit({
    type: "request.started",
    at: nowIso(),
    protocol: "responses",
    endpoint: endpointPath,
    model,
    stream: isStream,
    enforceEnabled: false,
  });

  const fallback = new ConnectRouter({ principal: p, clientHeaders: captureClientHeaders(c) });
  const extraHeaders = buildUpstreamExtraHeaders(c);
  const cancelled = new AbortController();
  const signal = AbortSignal.any([c.req.raw.signal, cancelled.signal]);

  if (isStream) {
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled.abort();
      },
      async start(controller) {
        const encoder = new TextEncoder();
        let clientGone = false;
        const safeEnqueue = (text: string): boolean => {
          if (clientGone) return false;
          try {
            controller.enqueue(encoder.encode(text));
            return true;
          } catch {
            clientGone = true;
            return false;
          }
        };
        let completed: Record<string, unknown> | undefined;
        const aggregate = createResponsesSseAggregateState();
        const started = performance.now();
        // SSE comment heartbeats while slow upstreams queue / retry, so
        // Cloudflare (100 s) and client idle timers never see a silent socket.
        safeEnqueue(`: keep-alive ${Date.now()}\n\n`);
        const heartbeat = setInterval(() => {
          if (!safeEnqueue(`: keep-alive ${Date.now()}\n\n`)) clearInterval(heartbeat);
        }, STREAM_HEARTBEAT_MS);
        try {
          const privacyStream =
            privacy !== undefined
              ? createPrivacyStreamProcessor(privacy, "responses", requestTools)
              : undefined;
          const privacyStorageStream =
            privacy !== undefined && privacy.policy.storage.redactResponseStore
              ? createPrivacyStreamProcessor(privacy, "responses", requestTools, {
                  rehydrate: false,
                  recordFindings: false,
                  direction: "storage",
                })
              : undefined;
          const generator = fallback.streamWithFallback({
            logicalModel: model,
            requestData: requestDict,
            targetProtocol: "responses",
            extraHeaders,
            ...(signal !== undefined ? { signal } : {}),
            ...(p !== undefined ? { principal: p } : {}),
          });
          for await (const chunk of generator) {
            if (privacyStorageStream !== undefined) {
              for (const storageChunk of privacyStorageStream.push(chunk))
                foldResponsesSseChunk(aggregate, storageChunk);
            } else {
              foldResponsesSseChunk(aggregate, chunk);
            }
            const outChunks = privacyStream !== undefined ? privacyStream.push(chunk) : [chunk];
            for (const outChunk of outChunks) {
              if (!safeEnqueue(outChunk)) break;
              recordRequestProgress({
                requestId,
                streamBytes: Buffer.byteLength(outChunk, "utf8"),
                streamChunkCount: 1,
              });
            }
            if (privacy?.blocked !== undefined) break;
          }
          if (privacyStorageStream !== undefined) {
            for (const storageChunk of await privacyStorageStream.finishAsync())
              foldResponsesSseChunk(aggregate, storageChunk);
          }
          if (privacyStream !== undefined) {
            for (const outChunk of await privacyStream.finishAsync()) {
              if (!safeEnqueue(outChunk)) break;
              recordRequestProgress({
                requestId,
                streamBytes: Buffer.byteLength(outChunk, "utf8"),
                streamChunkCount: 1,
              });
            }
          }
          clearInterval(heartbeat);
          if (privacy?.blocked !== undefined) {
            try {
              controller.close();
            } catch {
              // stream already errored/cancelled
            }
            const totalMs = Math.round(performance.now() - started);
            recordRequestFinish({
              requestId,
              responseStatus: privacy.blocked.status,
              responseTimeMs: totalMs,
              errorMessage: privacy.blocked.message,
              errorType: "PrivacyBlocked",
            });
            emit({
              type: "request.finished",
              at: nowIso(),
              status: privacy.blocked.status,
              totalMs,
              errorMessage: privacy.blocked.message,
              errorType: "PrivacyBlocked",
            });
            return;
          }
          if (aggregate.terminal !== undefined) {
            completed = finalizeAggregatedResponses(aggregate);
          }
          if (storeEnabled && completed !== undefined && typeof completed["id"] === "string") {
            const responseStoreResponse =
              privacy !== undefined
                ? (privacy.sanitizeForResponseStore(completed, {
                    recordFindings: false,
                  }) as Record<string, unknown>)
                : completed;
            const chatRequest = responsesRequestToChat(requestDict);
            const chatResponse = responsesResponseToChatResponse(responseStoreResponse);
            const vaultBlob = privacy !== undefined ? sealVaultBlob(privacy) : undefined;
            getGlobalResponseStore().set({
              id: responseStoreResponse["id"] as string,
              ownerId: responseOwnerId(p),
              model,
              createdAt:
                typeof responseStoreResponse["created_at"] === "number"
                  ? responseStoreResponse["created_at"]
                  : Math.floor(Date.now() / 1000),
              status:
                typeof responseStoreResponse["status"] === "string"
                  ? responseStoreResponse["status"]
                  : "completed",
              messages: buildStoredMessages(
                (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
                chatResponse,
              ),
              inputItems: responsesInputItemsForStorage(requestDict, responseStoreResponse),
              response: responseStoreResponse,
              ...(vaultBlob !== undefined ? { vaultBlob } : {}),
              store: true,
            });
          }
          try {
            controller.close();
          } catch {
            // stream already errored/cancelled
          }
          const totalMs = Math.round(performance.now() - started);
          // Pass the final `response.completed` payload so analytics record
          // real usage (including cached input tokens) instead of estimates.
          recordRequestFinish({
            requestId,
            responseStatus: 200,
            responseTimeMs: totalMs,
            ...(completed !== undefined
              ? {
                  responseBody:
                    privacy !== undefined
                      ? privacy.sanitizeForStorage(completed, { recordFindings: false })
                      : completed,
                }
              : {}),
          });
          emit({ type: "request.finished", at: nowIso(), status: 200, totalMs });
        } catch (err) {
          clearInterval(heartbeat);
          const resolved =
            err instanceof RoutingError ? resolveRoutingErrorResponse(err, model) : undefined;
          const status =
            resolved?.status ??
            (err instanceof RouteExecutionError ? (err.statusCode ?? 502) : 500);
          const rawMessage =
            resolved?.message ?? (err instanceof Error ? err.message : String(err));
          const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
          safeEnqueue(
            `event: error\ndata: ${JSON.stringify({ type: "error", error: { message, ...(resolved?.type !== undefined ? { type: resolved.type } : {}), ...(resolved?.code !== undefined ? { code: resolved.code } : {}) } })}\n\n`,
          );
          try {
            controller.close();
          } catch {
            // stream already errored/cancelled
          }
          const totalMs = Math.round(performance.now() - started);
          recordRequestFinish({
            requestId,
            responseStatus: status,
            responseTimeMs: totalMs,
            errorMessage: message,
            errorType: err instanceof Error ? err.name : "Unknown",
          });
          emit({
            type: "request.finished",
            at: nowIso(),
            status,
            totalMs,
            errorMessage: message,
            errorType: err instanceof Error ? err.name : "Unknown",
          });
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const started = performance.now();
  try {
    const response = await fallback.callWithFallback({
      logicalModel: model,
      requestData: requestDict,
      targetProtocol: "responses",
      extraHeaders,
      ...(signal !== undefined ? { signal } : {}),
      ...(p !== undefined ? { principal: p } : {}),
    });
    let clientResponse: Record<string, unknown> = response;
    if (privacy !== undefined) {
      await privacy.prepareResponse(response);
      const sanitizedResponse = privacy.sanitizeResponse(response, "responses", { requestTools });
      if (sanitizedResponse.blocked !== undefined) {
        const totalMs = Math.round(performance.now() - started);
        recordRequestFinish({
          requestId,
          responseStatus: sanitizedResponse.blocked.status,
          responseTimeMs: totalMs,
          errorMessage: sanitizedResponse.blocked.message,
          errorType: "PrivacyBlocked",
        });
        emit({
          type: "request.finished",
          at: nowIso(),
          status: sanitizedResponse.blocked.status,
          totalMs,
          errorType: "PrivacyBlocked",
          errorMessage: sanitizedResponse.blocked.message,
        });
        return privacyBlockedResponse(c, "responses", sanitizedResponse.blocked);
      }
      clientResponse = sanitizedResponse.response as Record<string, unknown>;
    }
    const storageResponse =
      privacy !== undefined
        ? (privacy.sanitizeForStorage(response, { recordFindings: false }) as Record<
            string,
            unknown
          >)
        : response;
    const compactBody =
      compactSource !== undefined
        ? compactEndpointResponse(compactSource, normalizeResponsesResponse(clientResponse))
        : undefined;
    if (storeEnabled && compactBody === undefined && typeof storageResponse["id"] === "string") {
      const responseStoreResponse =
        privacy !== undefined
          ? (privacy.sanitizeForResponseStore(response, {
              recordFindings: false,
            }) as Record<string, unknown>)
          : response;
      const chatRequest = responsesRequestToChat(requestDict);
      const chatResponse = responsesResponseToChatResponse(responseStoreResponse);
      const vaultBlob = privacy !== undefined ? sealVaultBlob(privacy) : undefined;
      getGlobalResponseStore().set({
        id: responseStoreResponse["id"] as string,
        ownerId: responseOwnerId(p),
        model,
        createdAt:
          typeof responseStoreResponse["created_at"] === "number"
            ? responseStoreResponse["created_at"]
            : Math.floor(Date.now() / 1000),
        status:
          typeof responseStoreResponse["status"] === "string"
            ? responseStoreResponse["status"]
            : "completed",
        messages: buildStoredMessages(
          (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
          chatResponse,
        ),
        inputItems: responsesInputItemsForStorage(requestDict, responseStoreResponse),
        response: responseStoreResponse,
        ...(vaultBlob !== undefined ? { vaultBlob } : {}),
        store: true,
      });
    }
    const usage =
      typeof clientResponse["usage"] === "object" && clientResponse["usage"] !== null
        ? (clientResponse["usage"] as Record<string, unknown>)
        : {};
    recordRequestFinish({
      requestId,
      responseStatus: 200,
      responseTimeMs: Math.round(performance.now() - started),
      responseBody: storageResponse,
      promptTokens: typeof usage["input_tokens"] === "number" ? usage["input_tokens"] : undefined,
      completionTokens:
        typeof usage["output_tokens"] === "number" ? usage["output_tokens"] : undefined,
      totalTokens: typeof usage["total_tokens"] === "number" ? usage["total_tokens"] : undefined,
    });
    const normalized = normalizeResponsesResponse(clientResponse);
    emit({
      type: "request.finished",
      at: nowIso(),
      status: 200,
      totalMs: Math.round(performance.now() - started),
    });
    return c.json(compactBody ?? normalized);
  } catch (err) {
    const resolved =
      err instanceof RoutingError ? resolveRoutingErrorResponse(err, model) : undefined;
    const status =
      resolved?.status ?? (err instanceof RouteExecutionError ? (err.statusCode ?? 502) : 500);
    const rawMessage = resolved?.message ?? (err instanceof Error ? err.message : String(err));
    const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
    const type = resolved?.type ?? (status >= 500 ? "api_error" : "invalid_request_error");
    const raHeaders: Record<string, string> =
      resolved?.retryAfterSeconds !== undefined
        ? { "Retry-After": String(resolved.retryAfterSeconds) }
        : {};
    recordRequestFinish({
      requestId,
      responseStatus: status,
      responseTimeMs: Math.round(performance.now() - started),
      errorMessage: message,
      errorType: err instanceof Error ? err.name : "Unknown",
    });
    emit({
      type: "request.finished",
      at: nowIso(),
      status,
      totalMs: Math.round(performance.now() - started),
      errorMessage: message,
      errorType: err instanceof Error ? err.name : "Unknown",
    });
    return c.json(
      formatOpenAIError(status, message, type, resolved?.code),
      status as ContentfulStatusCode,
      raHeaders,
    );
  }
}

/** `/v1/responses/compact` body: retained user turns plus the compaction item. */
function compactEndpointResponse(
  request: Record<string, unknown>,
  response: Record<string, unknown>,
): Record<string, unknown> {
  const output = Array.isArray(response["output"]) ? (response["output"] as unknown[]) : [];
  const compaction = output.find(
    (item): item is Record<string, unknown> =>
      typeof item === "object" &&
      item !== null &&
      (item as Record<string, unknown>)["type"] === "compaction",
  );
  if (compaction === undefined) {
    throw new RouteExecutionError("upstream returned no compaction item", { statusCode: 502 });
  }
  return {
    id:
      typeof response["id"] === "string"
        ? response["id"]
        : `resp_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "response.compaction",
    created_at:
      typeof response["created_at"] === "number"
        ? response["created_at"]
        : Math.floor(Date.now() / 1000),
    output: compactEndpointOutput(request, compaction),
    ...(response["usage"] !== undefined ? { usage: response["usage"] } : {}),
  };
}

/** Run the existing fusion engine on its canonical chat representation while
 * keeping the public Responses response and event contract. */
async function handleResponsesFusion(
  c: Context,
  requestData: Record<string, unknown>,
  model: string,
  modelConfig: ModelRoutingConfig,
  isStream: boolean,
  endpointPath: string,
  privacy?: PrivacyContext,
): Promise<Response> {
  const chatRequest = responsesRequestToChat(requestData);
  const fusionResponse = await handleFusionRequest(
    c,
    chatRequest,
    model,
    modelConfig,
    isStream,
    endpointPath,
    privacy,
  );
  if (!isStream || fusionResponse.body === null) {
    if (isStream) return fusionResponse;
    const body = (await fusionResponse.json()) as Record<string, unknown>;
    if (!Array.isArray(body["choices"]))
      return c.json(body, fusionResponse.status as ContentfulStatusCode);
    const response = chatResponseToResponses(body, {
      model,
      metadata:
        typeof requestData["metadata"] === "object" && requestData["metadata"] !== null
          ? (requestData["metadata"] as Record<string, unknown>)
          : undefined,
      parallelToolCalls:
        typeof requestData["parallel_tool_calls"] === "boolean"
          ? requestData["parallel_tool_calls"]
          : undefined,
      requestTools: Array.isArray(requestData["tools"]) ? requestData["tools"] : undefined,
    });
    const responseStoreResponse =
      privacy !== undefined
        ? (privacy.sanitizeForResponseStore(response, {
            recordFindings: false,
          }) as Record<string, unknown>)
        : response;
    if (requestData["store"] !== false && typeof responseStoreResponse["id"] === "string") {
      const vaultBlob = privacy !== undefined ? sealVaultBlob(privacy) : undefined;
      getGlobalResponseStore().set({
        id: responseStoreResponse["id"] as string,
        ownerId: responseOwnerId(principal(c)),
        model,
        createdAt:
          typeof responseStoreResponse["created_at"] === "number"
            ? responseStoreResponse["created_at"]
            : Math.floor(Date.now() / 1000),
        status:
          typeof responseStoreResponse["status"] === "string"
            ? responseStoreResponse["status"]
            : "completed",
        messages:
          privacy !== undefined
            ? (privacy.sanitizeForResponseStore(
                buildStoredMessages(
                  (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
                  body,
                ),
                { recordFindings: false },
              ) as Array<Record<string, unknown>>)
            : buildStoredMessages(
                (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
                body,
              ),
        inputItems:
          privacy !== undefined
            ? (privacy.sanitizeForResponseStore(
                responsesInputItemsForStorage(requestData, responseStoreResponse),
                { recordFindings: false },
              ) as unknown[])
            : responsesInputItemsForStorage(requestData, responseStoreResponse),
        response: responseStoreResponse,
        ...(vaultBlob !== undefined ? { vaultBlob } : {}),
        store: true,
      });
    }
    return c.json(response, fusionResponse.status as ContentfulStatusCode);
  }

  const state = createResponsesStreamState(
    model,
    undefined,
    Array.isArray(requestData["tools"]) ? requestData["tools"] : undefined,
  );
  const reader = fusionResponse.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = "";
      let clientGone = false;
      const safeEnqueue = (text: string): boolean => {
        if (clientGone) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          clientGone = true;
          return false;
        }
      };
      try {
        loop: while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split(/(?=data: )/);
          buffer = chunks.pop() ?? "";
          for (const chunk of chunks) {
            for (const event of chatStreamChunkToResponsesEvents(chunk, state)) {
              if (!safeEnqueue(event)) break loop;
            }
          }
        }
        buffer += decoder.decode();
        if (!clientGone && buffer.length > 0) {
          for (const event of chatStreamChunkToResponsesEvents(buffer, state)) {
            if (!safeEnqueue(event)) break;
          }
        }
        if (!clientGone) {
          for (const event of finalizeResponsesStream(state)) {
            safeEnqueue(event);
          }
        }
        const response = chatResponseToResponses(responsesStreamStateToChatResponse(state), {
          model,
          requestTools: Array.isArray(requestData["tools"]) ? requestData["tools"] : undefined,
        });
        const responseStoreResponse =
          privacy !== undefined
            ? (privacy.sanitizeForResponseStore(response, {
                recordFindings: false,
              }) as Record<string, unknown>)
            : response;
        if (requestData["store"] !== false && typeof responseStoreResponse["id"] === "string") {
          const vaultBlob = privacy !== undefined ? sealVaultBlob(privacy) : undefined;
          getGlobalResponseStore().set({
            id: responseStoreResponse["id"] as string,
            ownerId: responseOwnerId(principal(c)),
            model,
            createdAt:
              typeof responseStoreResponse["created_at"] === "number"
                ? responseStoreResponse["created_at"]
                : Math.floor(Date.now() / 1000),
            status:
              typeof responseStoreResponse["status"] === "string"
                ? responseStoreResponse["status"]
                : "completed",
            messages:
              privacy !== undefined
                ? (privacy.sanitizeForResponseStore(
                    buildStoredMessages(
                      (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
                      responsesStreamStateToChatResponse(state),
                    ),
                    { recordFindings: false },
                  ) as Array<Record<string, unknown>>)
                : buildStoredMessages(
                    (chatRequest["messages"] as Array<Record<string, unknown>>) ?? [],
                    responsesStreamStateToChatResponse(state),
                  ),
            inputItems:
              privacy !== undefined
                ? (privacy.sanitizeForResponseStore(
                    responsesInputItemsForStorage(requestData, responseStoreResponse),
                    { recordFindings: false },
                  ) as unknown[])
                : responsesInputItemsForStorage(requestData, responseStoreResponse),
            response: responseStoreResponse,
            ...(vaultBlob !== undefined ? { vaultBlob } : {}),
            store: true,
          });
        }
        try {
          controller.close();
        } catch {
          // stream already errored/cancelled
        }
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
        safeEnqueue(
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message } })}\n\n`,
        );
        try {
          controller.close();
        } catch {
          // stream already errored/cancelled
        }
      } finally {
        if (clientGone) {
          // Stop the upstream fusion pipeline instead of leaving the
          // connection generating into a stream nobody reads.
          try {
            await reader.cancel();
          } catch {
            // upstream already terminated
          }
        }
        reader.releaseLock();
      }
    },
  });
  return new Response(stream, {
    status: fusionResponse.status,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/** Normalize inbound chat tools[] so validation and upstream calls see function tools. */
function normalizeChatToolsForParse(tools: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
    const rec = tool as Record<string, unknown>;
    const type = typeof rec["type"] === "string" ? rec["type"] : "function";
    if (type === "custom") {
      const custom =
        rec["custom"] && typeof rec["custom"] === "object" && !Array.isArray(rec["custom"])
          ? (rec["custom"] as Record<string, unknown>)
          : rec;
      const name = custom["name"];
      if (typeof name !== "string" || name.length === 0) continue;
      const fn: Record<string, unknown> = { name };
      if (typeof custom["description"] === "string") fn["description"] = custom["description"];
      else if (typeof rec["description"] === "string") fn["description"] = rec["description"];
      const params = custom["parameters"] ?? custom["input_schema"] ?? custom["format"];
      if (params !== undefined) fn["parameters"] = params;
      out.push({ type: "function", function: fn });
      continue;
    }
    if (rec["function"] && typeof rec["function"] === "object" && !Array.isArray(rec["function"])) {
      out.push({ type: "function", function: rec["function"] });
      continue;
    }
    if (typeof rec["name"] === "string" && rec["name"].length > 0) {
      const fn: Record<string, unknown> = { name: rec["name"] };
      if (typeof rec["description"] === "string") fn["description"] = rec["description"];
      if (rec["parameters"] !== undefined) fn["parameters"] = rec["parameters"];
      out.push({ type: "function", function: fn });
      continue;
    }
  }
  return out;
}

async function handleChatCompletions(
  c: Context,
  endpointPath: string,
  options: { forceStream?: boolean } = {},
): Promise<Response> {
  const requestId = c.get("requestId");
  const startedAt = c.get("startedAt");

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(formatOpenAIError(400, "Invalid JSON body", "invalid_request_error"), 400);
  }

  // Normalize tools[] before Zod: OpenCode may send Responses `custom` tools
  // (or flat `{name,...}` / top-level `.name` on custom) as a 12th skill tool.
  // Chat schema requires `{type:"function",function:{name}}`; without this,
  // clients see opaque 400s / OpenAI-shaped `tools[i].custom.name` errors.
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    if (Array.isArray(rec["tools"])) {
      rec["tools"] = normalizeChatToolsForParse(rec["tools"]);
    }
  }

  const parsed = OpenAIChatCompletionRequest.safeParse(body);
  if (!parsed.success) {
    return c.json(
      formatOpenAIError(400, `Invalid request: ${parsed.error.message}`, "invalid_request_error"),
      400,
    );
  }

  const request = parsed.data;
  let requestDict: Record<string, unknown> = { ...request };
  if (options.forceStream) requestDict["stream"] = true;
  const isStream = Boolean(requestDict["stream"]);
  const p = principal(c);
  try {
    assertCanUseLogicalModel(p, request.model);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return c.json(
        formatOpenAIError(404, `Model '${request.model}' not found`, "invalid_request_error"),
        404,
      );
    }
    throw err;
  }
  // Confirm the logical model is known up front.
  let modelConfig: ModelRoutingConfig;
  try {
    modelConfig = chatConfig(request.model);
  } catch (err) {
    if (err instanceof ConfigNotFoundError) {
      const retired = retiredModelInfo(request.model);
      if (retired !== undefined) {
        return c.json(
          formatOpenAIError(
            RETIRED_MODEL_STATUS,
            retiredModelMessage(request.model, retired),
            "invalid_request_error",
            RETIRED_MODEL_CODE,
          ),
          RETIRED_MODEL_STATUS,
        );
      }
    }
    if (
      err instanceof ConfigNotFoundError ||
      err instanceof ConfigParseError ||
      err instanceof ConfigValidationError
    ) {
      const available = modelConfigLoader.getAvailableModels().join(", ") || "(none)";
      return c.json(
        formatOpenAIError(
          400,
          `Model '${request.model}' not found in routing configuration. Available models: ${available}`,
          "invalid_request_error",
        ),
        400,
      );
    }
    throw err;
  }

  const privacy = privacyContextForRequest(c, {
    requestId,
    model: request.model,
    modelConfig,
    requestDict,
    ...(p !== undefined ? { principalId: p.userId ?? p.id } : {}),
  });
  let requestTools: unknown[] | undefined;
  if (privacy !== undefined) {
    await privacy.prepareRequest(requestDict);
    const sanitizedRequest = privacy.sanitizeRequest(requestDict, "openai");
    if (sanitizedRequest.blocked !== undefined) {
      return privacyBlockedResponse(c, "openai", sanitizedRequest.blocked);
    }
    requestDict = sanitizedRequest.request;
    requestTools = requestToolsFromRequest(requestDict);
  }

  // ── Fusion dispatch ───────────────────────────────────────────────
  if (modelConfig.fusion?.enabled === true) {
    return runWithRequestContext(requestId, () =>
      handleFusionRequest(
        c,
        requestDict,
        request.model,
        modelConfig,
        isStream,
        endpointPath,
        privacy,
      ),
    );
  }

  const fallback = new ConnectRouter({ principal: p, clientHeaders: captureClientHeaders(c) });
  // Planned-route headers are NOT sent: the route that actually serves is
  // reported once known (servedRouteHeaders). Only plan-time facts remain.
  const ctxHeaders = withoutPlannedRouteHeaders(
    contextRoutingHeaders(fallback, request.model, requestDict, p),
  );
  for (const [hk, hv] of Object.entries(ctxHeaders)) c.header(hk, hv);
  let servedRoute: ServedRouteInfo | undefined;
  const onRouteSelected = (served: ServedRouteInfo): void => {
    servedRoute = served;
  };
  const enforce = new EnforceRouter(fallback);
  const overrides = {
    header: c.req.header("x-enforce-tool-call"),
    query: c.req.query("enforce_tool_call"),
  };
  const enforceConfig = enforce.resolveConfig({
    logicalModel: request.model,
    overrides,
  });
  const persistCompletions = completionPersistenceForRequest(p, modelConfig.persist_completions);

  const limitDecision = reserveAndRecordRequestStart(p, {
    requestId,
    endpoint: endpointPath,
    method: "POST",
    requestedModel: request.model,
    resolvedModel: request.model,
    wireProtocol: "openai",
    isStreaming: isStream,
    enforceMode: enforceConfig.enabled,
    requestBody: requestDict,
    persistCompletions,
    userId: p?.userId,
    apiKeyId: p?.apiKeyId,
    principalRole: p?.role,
    ownerBypass: p?.ownerBypass,
  });
  if (!limitDecision.allowed) {
    return c.json(
      formatOpenAIError(429, limitDecision.reason ?? "Rate limit exceeded", "rate_limit_exceeded"),
      429,
    );
  }

  const cancelled = new AbortController();
  const signal = AbortSignal.any([c.req.raw.signal, cancelled.signal]);
  const recordAbort = () => {
    recordRequestAbort({
      requestId,
      responseTimeMs: Math.round(performance.now() - startedAt),
    });
  };
  if (signal.aborted) {
    recordAbort();
  } else {
    signal.addEventListener("abort", recordAbort, { once: true });
  }
  const extraHeaders = buildUpstreamExtraHeaders(c);
  const captureStreamPayload = shouldPersistCompletion(persistCompletions);
  const clientWantsUsageChunks = clientRequestedUsageChunks(requestDict);

  if (isStream) {
    // Set when routing fails before any upstream chunk: if response headers
    // have not gone out yet, the client gets a real HTTP error status (with
    // Retry-After) instead of a 200 SSE stream carrying an in-band error.
    let upstreamChunkSeen = false;
    let earlyRoutingFailure:
      | {
          status: ContentfulStatusCode;
          payload: Record<string, unknown>;
          retryAfterSeconds: number | undefined;
        }
      | undefined;
    let resolveRouteHeaders: (served: ServedRouteInfo | undefined) => void = () => {};
    const routeHeadersReady = new Promise<ServedRouteInfo | undefined>((resolve) => {
      resolveRouteHeaders = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled.abort();
      },
      async start(controller) {
        const encoder = new TextEncoder();
        // If the client disconnects, controller.enqueue throws. Every write
        // goes through this guard so a mid-stream disconnect can never skip
        // the request-finish accounting below.
        let clientGone = false;
        const safeEnqueue = (text: string): boolean => {
          if (clientGone) return false;
          try {
            controller.enqueue(encoder.encode(text));
            return true;
          } catch {
            clientGone = true;
            return false;
          }
        };
        const enqueueHeartbeat = () => {
          safeEnqueue(`: keep-alive ${Date.now()}\n\n`);
        };
        // Flush immediately so Cloudflare sees response bytes while slow
        // upstreams are still processing the prompt or cycling fallbacks.
        enqueueHeartbeat();
        const heartbeat = setInterval(enqueueHeartbeat, STREAM_HEARTBEAT_MS);
        // Nested run() so async generator iteration (which happens lazily
        // here, after the outer request handler returned) still resolves
        // `currentEmitter()` correctly for every emit call deep in the stack.
        try {
          await runWithRequestContext(requestId, async () => {
            emit({
              type: "request.started",
              at: nowIso(),
              protocol: "openai",
              endpoint: endpointPath,
              model: request.model,
              stream: true,
              enforceEnabled: enforceConfig.enabled,
            });
            try {
              const streamUsage = new StreamUsageTracker("openai", {
                captureText: captureStreamPayload,
                maxCapturedChars: MAX_CAPTURED_STREAM_CHARS,
              });
              const privacyStream =
                privacy !== undefined
                  ? createPrivacyStreamProcessor(privacy, "openai", requestTools)
                  : undefined;
              const privacyStorageStream =
                privacy !== undefined
                  ? createPrivacyStreamProcessor(privacy, "openai", requestTools, {
                      rehydrate: false,
                      recordFindings: false,
                      direction: "storage",
                    })
                  : undefined;
              const generator = enforceConfig.enabled
                ? enforce.stream({
                    logicalModel: request.model,
                    requestData: requestDict,
                    targetProtocol: "openai",
                    overrides,
                    extraHeaders,
                    onRouteSelected,
                    ...(p !== undefined ? { principal: p } : {}),
                    ...(signal !== undefined ? { signal } : {}),
                  })
                : fallback.streamWithFallback({
                    logicalModel: request.model,
                    requestData: requestDict,
                    targetProtocol: "openai",
                    extraHeaders,
                    onRouteSelected,
                    ...(p !== undefined ? { principal: p } : {}),
                    ...(signal !== undefined ? { signal } : {}),
                  });
              let firstChunk = true;
              for await (const chunk of generator) {
                upstreamChunkSeen = true;
                if (firstChunk) {
                  firstChunk = false;
                  resolveRouteHeaders(servedRoute);
                  if (servedRoute !== undefined) {
                    safeEnqueue(`: model-proxy-route ${formatServedRoute(servedRoute)}\n\n`);
                  }
                }
                if (privacyStorageStream !== undefined) {
                  for (const storageChunk of privacyStorageStream.push(chunk))
                    streamUsage.ingest(storageChunk);
                } else {
                  streamUsage.ingest(chunk);
                }
                const outChunks = privacyStream !== undefined ? privacyStream.push(chunk) : [chunk];
                for (const outChunk of outChunks) {
                  if (!clientWantsUsageChunks && isUsageOnlySseChunk(outChunk)) continue;
                  if (!safeEnqueue(outChunk)) break;
                  recordRequestProgress({
                    requestId,
                    streamBytes: Buffer.byteLength(outChunk, "utf8"),
                    streamChunkCount: 1,
                  });
                }
                if (privacy?.blocked !== undefined) break;
              }
              if (privacyStorageStream !== undefined) {
                for (const storageChunk of await privacyStorageStream.finishAsync())
                  streamUsage.ingest(storageChunk);
              }
              if (privacyStream !== undefined) {
                for (const outChunk of await privacyStream.finishAsync()) {
                  if (!clientWantsUsageChunks && isUsageOnlySseChunk(outChunk)) continue;
                  if (!safeEnqueue(outChunk)) break;
                  recordRequestProgress({
                    requestId,
                    streamBytes: Buffer.byteLength(outChunk, "utf8"),
                    streamChunkCount: 1,
                  });
                }
              }
              try {
                controller.close();
              } catch {
                // stream already errored/cancelled
              }
              const totalMs = Math.round(performance.now() - startedAt);
              if (privacy?.blocked !== undefined) {
                emit({
                  type: "request.finished",
                  at: nowIso(),
                  status: privacy.blocked.status,
                  totalMs,
                  errorMessage: privacy.blocked.message,
                  errorType: "PrivacyBlocked",
                });
                recordRequestFinish({
                  requestId,
                  responseStatus: privacy.blocked.status,
                  responseTimeMs: totalMs,
                  errorMessage: privacy.blocked.message,
                  errorType: "PrivacyBlocked",
                });
                return;
              }
              emit({ type: "request.finished", at: nowIso(), status: 200, totalMs });
              const usageResult = streamUsage.finish();
              recordRequestFinish({
                requestId,
                responseStatus: 200,
                responseTimeMs: totalMs,
                responseBody: usageResult.capturedText,
                completionTokens: usageResult.completionTokens,
                completionTokensEstimated: usageResult.completionTokensEstimated,
                usage: usageResult.usage,
              });
            } catch (err) {
              const resolved =
                err instanceof RoutingError
                  ? resolveRoutingErrorResponse(err, request.model)
                  : undefined;
              const status = resolved?.status ?? 500;
              const type = resolved?.type ?? "internal_server_error";
              const rawMessage =
                resolved?.message ??
                (err instanceof Error ? err.message : `Streaming error: ${String(err)}`);
              const message =
                privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
              const errorPayload = formatOpenAIError(status, message, type, resolved?.code);
              if (resolved !== undefined && !upstreamChunkSeen) {
                earlyRoutingFailure = {
                  status,
                  payload: errorPayload,
                  retryAfterSeconds: resolved.retryAfterSeconds,
                };
              }
              safeEnqueue(`data: ${JSON.stringify(errorPayload)}\n\n`);
              safeEnqueue("data: [DONE]\n\n");
              try {
                controller.close();
              } catch {
                // stream already errored/cancelled
              }
              const totalMs = Math.round(performance.now() - startedAt);
              const errorType = err instanceof Error ? err.name : "Unknown";
              emit({
                type: "request.finished",
                at: nowIso(),
                status,
                totalMs,
                errorType,
                errorMessage: message,
              });
              recordRequestFinish({
                requestId,
                responseStatus: status,
                responseTimeMs: totalMs,
                errorMessage: message,
                errorType,
                responseBody: errorPayload,
              });
            }
          });
        } finally {
          if (heartbeat !== undefined) clearInterval(heartbeat);
          resolveRouteHeaders(servedRoute);
        }
      },
    });

    // Hold the response headers until the serving route is known (first
    // upstream chunk), so X-Model-Proxy-Context-Route names the upstream that
    // actually answered. Heartbeats are buffered meanwhile; past the deadline
    // headers go out without the route (announced in-band instead).
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => resolveRouteHeaders(servedRoute);
    signal.addEventListener("abort", onAbort, { once: true });
    const served = await Promise.race([
      routeHeadersReady,
      new Promise<ServedRouteInfo | undefined>((resolve) => {
        headerTimer = setTimeout(() => resolve(undefined), routeHeaderWaitMs());
      }),
    ]);
    if (headerTimer !== undefined) clearTimeout(headerTimer);
    signal.removeEventListener("abort", onAbort);

    if (earlyRoutingFailure !== undefined) {
      const failure = earlyRoutingFailure;
      void stream.cancel().catch(() => {});
      return c.json(failure.payload, failure.status, {
        ...ctxHeaders,
        ...(failure.retryAfterSeconds !== undefined
          ? { "Retry-After": String(failure.retryAfterSeconds) }
          : {}),
      });
    }

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        ...ctxHeaders,
        ...servedRouteHeaders(served),
      },
    });
  }

  const nonStreamWork = (): Promise<Response> =>
    runWithRequestContext(requestId, async (): Promise<Response> => {
      emit({
        type: "request.started",
        at: nowIso(),
        protocol: "openai",
        endpoint: endpointPath,
        model: request.model,
        stream: false,
        enforceEnabled: enforceConfig.enabled,
      });
      try {
        const response = enforceConfig.enabled
          ? await enforce.call({
              logicalModel: request.model,
              requestData: requestDict,
              targetProtocol: "openai",
              overrides,
              extraHeaders,
              onRouteSelected,
              ...(p !== undefined ? { principal: p } : {}),
              ...(signal !== undefined ? { signal } : {}),
            })
          : await fallback.callWithFallback({
              logicalModel: request.model,
              requestData: requestDict,
              targetProtocol: "openai",
              extraHeaders,
              onRouteSelected,
              ...(p !== undefined ? { principal: p } : {}),
              ...(signal !== undefined ? { signal } : {}),
            });
        // When the non-stream keepalive already sent the 200 headers, the Hono
        // context is finalized: c.header() would rebuild c.res from the live
        // keepalive body ("ReadableStream has already been used") and the
        // client got a 500 instead of the completion. Headers are moot then.
        if (!c.finalized) {
          for (const [hk, hv] of Object.entries(servedRouteHeaders(servedRoute))) c.header(hk, hv);
        }
        // Preserve the client-visible model name.
        let responseObj: Record<string, unknown> = { ...response, model: request.model };
        if (privacy !== undefined) {
          await privacy.prepareResponse(responseObj);
          const sanitizedResponse = privacy.sanitizeResponse(responseObj, "openai", {
            requestTools,
          });
          if (sanitizedResponse.blocked !== undefined) {
            const totalMs = Math.round(performance.now() - startedAt);
            recordRequestFinish({
              requestId,
              responseStatus: sanitizedResponse.blocked.status,
              responseTimeMs: totalMs,
              errorMessage: sanitizedResponse.blocked.message,
              errorType: "PrivacyBlocked",
            });
            emit({
              type: "request.finished",
              at: nowIso(),
              status: sanitizedResponse.blocked.status,
              totalMs,
              errorType: "PrivacyBlocked",
              errorMessage: sanitizedResponse.blocked.message,
            });
            return privacyBlockedResponse(c, "openai", sanitizedResponse.blocked);
          }
          responseObj = sanitizedResponse.response as Record<string, unknown>;
        }

        const usage = responseObj["usage"];
        const usageObj =
          typeof usage === "object" && usage !== null ? (usage as Record<string, unknown>) : {};
        const totalMs = Math.round(performance.now() - startedAt);
        const storageResponseObj =
          privacy !== undefined
            ? privacy.sanitizeForStorage(
                { ...response, model: request.model },
                { recordFindings: false },
              )
            : responseObj;
        const finish: Parameters<typeof recordRequestFinish>[0] = {
          requestId,
          responseStatus: 200,
          responseTimeMs: totalMs,
          responseBody: storageResponseObj,
        };
        const prompt = usageObj["prompt_tokens"];
        const completion = usageObj["completion_tokens"];
        const total = usageObj["total_tokens"];
        if (typeof prompt === "number") finish.promptTokens = prompt;
        if (typeof completion === "number") finish.completionTokens = completion;
        if (typeof total === "number") finish.totalTokens = total;
        recordRequestFinish(finish);
        emit({ type: "request.finished", at: nowIso(), status: 200, totalMs });

        return c.json(responseObj);
      } catch (err) {
        const totalMs = Math.round(performance.now() - startedAt);
        if (err instanceof RoutingError) {
          const {
            status,
            type,
            message: rawMessage,
            code,
            retryAfterSeconds,
          } = resolveRoutingErrorResponse(err, request.model);
          const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
          recordRequestFinish({
            requestId,
            responseStatus: status,
            responseTimeMs: totalMs,
            errorMessage: message,
            errorType: err.name,
            responseBody: formatOpenAIError(status, message, type, code),
          });
          emit({
            type: "request.finished",
            at: nowIso(),
            status,
            totalMs,
            errorType: err.name,
            errorMessage: message,
          });
          return c.json(
            formatOpenAIError(status, message, type, code),
            status,
            retryAfterSeconds !== undefined ? { "Retry-After": String(retryAfterSeconds) } : {},
          );
        }
        if (err instanceof RouteExecutionError) {
          const status = (err.statusCode ?? 502) as ContentfulStatusCode;
          const message = privacy !== undefined ? privacy.sanitizeError(err.message) : err.message;
          recordRequestFinish({
            requestId,
            responseStatus: status,
            responseTimeMs: totalMs,
            errorMessage: message,
            errorType: err.name,
            responseBody: formatOpenAIError(status, message),
          });
          emit({
            type: "request.finished",
            at: nowIso(),
            status,
            totalMs,
            errorType: err.name,
            errorMessage: message,
          });
          return c.json(formatOpenAIError(status, message), status);
        }
        if (err instanceof EnforceValidationError) {
          const rawMessage = `Enforce tool-call validation failed after ${err.attempts} attempts: ${err.lastReason}`;
          const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
          recordRequestFinish({
            requestId,
            responseStatus: 502,
            responseTimeMs: totalMs,
            errorMessage: message,
            errorType: err.name,
            responseBody: formatOpenAIError(502, message, "api_error"),
          });
          emit({
            type: "request.finished",
            at: nowIso(),
            status: 502,
            totalMs,
            errorType: err.name,
            errorMessage: message,
          });
          return c.json(formatOpenAIError(502, message, "api_error"), 502);
        }
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
        log.error("unexpected error in chat_completions", {
          err:
            privacy !== undefined
              ? {
                  name: err instanceof Error ? err.name : "Unknown",
                  message,
                  stack: privacy.sanitizeError(
                    err instanceof Error ? (err.stack ?? err.message) : String(err),
                  ),
                }
              : err,
        });
        const errType = err instanceof Error ? err.name : "Unknown";
        recordRequestFinish({
          requestId,
          responseStatus: 500,
          responseTimeMs: totalMs,
          errorMessage: message,
          errorType: errType,
          responseBody: formatOpenAIError(
            500,
            `Error processing request: ${message}`,
            "internal_server_error",
          ),
        });
        emit({
          type: "request.finished",
          at: nowIso(),
          status: 500,
          totalMs,
          errorType: errType,
          errorMessage: message,
        });
        return c.json(
          formatOpenAIError(500, `Error processing request: ${message}`, "internal_server_error"),
          500,
        );
      }
    });
  return respondNonStreamWithKeepalive(
    nonStreamWork,
    wantsNonStreamKeepalive(modelConfig),
    ctxHeaders,
    NONSTREAM_KEEPALIVE_MS,
    privacy !== undefined ? (text) => privacy.sanitizeError(text) : undefined,
  );
}

// ── Fusion dispatch handler ──────────────────────────────────────────

/**
 * Handle a chat completion request routed through the Model Fusion (Beta) system.
 * Properly wired into the observability event sink with lifecycle events,
 * usage tracking, and completion persistence.
 */
async function handleFusionRequest(
  c: Context,
  requestDict: Record<string, unknown>,
  logicalModel: string,
  modelConfig: ModelRoutingConfig,
  isStream: boolean,
  _endpointPath: string,
  privacy?: PrivacyContext,
): Promise<Response> {
  const requestId: string = c.get("requestId");
  const fusionConfig = modelConfig.fusion;
  const p = principal(c);
  const persistCompletions = completionPersistenceForRequest(p, modelConfig.persist_completions);
  const requestTools = requestToolsFromRequest(requestDict);
  if (!fusionConfig?.enabled) {
    return c.json(
      formatOpenAIError(400, "Fusion not enabled for this model", "invalid_request_error"),
      400,
    );
  }

  const { getSharedFusionRouter } = await import("../../routing/fusion/fusion-router.ts");
  const fusionRouter = getSharedFusionRouter();
  const messages = (requestDict["messages"] as unknown[]) ?? [];
  const extraHeaders = buildUpstreamExtraHeaders(c);

  const effectiveFusionConfig =
    privacy !== undefined && fusionConfig.cache?.enabled === true
      ? { ...fusionConfig, cache: { ...fusionConfig.cache, enabled: false } }
      : fusionConfig;
  const fusionCtx: FusionRequestContext = {
    ...(privacy !== undefined ? { privacy } : {}),
    logicalModel,
    fusionConfig: effectiveFusionConfig,
    requestData: requestDict,
    clientProtocol: "openai",
    messages,
    signal: c.req.raw.signal,
    requestId,
    extraHeaders,
    ...(p !== undefined ? { principal: p } : {}),
  };

  // NOTE: The caller (route handler) already wraps in runWithRequestContext,
  // so emit() will find the existing ALS context. No need to wrap again here.
  // Emit request.started event — field names must match server-side RequestEvent type
  emit({
    type: "request.started",
    at: nowIso(),
    protocol: "openai",
    endpoint: "/v1/chat/completions",
    model: logicalModel,
    stream: isStream,
    enforceEnabled: false,
  });

  // Reserve the limit slot and record the fusion-specific request start (without
  // forcing payload storage) together so the slot cannot leak.
  const limitDecision = reserveAndRecordRequestStart(p, {
    requestId,
    endpoint: "/v1/chat/completions",
    method: "POST",
    requestedModel: logicalModel,
    resolvedModel: logicalModel,
    wireProtocol: "openai",
    isStreaming: isStream,
    enforceMode: false,
    requestBody: requestDict,
    persistCompletions,
    userId: p?.userId,
    apiKeyId: p?.apiKeyId,
    principalRole: p?.role,
    ownerBypass: p?.ownerBypass,
  });
  if (!limitDecision.allowed) {
    return c.json(
      formatOpenAIError(429, limitDecision.reason ?? "Rate limit exceeded", "rate_limit_exceeded"),
      429,
    );
  }

  if (isStream) {
    return handleFusionStream(c, fusionRouter, fusionCtx, requestId, privacy, requestTools);
  }

  // Non-streaming path
  try {
    const startedAt = c.get("startedAt") as number;
    const result = await fusionRouter.route(fusionCtx);
    const responseTimeMs = Math.round(performance.now() - startedAt);

    // Emit route events from the fusion result — field names must match server-side RequestEvent type
    emit({
      type: "route.attempted",
      at: nowIso(),
      attempt: 1,
      provider: "fusion",
      model: result.fusedByModelRouting || logicalModel,
      wireProtocol: "openai",
      isFallback: false,
      keyHint: "fusion",
    });
    emit({
      type: "route.succeeded",
      at: nowIso(),
      attempt: 1,
      provider: "fusion",
      model: result.fusedByModelRouting || logicalModel,
      latencyMs: responseTimeMs,
    });

    // Build an OpenAI-compatible response
    const message: Record<string, unknown> = {
      role: "assistant",
    };

    if (result.toolCalls && result.toolCalls.length > 0) {
      message.content = result.content || null;
      message.tool_calls = result.toolCalls;
    } else {
      message.content = result.content;
    }
    if (result.reasoning !== undefined) {
      message.reasoning = result.reasoning;
    }
    if (result.reasoningContent !== undefined) {
      message.reasoning_content = result.reasoningContent;
    }

    const openaiResponse: Record<string, unknown> = {
      id: `chatcmpl-${requestId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: logicalModel,
      choices: [
        {
          index: 0,
          message,
          finish_reason: result.finishReason || "stop",
        },
      ],
      // Real upstream usage only; null when the pipeline reported none.
      usage: result.usage ?? null,
    };

    // Attach the full fusion trace for analytics/observability
    if (result.fusionTrace) {
      openaiResponse["fusion_trace"] = result.fusionTrace;
    }

    const preRehydrateOpenAiResponse =
      privacy !== undefined
        ? (JSON.parse(JSON.stringify(openaiResponse)) as Record<string, unknown>)
        : openaiResponse;
    if (privacy !== undefined) {
      await privacy.prepareResponse(openaiResponse);
      const sanitized = privacy.sanitizeResponse(openaiResponse, "openai", { requestTools });
      if (sanitized.blocked !== undefined) {
        recordRequestFinish({
          requestId,
          responseStatus: sanitized.blocked.status,
          responseTimeMs,
          errorMessage: sanitized.blocked.message,
          errorType: "PrivacyBlocked",
          resolvedModel: result.fusedByModelRouting || logicalModel,
          resolvedProvider: "fusion",
        });
        emit({
          type: "request.finished",
          at: nowIso(),
          status: sanitized.blocked.status,
          totalMs: responseTimeMs,
          errorType: "PrivacyBlocked",
          errorMessage: sanitized.blocked.message,
        });
        return privacyBlockedResponse(c, "openai", sanitized.blocked);
      }
      const sanitizedResponse = sanitized.response as Record<string, unknown>;
      openaiResponse.choices = sanitizedResponse["choices"];
      openaiResponse["fusion_trace"] = sanitizedResponse["fusion_trace"];
    }

    // Pass real usage data to recordRequestFinish for proper cost tracking
    const usage = result.usage;
    const responseUsage = openaiResponse["usage"] as
      { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
    const storageOpenAiResponse =
      privacy !== undefined
        ? privacy.sanitizeForStorage(preRehydrateOpenAiResponse, { recordFindings: false })
        : openaiResponse;
    recordRequestFinish({
      requestId,
      responseStatus: 200,
      responseTimeMs,
      promptTokens: usage?.promptTokens ?? responseUsage?.prompt_tokens,
      completionTokens: usage?.completionTokens ?? responseUsage?.completion_tokens,
      totalTokens: usage?.totalTokens ?? responseUsage?.total_tokens,
      cacheReadTokens:
        result.cacheHit === true
          ? (usage?.promptTokens ?? responseUsage?.prompt_tokens ?? 0)
          : undefined,
      cachedTokens:
        result.cacheHit === true
          ? (usage?.promptTokens ?? responseUsage?.prompt_tokens ?? 0)
          : undefined,
      resolvedModel: result.fusedByModelRouting || logicalModel,
      resolvedProvider: "fusion",
      responseBody: storageOpenAiResponse,
    });

    // Emit request.finished with fusionTrace for observability page
    emit({
      type: "request.finished",
      at: nowIso(),
      status: 200,
      totalMs: responseTimeMs,
      fusionTrace: (privacy !== undefined
        ? privacy.sanitizeForStorage(result.fusionTrace, { recordFindings: false })
        : result.fusionTrace) as Record<string, unknown> | undefined,
    });

    return c.json(openaiResponse);
  } catch (err) {
    const startedAt = c.get("startedAt") as number;
    const responseTimeMs = Math.round(performance.now() - startedAt);
    if (privacy?.blocked !== undefined) {
      const blocked = privacy.blocked;
      emit({
        type: "route.failed",
        at: nowIso(),
        attempt: 1,
        provider: "fusion",
        model: logicalModel,
        errorType: "PrivacyBlocked",
        message: blocked.message,
        willFallback: false,
      });
      recordRequestFinish({
        requestId,
        responseStatus: blocked.status,
        responseTimeMs,
        errorMessage: blocked.message,
        errorType: "PrivacyBlocked",
        resolvedModel: logicalModel,
        resolvedProvider: "fusion",
      });
      emit({
        type: "request.finished",
        at: nowIso(),
        status: blocked.status,
        totalMs: responseTimeMs,
        errorType: "PrivacyBlocked",
        errorMessage: blocked.message,
      });
      return privacyBlockedResponse(c, "openai", blocked);
    }
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;

    emit({
      type: "route.failed",
      at: nowIso(),
      attempt: 1,
      provider: "fusion",
      model: logicalModel,
      errorType: "FusionError",
      message,
      willFallback: false,
    });

    recordRequestFinish({
      requestId,
      responseStatus: 500,
      responseTimeMs,
      errorMessage: message,
      resolvedModel: logicalModel,
      resolvedProvider: "fusion",
      responseBody: formatOpenAIError(500, `Fusion error: ${message}`, "internal_server_error"),
    });

    emit({
      type: "request.finished",
      at: nowIso(),
      status: 500,
      totalMs: responseTimeMs,
      errorType: message,
    });

    return c.json(formatOpenAIError(500, `Fusion error: ${message}`, "internal_server_error"), 500);
  }
}

/**
 * Handle a streaming fusion request — streams SSE events for reasoning
 * summaries and the final fusion model output.
 * Now properly wired into the observability event sink.
 */
async function handleFusionStream(
  c: Context,
  fusionRouter: FusionRouter,
  fusionCtx: FusionRequestContext,
  requestId: string,
  privacy?: PrivacyContext,
  requestTools?: unknown[],
): Promise<Response> {
  const startedAt: number = c.get("startedAt");

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();

      // If the client disconnects, controller.enqueue throws. Every write goes
      // through this guard so a mid-stream disconnect can never skip the
      // request-finish accounting below (a leaked inflight record blocks
      // graceful drains until the stale sweep).
      let clientGone = false;
      const safeEnqueue = (text: string): boolean => {
        if (clientGone) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          clientGone = true;
          return false;
        }
      };

      // SSE heartbeats: the fusion pipeline can be quiet for long stretches
      // (task division, subagent execution, provider queueing). Comment
      // lines keep the connection alive through proxies and idle timeouts;
      // OpenAI-compatible clients ignore them.
      let lastWrite = Date.now();
      const heartbeat = setInterval(() => {
        if (Date.now() - lastWrite < 5_000) return;
        if (safeEnqueue(": keep-alive\n\n")) {
          lastWrite = Date.now();
        } else {
          clearInterval(heartbeat);
        }
      }, 2_500);

      const privacyStream =
        privacy !== undefined
          ? createPrivacyStreamProcessor(privacy, "openai", requestTools)
          : undefined;
      try {
        const generator = fusionRouter.stream(fusionCtx);
        for await (const event of generator) {
          if (event.trim() === "data: [DONE]") {
            continue;
          }
          const outEvents = privacyStream !== undefined ? privacyStream.push(event) : [event];
          for (const outEvent of outEvents) {
            if (!safeEnqueue(outEvent)) break;
            lastWrite = Date.now();
          }
          if (privacy?.blocked !== undefined) break;
        }
        if (privacyStream !== undefined) {
          for (const outEvent of await privacyStream.finishAsync()) {
            if (!safeEnqueue(outEvent)) break;
            lastWrite = Date.now();
          }
        }
      } catch (err) {
        if (privacy?.blocked === undefined) {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
          safeEnqueue(`data: ${JSON.stringify({ error: message })}\n\n`);
        }
      } finally {
        clearInterval(heartbeat);
        safeEnqueue("data: [DONE]\n\n");
        try {
          controller.close();
        } catch {
          // stream already errored/cancelled — nothing left to close
        }
      }

      const responseTimeMs = Math.round(performance.now() - startedAt);
      const blocked = privacy?.blocked;
      const responseStatus = blocked?.status ?? 200;

      // Stream started event
      emit({
        type: "route.attempted",
        at: nowIso(),
        attempt: 1,
        provider: "fusion",
        model: "fusion-stream",
        wireProtocol: "openai",
        isFallback: false,
        keyHint: "fusion",
      });

      if (blocked !== undefined) {
        emit({
          type: "route.failed",
          at: nowIso(),
          attempt: 1,
          provider: "fusion",
          model: "fusion-stream",
          errorType: "PrivacyBlocked",
          message: blocked.message,
          willFallback: false,
        });
      } else {
        // Emit stream finished as route.succeeded — must use latencyMs not durationMs
        emit({
          type: "route.succeeded",
          at: nowIso(),
          attempt: 1,
          provider: "fusion",
          model: "fusion-stream",
          latencyMs: responseTimeMs,
        });
      }

      const fusionUsage =
        blocked === undefined ? fusionUsageFromTrace(fusionCtx.streamFusionTrace) : undefined;
      recordRequestFinish({
        requestId,
        responseStatus,
        responseTimeMs,
        resolvedModel: "fusion-stream",
        resolvedProvider: "fusion",
        ...(blocked !== undefined
          ? { errorMessage: blocked.message, errorType: "PrivacyBlocked" }
          : {}),
        ...(fusionUsage !== undefined
          ? {
              promptTokens: fusionUsage.promptTokens,
              completionTokens: fusionUsage.completionTokens,
              totalTokens: fusionUsage.totalTokens,
            }
          : {}),
      });

      // Attach the compact fusion trace assembled by the streaming pipeline so
      // the observability page retains the completed pipeline state.
      const streamFinishEvent: Record<string, unknown> = {
        type: "request.finished",
        at: nowIso(),
        status: responseStatus,
        totalMs: responseTimeMs,
        ...(blocked !== undefined
          ? { errorMessage: blocked.message, errorType: "PrivacyBlocked" }
          : {}),
      };
      if (fusionCtx.streamFusionTrace !== undefined) {
        streamFinishEvent["fusionTrace"] =
          privacy !== undefined
            ? privacy.sanitizeForStorage(fusionCtx.streamFusionTrace, { recordFindings: false })
            : fusionCtx.streamFusionTrace;
      }
      emit(streamFinishEvent as never);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
