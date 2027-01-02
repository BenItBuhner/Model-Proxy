import { randomUUID } from "node:crypto";

import type { ServerWebSocket } from "bun";
import { OpenAIResponsesRequest } from "@model-proxy/contracts/schemas/openai-wire.ts";
import type { ModelRoutingConfig } from "@model-proxy/contracts/schemas/routing.ts";
import type { Principal } from "../../storage/identity-store.ts";
import { reserveRequest } from "../../storage/limit-store.ts";
import {
  ConfigNotFoundError,
  ConfigParseError,
  ConfigValidationError,
  modelConfigLoader,
} from "../../config/model-loader.ts";
import {
  extractResponsesOutputText,
  responsesInputItemsForStorage,
  responsesRequestToChat,
} from "../../format/responses.ts";
import {
  getGlobalResponseStore,
  previousResponseNotFoundError,
} from "../../format/response-store.ts";
import { createLogger } from "../../observability/logger.ts";
import { FallbackRouter } from "../../routing/fallback.ts";
import { AccessDeniedError, assertCanUseLogicalModel } from "../../policy/access-control.ts";
import { isAuthConfigured, verifyApiKeyString } from "../auth.ts";
import {
  authenticateApiKey,
  adminKeyPrincipal,
  noAuthPrincipal,
} from "../../storage/identity-store.ts";
import { recordRequestFinish, recordRequestStart } from "../request-log.ts";
import {
  currentEmitter,
  emit,
  nowIso,
  runWithRequestContext,
} from "../../observability/request-context.ts";
import {
  createPrivacyContext,
  createPrivacyStreamProcessor,
  requestToolsFromRequest,
  sealVaultBlob,
} from "../../privacy/integration.ts";
import { getPrivacyContext, unregisterPrivacyContext } from "../../privacy/request-registry.ts";

export type WsData = { request: Request; principal?: Principal };

const log = createLogger("routes.responses-ws");
const WS_TIMEOUT_MS = 60 * 60 * 1000;

function ownerId(principal: Principal | undefined): string | undefined {
  return principal?.userId ?? principal?.id;
}

interface WsConnectionState {
  inflight: boolean;
  previousResponseId: string | undefined;
  previousMessages: Array<Record<string, unknown>> | undefined;
  previousVaultBlob: string | undefined;
  timeout: ReturnType<typeof setTimeout> | undefined;
  principal: Principal | undefined;
  closeInflight: (() => void) | undefined;
  activeRequestId: string | undefined;
}

const connections = new WeakMap<ServerWebSocket<WsData>, WsConnectionState>();

function getState(ws: ServerWebSocket<WsData>): WsConnectionState {
  let state = connections.get(ws);
  if (state === undefined) {
    state = {
      inflight: false,
      previousResponseId: undefined,
      previousMessages: undefined,
      previousVaultBlob: undefined,
      timeout: undefined,
      principal: undefined,
      closeInflight: undefined,
      activeRequestId: undefined,
    };
    connections.set(ws, state);
  }
  return state;
}

function resetTimeout(ws: ServerWebSocket<WsData>): void {
  const state = getState(ws);
  if (state.timeout !== undefined) clearTimeout(state.timeout);
  state.timeout = setTimeout(() => {
    try {
      ws.send(
        JSON.stringify({
          type: "error",
          error: { message: "Connection timeout after 60 minutes" },
        }),
      );
      ws.close(4001, "Connection timeout");
    } catch {
      // already closed
    }
  }, WS_TIMEOUT_MS);
}

export function isResponsesWsPath(path: string): boolean {
  return path === "/v1/responses";
}

