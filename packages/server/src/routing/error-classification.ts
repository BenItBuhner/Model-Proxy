import { providerConfigLoader } from "../config/provider-loader.ts";
import type { ErrorAction } from "../providers/api-key-manager.ts";
import { resolveRetryAfterSeconds } from "../providers/egress-proxy-manager.ts";
import { parseRetryAfterFromErrorBody } from "../providers/upstream-fetch.ts";
import { rateLimitCooldownSeconds } from "../providers/rate-limit-reset.ts";
import {
  DecisionsProtocolMismatchError,
  DecisionsUpstreamError,
  ProviderAPIError,
  ProviderTimeoutError,
  RouteExecutionError,
} from "../providers/errors.ts";

function isDecisionsUpstreamError(err: unknown): boolean {
  if (err instanceof DecisionsUpstreamError) return true;
  return err instanceof RouteExecutionError && err.originalError instanceof DecisionsUpstreamError;
}

/**
 * Pure error-classification helpers for the routing core: map upstream
 * failures to fallback actions, cooldowns, and log-safe summaries.
 */

const VERBOSE_HTTP_ERRORS = (process.env.VERBOSE_HTTP_ERRORS ?? "false").toLowerCase() === "true";

export interface ErrorActionResult {
  action: ErrorAction;
  cooldownSeconds?: number;
  /** When true, do not rotate to other keys on this request. */
  stopKeyRotation?: boolean;
}

/** Default bench duration for a Gemini quota/TPM 429 with no retryDelay. */
export const GEMINI_QUOTA_429_DEFAULT_COOLDOWN_SECONDS = 60;

function unwrapProviderError(err: unknown): ProviderAPIError | undefined {
  let current: unknown = err;
  for (let i = 0; i < 4 && current !== undefined; i++) {
    if (current instanceof ProviderAPIError) return current;
    current = (current as { originalError?: unknown } | null)?.originalError;
  }
  return undefined;
}

export function retryAfterSecondsFromError(err: unknown): number | undefined {
  const providerErr = unwrapProviderError(err);
  if (providerErr === undefined) return undefined;
  if (providerErr.retryAfterSeconds !== undefined) return providerErr.retryAfterSeconds;
  return parseRetryAfterFromErrorBody(providerErr.body);
}

/**
 * Gemini free-tier / quota 429s (RESOURCE_EXHAUSTED, input tokens per minute)
 * are usually per-project, not per-key. Bench the limited key for this model
 * and stop rotating through the rest of the key pool on the same request.
 */
export function classifyGeminiQuota429(
  providerName: string,
  err: unknown,
): ErrorActionResult | undefined {
  if (providerName !== "gemini") return undefined;
  if (extractStatusCode(err) !== 429) return undefined;
  const retryAfter = retryAfterSecondsFromError(err);
  return {
    action: "model_key_failure",
    cooldownSeconds: retryAfter ?? GEMINI_QUOTA_429_DEFAULT_COOLDOWN_SECONDS,
    stopKeyRotation: true,
  };
}

/**
 * Groq (per-org, per-model RPM/RPD/TPM/TPD/ASH/ASD) and Cloudflare Workers AI
 * (daily neuron allocation) 429s: bench only this key for this model until the
 * provider's reset (retry-after / "try again in" / x-ratelimit-reset-*, else
 * UTC midnight for daily and 60 s for per-minute limits), instead of the flat
 * configured cooldown. Other keys keep rotating: they are separate orgs.
 */
export function classifyResetAware429(
  providerName: string,
  err: unknown,
  nowMs: number = Date.now(),
): ErrorActionResult | undefined {
  if (extractStatusCode(err) !== 429) return undefined;
  const providerErr = unwrapProviderError(err);
  if (providerErr === undefined) return undefined;
  const cooldownSeconds = rateLimitCooldownSeconds(
    providerName,
    429,
    {
      body: providerErr.body,
      headers: providerErr.rateLimitHeaders,
      retryAfterSeconds: providerErr.retryAfterSeconds,
    },
    nowMs,
  );
  if (cooldownSeconds === undefined) return undefined;
  return { action: "model_key_failure", cooldownSeconds };
}

/**
 * Rate limits are per (key, model) on the providers we use (NVIDIA NIM,
 * OpenRouter, Groq...). A 429 used to map to `provider_cooldown`, which benched
 * EVERY key of the provider for every model: nemotron-3.5-lightning's ~200
 * 429s/day locked kimi-k3.1-pro out with "All 3 API key(s) ... in cooldown".
 * Now a 429 benches only the key that hit it, for the model that hit it.
 * Set PROVIDER_WIDE_429_COOLDOWN=true to restore the old behaviour.
 */
