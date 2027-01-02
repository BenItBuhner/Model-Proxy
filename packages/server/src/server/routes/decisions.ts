import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { RoutingError, type ModelRoutingConfig } from "@model-proxy/contracts/schemas/routing.ts";
import {
  ConfigNotFoundError,
  ConfigParseError,
  ConfigValidationError,
  modelConfigLoader,
} from "../../config/model-loader.ts";
import { createLogger } from "../../observability/logger.ts";
import { emit, nowIso, runWithRequestContext } from "../../observability/request-context.ts";
import { RouteExecutionError } from "../../providers/errors.ts";
import { DECISIONS_RAW_RESPONSE, type DecisionsRawResponse } from "../../providers/base.ts";
import { AccessDeniedError, assertCanUseLogicalModel } from "../../policy/access-control.ts";
import { privacyBlockedResponse, privacyContextForRequest } from "../../privacy/integration.ts";
import { FallbackRouter } from "../../routing/fallback.ts";
import {
  buildUpstreamExtraHeaders,
  captureClientHeaders,
  completionPersistenceForRequest,
} from "./route-helpers.ts";
import { principal, requireAuth } from "../auth.ts";
import { formatOpenAIError } from "../error-formatters.ts";
import { recordRequestFinish, reserveAndRecordRequestStart } from "../request-log.ts";

const log = createLogger("routes.decisions");

/**
 * OpenRouter Decisions API (System One decision models such as LangChain
 * raven-1). POST /v1/decisions and the /v1/systemone alias accept
 * { model, state, questions, ... } and relay the upstream JSON untouched.
 * Decisions models do not speak chat completions, so nothing here requires
 * messages, injects stream, or parses choices.
 */

/** Largest decisions request body accepted (raven-1 allows 40 MB upstream). */
export const DECISIONS_MAX_BODY_BYTES = 40 * 1024 * 1024;

function rawOf(result: Record<string, unknown>): DecisionsRawResponse | undefined {
  const raw = result[DECISIONS_RAW_RESPONSE];
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["status"] !== "number" || typeof rec["body"] !== "string") return undefined;
  return {
    status: rec["status"],
    body: rec["body"],
    contentType: typeof rec["contentType"] === "string" ? rec["contentType"] : null,
  };
}

function relay(status: number, body: string, contentType: string | null): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": contentType ?? "application/json" },
  });
}

