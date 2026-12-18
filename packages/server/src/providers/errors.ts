import type { RateLimitHeaders } from "./rate-limit-reset.ts";

/**
 * Provider-level error with an HTTP status code. Used by the fallback router
 * to decide which errors warrant moving to the next route.
 */
export class ProviderAPIError extends Error {
  readonly status: number;
  readonly body: string | undefined;
  readonly provider: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  /** Raw rate-limit headers (retry-after, x-ratelimit-reset-*) from the failed response. */
  readonly rateLimitHeaders: RateLimitHeaders | undefined;

  constructor(
    message: string,
    status: number,
    options: {
      body?: string;
      provider?: string;
      cause?: unknown;
      retryAfterSeconds?: number;
      rateLimitHeaders?: RateLimitHeaders;
    } = {},
  ) {
    super(message);
    this.name = "ProviderAPIError";
    this.status = Number.isInteger(status) ? status : 500;
    this.body = options.body;
    this.provider = options.provider;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.rateLimitHeaders = options.rateLimitHeaders;
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Which streaming window expired: before the first SSE payload, or silence after it. */
export type StreamStallPhase = "first_token" | "mid_stream";

export class ProviderTimeoutError extends Error {
  readonly timeoutMs: number;
  /** Set by the SSE reader so callers can tell a first-token stall from a mid-stream one. */
  readonly stallPhase: StreamStallPhase | undefined;

  constructor(
    message: string,
    timeoutMs: number,
    options: { cause?: unknown; stallPhase?: StreamStallPhase } = {},
  ) {
    super(message);
    this.name = "ProviderTimeoutError";
    this.timeoutMs = timeoutMs;
    this.stallPhase = options.stallPhase;
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Thrown when no API keys are available for a provider. */
export class NoApiKeysError extends Error {
  constructor(provider: string) {
    super(`No API keys available for provider '${provider}'`);
    this.name = "NoApiKeysError";
  }
}

/** Thrown by the executor when a provider call fails catastrophically. */
export class RouteExecutionError extends Error {
  readonly statusCode: number | undefined;
  readonly originalError: unknown;

  constructor(message: string, options: { statusCode?: number; cause?: unknown } = {}) {
    super(message);
    this.name = "RouteExecutionError";
    this.statusCode = options.statusCode;
    this.originalError = options.cause;
    if (options.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Upstream HTTP error with the exact response body and content type. */
export class DecisionsUpstreamError extends ProviderAPIError {
  readonly contentType: string | null;

  constructor(
    message: string,
    status: number,
    body: string,
    contentType: string | null,
    provider: string,
    retryAfterSeconds?: number,
  ) {
    super(message, status, {
      body,
      provider,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
    this.name = "DecisionsUpstreamError";
    this.contentType = contentType;
  }
}

/**
 * A decisions request hit a non-decisions route, or a chat/messages request hit
 * a decisions route. A client/config mismatch, not a key or route failure.
 */
export class DecisionsProtocolMismatchError extends ProviderAPIError {
  constructor(message: string, status: number, options: { provider?: string } = {}) {
    super(message, status, options);
    this.name = "DecisionsProtocolMismatchError";
  }
}