const PROVIDER_WIDE_429_COOLDOWN =
  (process.env.PROVIDER_WIDE_429_COOLDOWN ?? "false").toLowerCase() === "true";

/** Default (model, key) bench after a 429 that carries no retry hint. */
export const DEFAULT_429_COOLDOWN_SECONDS = 60;

function default429CooldownSeconds(_providerName: string): number {
  const raw = Number(process.env.RATE_LIMIT_429_COOLDOWN_SECONDS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_429_COOLDOWN_SECONDS;
}

function scoped429Action(
  providerName: string,
  err: unknown,
  configured: ErrorAction,
  configuredCooldown: unknown,
): ErrorActionResult {
  const action: ErrorAction =
    configured === "provider_cooldown" && !PROVIDER_WIDE_429_COOLDOWN
      ? "model_key_failure"
      : configured;
  const retryAfter = retryAfterSecondsFromError(err);
  const cooldownSeconds =
    retryAfter ??
    (typeof configuredCooldown === "number"
      ? configuredCooldown
      : default429CooldownSeconds(providerName));
  return { action, cooldownSeconds };
}

/**
 * Transient upstream conditions worth retrying on the SAME route (other key,
 * after a backoff): overload / queue-full 503s, 502/504/529, 429, transport
 * timeouts, and streams that stalled or closed before the first token.
 * Never true for request-shaped failures (400/401/403/404/410/413/422).
 */
const TRANSIENT_BODY_RE =
  /overloaded|queue max_wait_ms|queue.{0,20}(?:full|limit)|temporarily (?:unavailable|overloaded)|service unavailable|capacity|try again|stream (?:stalled|sent no first token|closed without)/i;

export function isTransientRouteError(err: unknown): boolean {
  if (isContextLengthError(err)) return false;
  if (isProviderTimeout(err)) return true;
  if (isEmptyMeaningfulStreamError(err)) return true;
  const status = extractStatusCode(err);
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 529)
    return true;
  if (status !== undefined && status !== 500) return false;
  const providerErr = unwrapProviderError(err);
  const text = `${err instanceof Error ? err.message : String(err)} ${providerErr?.body ?? ""}`;
  if (status === 500) return TRANSIENT_BODY_RE.test(text);
  if (isAbortLikeError(err)) return false;
  return (
    TRANSIENT_BODY_RE.test(text) ||
    /timeout|timed out|econnreset|socket|connection (?:reset|closed)/i.test(text)
  );
}

export function extractStatusCode(err: unknown): number | undefined {
  if (err instanceof ProviderAPIError) return err.status;
  if (err instanceof RouteExecutionError) return err.statusCode;
  if (err instanceof Error) {
    const maybeStatus = (err as unknown as { status?: unknown }).status;
    if (typeof maybeStatus === "number") return maybeStatus;
  }
  return undefined;
}

/**
 * Best-effort machine-readable error code for a provider failure. Prefers a
 * top-level `code`, then the `code` inside an
 * OpenAI-shaped JSON body (`{error:{code}}`). Returns undefined when none.
 */
export function extractErrorCode(err: unknown): string | undefined {
  const topLevel = (err as { code?: unknown } | null)?.code;
  if (typeof topLevel === "string" && topLevel.length > 0) return topLevel;
  if (err instanceof ProviderAPIError && typeof err.body === "string" && err.body.length > 0) {
    try {
      const parsed = JSON.parse(err.body) as { error?: { code?: unknown } };
      const code = parsed?.error?.code;
      if (typeof code === "string" && code.length > 0) return code;
    } catch {
      /* body is not JSON */
    }
  }
  // The executor wraps provider errors in RouteExecutionError; the concrete
  // A provider error's machine-readable code survives as
  // `originalError`. Unwrap it so the specific code still reaches the client.
  if (err instanceof RouteExecutionError && err.originalError !== undefined) {
    return extractErrorCode(err.originalError);
  }
  return undefined;
}

export function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  if (
    error instanceof RouteExecutionError &&
    error.originalError !== undefined &&
    isAbortLikeError(error.originalError)
  ) {
    return true;
  }
  return /operation was aborted|request was aborted|aborterror/i.test(error.message);
}

export function isProviderTimeout(err: unknown): boolean {
  return (
    err instanceof ProviderTimeoutError ||
    (err instanceof RouteExecutionError && err.originalError instanceof ProviderTimeoutError)
  );
}