export async function responsesWsAuth(req: Request): Promise<Principal | undefined> {
  const authHeader = req.headers.get("authorization") ?? req.headers.get("Authorization");
  let presented: string | undefined;
  if (authHeader !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1] !== undefined && match[1].length > 0) {
      presented = match[1].trim();
    }
  }

  const headerKey = req.headers.get("x-api-key") ?? req.headers.get("X-API-Key");
  if (presented === undefined && headerKey !== null && headerKey.trim().length > 0) {
    presented = headerKey.trim();
  }

  if (presented === undefined) {
    // Browser WebSocket handshakes cannot set Authorization headers. Keep the
    // query credential for those clients until a compatible cookie/subprotocol
    // flow exists; header authentication remains the preferred alternative.
    const queryKey = new URL(req.url).searchParams.get("api_key");
    if (queryKey !== null && queryKey.length > 0) presented = queryKey.trim();
  }

  if (!isAuthConfigured()) return noAuthPrincipal();
  const userPrincipal = authenticateApiKey(presented);
  if (userPrincipal !== undefined) return userPrincipal;
  if (presented !== undefined && verifyApiKeyString(presented)) {
    return adminKeyPrincipal();
  }

  return undefined;
}

export function onWsOpen(ws: ServerWebSocket<WsData>): void {
  const state = getState(ws);
  const data = ws.data;
  const req = data.request;
  state.principal = data.principal;
  resetTimeout(ws);
  log.info("responses WS connected", {
    remoteAddress: req.headers.get("x-forwarded-for") ?? "unknown",
  });
}

export function onWsMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
  resetTimeout(ws);
  const state = getState(ws);

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    ws.send(JSON.stringify({ type: "error", error: { message: "Invalid JSON" } }));
    return;
  }

  const type = String(msg["type"] ?? "");

  if (type === "response.create") {
    if (state.inflight) {
      ws.send(
        JSON.stringify({
          type: "error",
          error: {
            message:
              "A response is already in progress; wait for completion before sending another.",
          },
        }),
      );
      return;
    }
    state.inflight = true;
    handleWsResponseCreateNative(ws, state, msg)
      .catch((err) => {
        try {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const privacy =
            state.activeRequestId !== undefined
              ? getPrivacyContext(state.activeRequestId)
              : undefined;
          const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
          ws.send(JSON.stringify({ type: "error", error: { message } }));
        } catch {
          // socket already closed
        }
      })
      .finally(() => {
        state.inflight = false;
        state.activeRequestId = undefined;
      });
    return;
  }

  try {
    ws.send(JSON.stringify({ type: "error", error: { message: `Unknown message type: ${type}` } }));
  } catch {
    // socket already closed
  }
}

export function onWsClose(ws: ServerWebSocket<WsData>): void {
  const state = getState(ws);
  if (state.timeout !== undefined) clearTimeout(state.timeout);
  // Closing the socket must settle quota/request-log state even if the upstream
  // never yields another chunk. The request's own finally block is idempotent.
  state.closeInflight?.();
  connections.delete(ws);
  log.info("responses WS disconnected");
}

export function onWsDrain(_ws: ServerWebSocket<WsData>): void {
  // Backpressure drain notification; nothing to flush.
}

function extractWsJsonFromSse(sse: string): Record<string, unknown> | undefined {
  for (const line of sse.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:")) {
      const payload = trimmed.slice("data:".length).trim();
      if (payload.length === 0 || payload === "[DONE]") continue;
      try {
        return JSON.parse(payload) as Record<string, unknown>;
      } catch {
        // skip unparseable lines
      }
    }
  }
  return undefined;
}

/** Native WebSocket Responses flow. It consumes the same targetProtocol as
 * HTTP, so native Responses upstreams and converted OpenAI/Anthropic routes
 * expose one event contract to clients. */