async function handleDecisions(c: Context, endpointPath: string): Promise<Response> {
  const requestId: string = c.get("requestId");
  const startedAt: number = c.get("startedAt") ?? performance.now();
  const p = principal(c);

  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > DECISIONS_MAX_BODY_BYTES) {
    return c.json(
      formatOpenAIError(
        413,
        "Decisions request body exceeds " + DECISIONS_MAX_BODY_BYTES + " bytes",
        "invalid_request_error",
      ),
      413,
    );
  }

  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return c.json(
      formatOpenAIError(400, "Could not read request body", "invalid_request_error"),
      400,
    );
  }
  if (new TextEncoder().encode(text).byteLength > DECISIONS_MAX_BODY_BYTES) {
    return c.json(
      formatOpenAIError(
        413,
        "Decisions request body exceeds " + DECISIONS_MAX_BODY_BYTES + " bytes",
        "invalid_request_error",
      ),
      413,
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return c.json(formatOpenAIError(400, "Invalid JSON body", "invalid_request_error"), 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return c.json(
      formatOpenAIError(400, "Request body must be a JSON object", "invalid_request_error"),
      400,
    );
  }
  let requestDict = { ...(body as Record<string, unknown>) };
  const model = requestDict["model"];
  if (typeof model !== "string" || model.length === 0) {
    return c.json(formatOpenAIError(400, "model is required", "invalid_request_error"), 400);
  }

  try {
    assertCanUseLogicalModel(p, model);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return c.json(
        formatOpenAIError(404, "Model '" + model + "' not found", "invalid_request_error"),
        404,
      );
    }
    throw err;
  }
  let modelConfig: ModelRoutingConfig;
  try {
    modelConfig = modelConfigLoader.loadConfig(model);
  } catch (err) {
    if (
      err instanceof ConfigNotFoundError ||
      err instanceof ConfigParseError ||
      err instanceof ConfigValidationError
    ) {
      const available = modelConfigLoader.getAvailableModels().join(", ") || "(none)";
      return c.json(
        formatOpenAIError(
          400,
          "Model '" +
            model +
            "' not found in routing configuration. Available models: " +
            available,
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
  });
  if (privacy !== undefined) {
    await privacy.prepareRequest(requestDict);
    const sanitizedRequest = privacy.sanitizeRequest(requestDict, "openai");
    if (sanitizedRequest.blocked !== undefined) {
      return privacyBlockedResponse(c, "openai", sanitizedRequest.blocked);
    }
    requestDict = sanitizedRequest.request;
  }

  const limitDecision = reserveAndRecordRequestStart(p, {
    requestId,
    endpoint: endpointPath,
    method: "POST",
    requestedModel: model,
    resolvedModel: model,
    wireProtocol: "decisions",
    isStreaming: false,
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
    protocol: "decisions",
    endpoint: endpointPath,
    model,
    stream: false,
    enforceEnabled: false,
  });

  const fallback = new FallbackRouter({ principal: p, clientHeaders: captureClientHeaders(c) });
  const extraHeaders = buildUpstreamExtraHeaders(c);
  const signal = c.req.raw.signal;
  try {
    const result = await fallback.callWithFallback({
      logicalModel: model,
      requestData: requestDict,
      targetProtocol: "decisions",
      extraHeaders,
      skipImageDescription: true,
      ...(signal !== undefined ? { signal } : {}),
      ...(p !== undefined ? { principal: p } : {}),
    });
    const raw = rawOf(result);
    if (raw === undefined) {
      throw new RouteExecutionError("decisions route returned no upstream response", {
        statusCode: 502,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.body);
    } catch {
      parsed = undefined;
    }
    let responseBody = raw.body;
    let storageBody: unknown = parsed;
    if (privacy !== undefined) {
      if (parsed !== undefined) {
        await privacy.prepareResponse(parsed);
        const sanitizedResponse = privacy.sanitizeResponse(parsed, "openai");
        if (sanitizedResponse.blocked !== undefined) {
          const blocked = sanitizedResponse.blocked;
          recordRequestFinish({
            requestId,
            responseStatus: blocked.status,
            responseTimeMs: Math.round(performance.now() - startedAt),
            errorMessage: blocked.message,
            errorType: "privacy_policy_violation",
          });
          emit({
            type: "request.finished",
            at: nowIso(),
            status: blocked.status,
            totalMs: Math.round(performance.now() - startedAt),
          });
          return privacyBlockedResponse(c, "openai", blocked);
        }
        parsed = sanitizedResponse.response;
        responseBody = JSON.stringify(parsed);
        storageBody = privacy.sanitizeForStorage(parsed, { recordFindings: false });
      } else {
        responseBody = privacy.sanitizeText(raw.body, {
          direction: "outbound",
          fieldPath: "response",
        }).text;
        storageBody = privacy.sanitizeForStorage(raw.body, { recordFindings: false });
      }
    }
    const usage =
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>)["usage"] === "object"
        ? ((parsed as Record<string, unknown>)["usage"] as Record<string, unknown>)
        : {};
    recordRequestFinish({
      requestId,
      responseStatus: raw.status,
      responseTimeMs: Math.round(performance.now() - startedAt),
      ...(typeof storageBody === "object" && storageBody !== null
        ? { responseBody: storageBody as Record<string, unknown> }
        : typeof storageBody === "string"
          ? { responseBody: storageBody }
          : {}),
      promptTokens: typeof usage["input_tokens"] === "number" ? usage["input_tokens"] : undefined,
      completionTokens:
        typeof usage["output_tokens"] === "number" ? usage["output_tokens"] : undefined,
    });
    emit({
      type: "request.finished",
      at: nowIso(),
      status: raw.status,
      totalMs: Math.round(performance.now() - startedAt),
    });
    return relay(raw.status, responseBody, raw.contentType);
  } catch (err) {
    if (err instanceof RoutingError && err.upstreamHttpError !== undefined) {
      const up = err.upstreamHttpError;
      const message = privacy !== undefined ? privacy.sanitizeError(err.message) : err.message;
      const body =
        privacy !== undefined
          ? privacy.sanitizeText(up.body, { direction: "outbound", fieldPath: "error" }).text
          : up.body;
      recordRequestFinish({
        requestId,
        responseStatus: up.status,
        responseTimeMs: Math.round(performance.now() - startedAt),
        errorMessage: message,
        errorType: err.name,
      });
      emit({
        type: "request.finished",
        at: nowIso(),
        status: up.status,
        totalMs: Math.round(performance.now() - startedAt),
      });
      return relay(up.status, body, up.contentType ?? null);
    }
    const status =
      err instanceof RoutingError
        ? 503
        : err instanceof RouteExecutionError
          ? (err.statusCode ?? 502)
          : 500;
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
    log.warn("decisions request failed", { requestId, model, status, err: message });
    recordRequestFinish({
      requestId,
      responseStatus: status,
      responseTimeMs: Math.round(performance.now() - startedAt),
      errorMessage: message,
      errorType: err instanceof Error ? err.name : "Unknown",
    });
    emit({
      type: "request.finished",
      at: nowIso(),
      status,
      totalMs: Math.round(performance.now() - startedAt),
    });
    return c.json(
      formatOpenAIError(status, message, status >= 500 ? "api_error" : "invalid_request_error"),
      status as ContentfulStatusCode,
    );
  }
}

export function createDecisionsRoutes(): Hono {
  const app = new Hono();
  app.use("/v1/decisions", requireAuth({ allowSession: true }));
  app.use("/v1/systemone", requireAuth({ allowSession: true }));
  app.post("/v1/decisions", (c) =>
    runWithRequestContext(c.get("requestId"), () => handleDecisions(c, "/v1/decisions")),
  );
  app.post("/v1/systemone", (c) =>
    runWithRequestContext(c.get("requestId"), () => handleDecisions(c, "/v1/systemone")),
  );
  return app;
}