export function isEmptyMeaningfulStreamError(err: unknown): boolean {
  if (!(err instanceof ProviderAPIError)) return false;
  const status = extractStatusCode(err);
  if (status !== 502) return false;
  return /stream ended before emitting meaningful content/i.test(err.message);
}

/**
 * Real upstream context-window overflow (HTTP error body or an error frame
 * inside a 200 stream). The proxy does not estimate prompt size up front; it
 * sends the request and relies on this signal to fall back to the next route.
 */
const CONTEXT_LENGTH_RE =
  /context[_ ]length[_ ]exceeded|maximum context length|context window (?:of|is|has been) exceeded|exceeds? (?:the |its |model'?s? )?(?:maximum )?context (?:window|length|size)|prompt is too long|input (?:is )?too long|too many (?:input )?tokens|reduce the length of the (?:messages|input|prompt)|input tokens? exceed|requested \d+ tokens.*(?:context|maximum)|longer than the model'?s? context/i;

export function isContextLengthError(err: unknown): boolean {
  const providerErr =
    err instanceof ProviderAPIError
      ? err
      : err instanceof RouteExecutionError && err.originalError instanceof ProviderAPIError
        ? err.originalError
        : undefined;
  const status = extractStatusCode(err);
  if (status === 429 || status === 401 || status === 403) return false;
  const text = `${err instanceof Error ? err.message : ""} ${providerErr?.body ?? ""}`;
  // Throughput limits ("too many tokens per minute") are rate limits, not overflow.
  if (/rate[\s_-]?limit|per[\s_-](?:minute|hour|day)|\btpm\b|quota/i.test(text)) return false;
  return CONTEXT_LENGTH_RE.test(text);
}

export function isFallbackWorthy(err: unknown): boolean {
  const status = extractStatusCode(err);
  if (status !== undefined) {
    if (status >= 400 && status < 600) return true;
  }
  if (isAbortLikeError(err)) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return /timeout|timed out|abort|aborted|connect|connection|network|unreachable|reset|failed to fetch|unexpected end|invalid json|json input|server error|internal server error|bad gateway|service unavailable|gateway timeout|too many requests|rate limit|temporarily|overloaded|capacity/.test(
      msg,
    );
  }
  return false;
}

export function shouldCooldownProxyForError(err: unknown): boolean {
  if (isProviderTimeout(err)) return true;
  const status = extractStatusCode(err);
  if (status !== undefined) return status === 502 || status === 503 || status === 504;
  if (err instanceof Error) {
    return /timeout|timed out|connect|connection|network|unreachable|reset|failed to fetch|unexpected end|invalid json|json input|gateway timeout/i.test(
      err.message,
    );
  }
  return false;
}

export function formatErrorForLog(
  err: unknown,
  provider: string,
  model: string,
  apiKey: string | undefined,
): string {
  const parts = [`provider=${provider}`, `model=${model}`];
  const status = extractStatusCode(err);
  if (status !== undefined) parts.push(`status=${status}`);
  if (status === 401 && apiKey !== undefined) {
    const hint = apiKey.length >= 4 ? `...${apiKey.slice(-4)}` : "***";
    parts.push(`key=${hint}`);
  }
  const base = parts.join(", ");
  if (VERBOSE_HTTP_ERRORS) {
    const msg = err instanceof Error ? err.message : String(err);
    return `${base}, error=${msg}`;
  }
  return base;
}