async function handleWsResponseCreateNative(
  ws: ServerWebSocket<WsData>,
  state: WsConnectionState,
  msg: Record<string, unknown>,
): Promise<void> {
  const requestId = `ws_${randomUUID()}`;
  state.activeRequestId = requestId;
  const parsed = OpenAIResponsesRequest.safeParse(msg);
  if (!parsed.success) {
    ws.send(
      JSON.stringify({
        type: "error",
        error: { message: `Invalid request: ${parsed.error.message}` },
      }),
    );
    return;
  }
  if (state.principal === undefined) {
    ws.send(JSON.stringify({ type: "error", error: { message: "Not authenticated" } }));
    return;
  }

  const rawRequest = parsed.data as Record<string, unknown>;
  const storeEnabled = rawRequest["store"] !== false;
  const effectiveRequest = { ...rawRequest };
  delete effectiveRequest["type"];
  let previousVaultBlob: string | undefined;
  const previousId =
    typeof rawRequest["previous_response_id"] === "string"
      ? rawRequest["previous_response_id"]
      : undefined;
  if (previousId !== undefined) {
    let previousMessages: Array<Record<string, unknown>> | undefined;
    if (state.previousResponseId === previousId) {
      previousMessages = state.previousMessages;
      previousVaultBlob = state.previousVaultBlob;
    }
    if (previousMessages === undefined) {
      const previousEntry = getGlobalResponseStore().get(previousId, ownerId(state.principal));
      previousMessages = previousEntry?.messages;
      previousVaultBlob = previousEntry?.vaultBlob;
    }
    if (previousMessages === undefined) {
      ws.send(JSON.stringify({ type: "error", ...previousResponseNotFoundError(previousId) }));
      return;
    }
    const currentInput = rawRequest["input"];
    const history = previousMessages;
    effectiveRequest["input"] =
      currentInput === undefined
        ? history
        : [...history, ...(Array.isArray(currentInput) ? currentInput : [currentInput])];
    delete effectiveRequest["previous_response_id"];
  }

  const model = effectiveRequest["model"];
  if (typeof model !== "string" || model.length === 0) {
    ws.send(JSON.stringify({ type: "error", error: { message: "model is required" } }));
    return;
  }
  let modelConfig: ModelRoutingConfig;
  try {
    assertCanUseLogicalModel(state.principal, model);
    modelConfig = modelConfigLoader.loadConfig(model);
    if (modelConfig.fusion?.enabled === true) {
      ws.send(
        JSON.stringify({
          type: "error",
          error: { message: "Fusion is not supported over Responses WebSocket" },
        }),
      );
      return;
    }
  } catch (err) {
    if (
      err instanceof AccessDeniedError ||
      err instanceof ConfigNotFoundError ||
      err instanceof ConfigParseError ||
      err instanceof ConfigValidationError
    ) {
      ws.send(JSON.stringify({ type: "error", error: { message: `Model '${model}' not found` } }));
      return;
    }
    throw err;
  }

  let requestDict: Record<string, unknown> = { ...effectiveRequest, stream: true };
  const wsHeader = (name: string): string | undefined => {
    const value = ws.data.request.headers.get(name);
    return value !== null && value.trim().length > 0 ? value.trim() : undefined;
  };
  const headerMode = wsHeader("x-privacy-mode") ?? wsHeader("x-model-proxy-privacy-mode");
  const sessionSeed =
    wsHeader("x-privacy-session") ??
    wsHeader("x-opencode-session") ??
    wsHeader("x-session-id") ??
    wsHeader("x-conversation-id") ??
    wsHeader("x-claude-code-session-id");
  const privacy = createPrivacyContext({
    requestId,
    model,
    modelConfig,
    requestDict,
    ...(headerMode !== undefined ? { headerMode } : {}),
    ...(state.principal !== undefined
      ? { principalId: state.principal.userId ?? state.principal.id }
      : {}),
    ...(previousVaultBlob !== undefined ? { previousVaultBlob } : {}),
    ...(sessionSeed !== undefined ? { sessionSeed } : {}),
  });
  let requestTools: unknown[] | undefined;
  if (privacy !== undefined) {
    await privacy.prepareRequest(requestDict);
    const sanitizedRequest = privacy.sanitizeRequest(requestDict, "responses");
    if (sanitizedRequest.blocked !== undefined) {
      privacy.finish();
      unregisterPrivacyContext(requestId);
      ws.send(
        JSON.stringify({ type: "error", error: { message: sanitizedRequest.blocked.message } }),
      );
      return;
    }
    requestDict = sanitizedRequest.request;
    requestTools = requestToolsFromRequest(requestDict);
  }

  const limitDecision = reserveRequest(state.principal, 0, requestId);
  if (!limitDecision.allowed) {
    if (privacy !== undefined) {
      privacy.finish();
      unregisterPrivacyContext(requestId);
    }
    ws.send(
      JSON.stringify({
        type: "error",
        error: {
          message: limitDecision.reason ?? "Rate limit exceeded",
          type: "rate_limit_exceeded",
          limit_type: limitDecision.limitType,
        },
      }),
    );
    return;
  }
  await runWithRequestContext(requestId, async () => {
    const startedAt = performance.now();
    const requestEmitter = currentEmitter();
    const abortController = new AbortController();
    const streamTimeout = setTimeout(() => abortController.abort(), 120_000);
    recordRequestStart({
      requestId,
      endpoint: "/v1/responses",
      method: "WS",
      requestedModel: model,
      resolvedModel: model,
      wireProtocol: "responses",
      isStreaming: true,
      enforceMode: false,
      requestBody: requestDict,
      persistCompletions: false,
      userId: state.principal?.userId,
      apiKeyId: state.principal?.apiKeyId,
      principalRole: state.principal?.role,
      ownerBypass: state.principal?.ownerBypass,
    });
    emit({
      type: "request.started",
      at: nowIso(),
      protocol: "responses",
      endpoint: "/v1/responses",
      model,
      stream: true,
      enforceEnabled: false,
    });

    let completed: Record<string, unknown> | undefined;
    let responseStatus = 200;
    let errorMessage: string | undefined;
    let errorType: string | undefined;
    let finalized = false;
    const finalize = (clientClosed = false): void => {
      if (finalized) return;
      finalized = true;
      clearTimeout(streamTimeout);
      if (state.closeInflight === closeInflight) state.closeInflight = undefined;
      if (clientClosed) {
        responseStatus = 499;
        errorMessage = "Client closed WebSocket before completion";
        errorType = "ClientAbort";
      }
      const totalMs = Math.round(performance.now() - startedAt);
      recordRequestFinish({
        requestId,
        responseStatus,
        responseTimeMs: totalMs,
        // Preserve upstream usage if completion arrived before a send failure
        // or socket close, even though the client-facing outcome is not 200.
        ...(completed !== undefined ? { responseBody: completed } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(errorType !== undefined ? { errorType } : {}),
      });
      // onWsClose runs outside this request's AsyncLocalStorage context, so use
      // the captured emitter to finish the same trace exactly once.
      requestEmitter?.emit({
        type: "request.finished",
        at: nowIso(),
        status: responseStatus,
        totalMs,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(errorType !== undefined ? { errorType } : {}),
      });
    };
    const closeInflight = (): void => {
      abortController.abort();
      finalize(true);
    };
    state.closeInflight = closeInflight;
    try {
      const privacyStream =
        privacy !== undefined
          ? createPrivacyStreamProcessor(privacy, "responses", requestTools)
          : undefined;
      const privacyStorageStream =
        privacy !== undefined
          ? createPrivacyStreamProcessor(privacy, "responses", requestTools, {
              rehydrate: false,
              recordFindings: false,
              direction: "storage",
            })
          : undefined;
      const captureCompleted = (chunk: string): void => {
        const wsMsg = extractWsJsonFromSse(chunk);
        if (wsMsg?.["type"] === "response.completed") {
          const response = wsMsg["response"];
          if (typeof response === "object" && response !== null && !Array.isArray(response)) {
            completed = response as Record<string, unknown>;
          }
        }
      };
      const sendClientChunk = (chunk: string): boolean => {
        const wsMsg = extractWsJsonFromSse(chunk);
        if (wsMsg === undefined) return true;
        try {
          ws.send(JSON.stringify(wsMsg));
          return true;
        } catch {
          return false;
        }
      };
      const fallback = new FallbackRouter({ principal: state.principal });
      const generator = fallback.streamWithFallback({
        logicalModel: model,
        requestData: requestDict,
        targetProtocol: "responses",
        signal: abortController.signal,
        principal: state.principal,
      });
      let clientClosed = false;
      for await (const chunk of generator) {
        if (privacyStorageStream !== undefined) {
          for (const storageChunk of privacyStorageStream.push(chunk))
            captureCompleted(storageChunk);
        } else {
          captureCompleted(chunk);
        }
        const outChunks = privacyStream !== undefined ? privacyStream.push(chunk) : [chunk];
        for (const outChunk of outChunks) {
          if (!sendClientChunk(outChunk)) {
            clientClosed = true;
            break;
          }
        }
        if (clientClosed || privacy?.blocked !== undefined) break;
      }
      if (privacyStorageStream !== undefined) {
        for (const storageChunk of await privacyStorageStream.finishAsync())
          captureCompleted(storageChunk);
      }
      if (clientClosed) {
        responseStatus = 499;
        errorMessage = "Client closed WebSocket before completion";
        errorType = "ClientAbort";
        abortController.abort();
        return;
      }
      if (privacyStream !== undefined) {
        for (const outChunk of await privacyStream.finishAsync()) {
          if (!sendClientChunk(outChunk)) {
            clientClosed = true;
            break;
          }
        }
      }
      if (clientClosed) {
        responseStatus = 499;
        errorMessage = "Client closed WebSocket before completion";
        errorType = "ClientAbort";
        abortController.abort();
        return;
      }
      if (privacy?.blocked !== undefined) {
        responseStatus = privacy.blocked.status;
        errorMessage = privacy.blocked.message;
        errorType = "PrivacyBlocked";
        return;
      }
      if (storeEnabled && completed !== undefined && typeof completed["id"] === "string") {
        const responseStoreResponse =
          privacy !== undefined
            ? (privacy.sanitizeForResponseStore(completed, {
                recordFindings: false,
              }) as Record<string, unknown>)
            : completed;
        const chatRequest = responsesRequestToChat(requestDict);
        const messages =
          (chatRequest["messages"] as Array<Record<string, unknown>> | undefined) ?? [];
        const text = extractResponsesOutputText(responseStoreResponse);
        const storedMessages = [...messages, { role: "assistant", content: text || null }];
        const vaultBlob = privacy !== undefined ? sealVaultBlob(privacy) : undefined;
        getGlobalResponseStore().set({
          id: responseStoreResponse["id"] as string,
          ownerId: ownerId(state.principal),
          model,
          createdAt:
            typeof responseStoreResponse["created_at"] === "number"
              ? responseStoreResponse["created_at"]
              : Math.floor(Date.now() / 1000),
          status:
            typeof responseStoreResponse["status"] === "string"
              ? responseStoreResponse["status"]
              : "completed",
          messages: storedMessages,
          inputItems: responsesInputItemsForStorage(requestDict, responseStoreResponse),
          response: responseStoreResponse,
          ...(vaultBlob !== undefined ? { vaultBlob } : {}),
          store: true,
        });
        state.previousResponseId = responseStoreResponse["id"] as string;
        state.previousMessages = storedMessages;
        state.previousVaultBlob = vaultBlob;
      }
    } catch (err) {
      if (finalized) return;
      responseStatus = 500;
      const rawMessage = err instanceof Error ? err.message : String(err);
      errorMessage = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
      errorType = err instanceof Error ? err.name : "Unknown";
      try {
        ws.send(JSON.stringify({ type: "error", error: { message: errorMessage } }));
      } catch {
        // The socket is already closed; finalization still runs below.
      }
    } finally {
      // Also runs for the early return above. onWsClose may have settled the
      // request already; the guard prevents duplicate logs, events, and usage.
      finalize();
    }
  });
}