export function resolveErrorAction(providerName: string, err: unknown): ErrorActionResult {
  const status = extractStatusCode(err);
  if (isProviderTimeout(err)) return { action: "fallback_no_cooldown" };
  if (isAbortLikeError(err)) return { action: "fallback_no_cooldown" };
  if (isEmptyMeaningfulStreamError(err)) return { action: "fallback_no_cooldown" };
  // Context overflow is a property of the request vs. this route, not of the
  // key: move to the next route without cooling anything down.
  if (isContextLengthError(err)) return { action: "fallback_no_cooldown" };
  if (
    err instanceof DecisionsProtocolMismatchError ||
    (err instanceof RouteExecutionError &&
      err.originalError instanceof DecisionsProtocolMismatchError)
  ) {
    return { action: "fallback_no_cooldown" };
  }
  // Decisions API validation errors (400/413/422) describe the caller's
  // state/questions, not the key or route health: never cool keys down for them.
  if (
    isDecisionsUpstreamError(err) &&
    status !== undefined &&
    status >= 400 &&
    status < 429 &&
    status !== 401 &&
    status !== 403 &&
    status !== 404
  ) {
    return { action: "fallback_no_cooldown" };
  }
  if (status === undefined) return { action: "model_key_failure" };

  const geminiQuota = classifyGeminiQuota429(providerName, err);
  if (geminiQuota !== undefined) return geminiQuota;

  const resetAware = classifyResetAware429(providerName, err);
  if (resetAware !== undefined) return resetAware;

  if (status === 429 && err instanceof ProviderAPIError) {
    const retryAfter = resolveRetryAfterSeconds(err, providerName);
    const body = err.body?.toLowerCase() ?? "";
    if (
      body.includes("freeusagelimiterror") ||
      body.includes("ratelimiterror") ||
      body.includes("free-models-per-day") ||
      body.includes("rate limit exceeded")
    ) {
      // Account/key quota (e.g. OpenRouter free-models-per-day): bench THIS key
      // for every model of the provider, never the provider's other keys.
      const out: ErrorActionResult = {
        action: PROVIDER_WIDE_429_COOLDOWN ? "provider_cooldown" : "global_key_failure",
      };
      out.cooldownSeconds = retryAfter ?? default429CooldownSeconds(providerName);
      return out;
    }
  }

  const providerErr =
    err instanceof ProviderAPIError
      ? err
      : err instanceof RouteExecutionError && err.originalError instanceof ProviderAPIError
        ? err.originalError
        : undefined;
  const errBody = (
    (providerErr?.body ?? (err instanceof Error ? err.message : "")) ||
    ""
  ).toLowerCase();

  // Cloudflare WAF blocks (Error 1010 / browser_signature_banned) are edge
  // policy, not bad credentials. Treating them as global_key_failure burns
  // every key into cooldown and leaves only dead fallbacks.
  if (status === 403) {
    const body = errBody;
    if (
      body.includes("browser_signature_banned") ||
      body.includes("error-1010") ||
      body.includes("error 1010") ||
      (body.includes("cloudflare_error") && body.includes("access denied"))
    ) {
      return { action: "provider_cooldown", cooldownSeconds: 30 };
    }
    // OpenRouter "agentic harness" gate on some :free models — not a bad key.
    if (
      body.includes("only available on agentic harnesses") ||
      body.includes("gate free endpoints by agentic harness") ||
      (body.includes("failed_routing_step") && body.includes("agentic"))
    ) {
      return { action: "fallback_no_cooldown" };
    }
  }

  // OpenRouter (and similar) retire :free slugs with a stable 404 message.
  // Cycling every key cannot resurrect them — fail this model route once.
  if (status === 404) {
    const body = errBody;
    if (
      body.includes("unavailable for free") ||
      body.includes("is not a valid model id") ||
      body.includes("no endpoints found")
    ) {
      return { action: "fallback_no_cooldown" };
    }
  }

  try {
    const cfg = providerConfigLoader.loadProvider(providerName);
    const handling = cfg.error_handling ?? {};
    const entry = handling[String(status)];
    if (entry !== undefined) {
      const action = entry.action as ErrorAction;
      const cooldown = (entry as { cooldown_seconds?: unknown }).cooldown_seconds;
      if (status === 429) return scoped429Action(providerName, err, action, cooldown);
      const out: ErrorActionResult = { action };
      if (typeof cooldown === "number") out.cooldownSeconds = cooldown;
      return out;
    }
  } catch {
    // fall through to defaults
  }

  if (status === 429) return scoped429Action(providerName, err, "model_key_failure", undefined);

  if (status === 401 || status === 403) return { action: "global_key_failure" };
  return { action: "model_key_failure" };
}

const CONCURRENCY_LIMIT_PATTERN =
  /concurren|simultaneous|parallel (?:request|stream|connection)|too many (?:active|open|in-?flight|ongoing|running) (?:request|stream|connection|session)/i;

/**
 * True when an upstream 429 says the account's concurrent-request/stream limit
 * was hit (load), as opposed to a quota or request-rate limit.
 */
export function isConcurrencyLimitError(err: unknown): boolean {
  if (extractStatusCode(err) !== 429) return false;
  const providerErr = unwrapProviderError(err);
  const texts = [
    err instanceof Error ? err.message : undefined,
    providerErr?.message,
    providerErr?.body,
  ];
  return texts.some((t) => typeof t === "string" && CONCURRENCY_LIMIT_PATTERN.test(t));
}
