import { z } from "zod";
import { EnforceToolCallConfigSchema } from "./enforce.ts";
import { FusionConfigSchema } from "./fusion.ts";
import { HedgedRoutingConfigSchema } from "./hedged.ts";
import { PricingConfigSchema } from "./pricing.ts";
import { PrivacyConfigSchema } from "./privacy.ts";

export const RouteCapabilitiesSchema = z
  .object({
    /** Whether this route can accept image/multimodal chat content. */
    multimodal: z.boolean().optional(),
    /** Optional deployment metadata advertised to MP Connect peers. */
    tools: z.boolean().optional(),
    streaming: z.boolean().optional(),
  })
  .strict();

export type RouteCapabilities = z.infer<typeof RouteCapabilitiesSchema>;

/**
 * Configuration for a single provider route inside a ModelRoutingConfig.
 * Mirrors `app/routing/models.py::RouteConfig`.
 */
export const RouteConfigSchema = z
  .object({
    wire_protocol: z.enum(["openai", "anthropic", "responses", "decisions"]).optional(),
    route_id: z.string().min(1).optional(),
    access_tags: z.array(z.string().min(1)).optional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    base_url: z.string().url().optional(),
    api_key_env: z.array(z.string().min(1)).optional(),
    timeout_seconds: z.number().int().positive().optional(),
    /** Optional override for non-streaming calls, where the upstream header wait covers the whole generation. `timeout_seconds` then acts as a streaming time-to-first-byte budget. */
    nonstream_timeout_seconds: z.number().int().positive().optional(),
    /**
     * Streaming only: max silence (seconds) between upstream SSE payloads after
     * the first payload has arrived. `timeout_seconds` stays the first-token /
     * response-header budget. Omitted = legacy mid-stream window
     * max(120 s, `timeout_seconds`).
     */
    stream_idle_timeout_seconds: z.number().int().positive().optional(),
    cooldown_seconds: z.number().int().nonnegative().optional(),
    /** Per-key in-flight cap for this route; overrides the provider's `concurrency.max_concurrent_requests_per_key`. */
    max_concurrent_requests_per_key: z.number().int().positive().optional(),
    /** Override context window (tokens) when upstream catalog lacks this route's model. */
    context_window: z.number().int().positive().optional(),
    /** Declared route capabilities used for request-aware preflight routing. */
    capabilities: RouteCapabilitiesSchema.optional(),
    /** Pin this route to a single egress proxy env var (e.g. OPENCODE_EGRESS_PROXY_1). */
    egress_proxy_env: z.string().min(1).optional(),
    /** Auth mode override for providers like OpenCode Zen (`public` = Bearer public). */
    auth_mode: z.enum(["public", "key"]).optional(),
    /** Route-level body fields used only when the request omits that OpenAI field. */
    openai_body_defaults: z.record(z.string(), z.unknown()).optional(),
    /** Route-level body fields merged into OpenAI-compatible chat requests. */
    openai_body_extensions: z.record(z.string(), z.unknown()).optional(),
    /** Optional cost assumptions for analytics. */
    pricing: PricingConfigSchema.optional(),
    /**
     * Only use this route when the inbound client's User-Agent matches this
     * case-insensitive regex (e.g. "^opencode/" for upstream free tiers whose
     * terms limit them to that client). Non-matching requests skip the route.
     */
    require_client_user_agent: z.string().min(1).optional(),
    /** Retry this route on upstream HTTP 429 with exponential backoff (honors Retry-After). */
    rate_limit_retry: z
      .object({
        max_retries: z.number().int().min(0).max(10).default(4),
        base_delay_seconds: z.number().positive().default(2),
        max_delay_seconds: z.number().positive().default(20),
        max_total_seconds: z.number().positive().default(50),
      })
      .strict()
      .optional(),
    /**
     * Retry THIS route (rotating keys, exponential backoff with jitter) on
     * transient upstream failures: overload / queue-full 503s, 502/504/529,
     * 429, timeouts, and streams that stalled or closed before the first byte
     * reached the client. No new attempt starts once `max_total_seconds` have
     * elapsed since the first attempt; then the next route (if any) or a clean
     * error. Never retries after streamed output was sent to the client.
     */
    overload_retry: z
      .object({
        max_total_seconds: z.number().positive().max(1800).default(300),
        base_delay_seconds: z.number().positive().default(2),
        max_delay_seconds: z.number().positive().default(15),
        max_passes: z.number().int().min(1).max(500).default(100),
        /**
         * Extra passes allowed after a first-token / no-response timeout on
         * this route within one request (0 = never retry a timeout). Other
         * transient failures (429 / 503 / 502 ...) are unaffected. The first
         * attempt always gets the full configured timeout.
         */
        max_timeout_retries: z.number().int().min(0).max(20).default(1),
        /**
         * No new retry attempt starts unless at least this much of
         * `max_total_seconds` remains; retry attempts are also capped to the
         * remaining budget. Default: min(30, max_total_seconds / 10).
         */
        min_attempt_seconds: z.number().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type RouteConfig = z.infer<typeof RouteConfigSchema>;

/**
 * Configuration for a single logical model.
 * Mirrors `app/routing/models.py::ModelRoutingConfig` with the new
 * `enforce_tool_call` field added for per-model validation control.
 */
export const ModelRoutingConfigSchema = z
  .object({
    logical_name: z.string().min(1),
    timeout_seconds: z.number().int().positive().default(60),
    default_cooldown_seconds: z.number().int().nonnegative().default(180),
    enforce_tool_call: EnforceToolCallConfigSchema.optional(),
    hedged_routing: HedgedRoutingConfigSchema.optional(),
    /** When present, the request is dispatched to FusionRouter for multi-model orchestration. */
    fusion: FusionConfigSchema.optional(),
    /** Optional Privacy Shield override for this logical model. */
    privacy: PrivacyConfigSchema.optional(),
    /** Buffer streamed tool-call deltas until the upstream completes the tool call. */
    buffer_partial_tool_calls: z.boolean().default(false),
    /** Re-chunk streamed content deltas into a smooth, paced stream. */
    smooth_streaming: z.boolean().optional(),
    /** Default context window (tokens) for routes that omit `context_window`. */
    context_window: z.number().int().positive().optional(),
    /** Optional logical-model cost assumptions for analytics. */
    pricing: PricingConfigSchema.optional(),
    /** Persist full request/response envelopes for this logical model. Defaults off. */
    persist_completions: z.boolean().optional(),
    /** Non-stream responses: send 200 headers early and drip whitespace until the JSON is ready (defeats CDN 100 s timeouts). Default: on for kimi-web routes. */
    nonstream_keepalive: z.boolean().optional(),
    model_routings: z.array(RouteConfigSchema).min(1),
    fallback_model_routings: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfigSchema>;

/**
 * A concrete route resolved from a logical model config with credentials + URL baked in.
 */
export interface ResolvedRoute {
  sourceLogicalModel: string;
  wireProtocol: "openai" | "anthropic" | "responses" | "decisions";
  provider: string;
  model: string;
  baseUrl: string | undefined;
  apiKey: string;
  apiKeyEnvVar: string;
  timeoutSeconds: number;
  /** Non-streaming override for `timeoutSeconds` (route `nonstream_timeout_seconds`). */
  nonstreamTimeoutSeconds?: number;
  /** Mid-stream idle window for streaming (route `stream_idle_timeout_seconds`). */
  streamIdleTimeoutSeconds?: number;
  cooldownSeconds: number;
  /** HTTP(S) egress proxy URL for this attempt (Bun fetch `proxy` option). */
  egressProxyUrl?: string;
  /** Env var that supplied `egressProxyUrl`, for logging/cooldown scoping. */
  egressProxyEnvVar?: string;
  /** Extra headers forwarded to the upstream provider (e.g. x-opencode-*). */
  extraHeaders?: Record<string, string>;
  /** Inbound client headers (credentials stripped), for passthrough transports. */
  clientHeaders?: Record<string, string>;
  /** Conversation identity for subscription-pool session affinity. */
  sessionKey?: string;
  /** Route-level OpenAI body defaults applied before the client request. */
  openaiBodyDefaults?: Record<string, unknown>;
  /** Route-level body fields merged into OpenAI-compatible chat requests. */
  openaiBodyExtensions?: Record<string, unknown>;
  /** Avoid exposing half-built streamed tool calls to strict clients. */
  bufferPartialToolCalls?: boolean;
  /** Re-chunk content deltas into a smooth, paced stream. */
  smoothStreaming?: boolean;
}

export interface Attempt {
  route: ResolvedRoute;
  attemptNumber: number;
  isFallbackRoute: boolean;
}

export interface AttemptResult {
  attempt: Attempt;
  success: boolean;
  response: unknown;
  error: string | undefined;
  errorType: string | undefined;
  statusCode: number | undefined;
  durationMs: number | undefined;
}

/** Custom error thrown when every route has been exhausted. */
export class RoutingError extends Error {
  readonly logicalModel: string;
  readonly attemptedRoutes: Attempt[];
  readonly errors: Array<Record<string, unknown>>;
  /**
   * Decisions requests only: the raw upstream HTTP error (status + body) of the
   * last route attempt that got an HTTP error response, so the decisions route
   * can relay the provider's error body untouched.
   */
  upstreamHttpError?: { status: number; body: string; contentType?: string };
  /**
   * Seconds after which a retry may succeed (open circuit, every key cooling
   * down, retry budget exhausted). Surfaced to clients as `Retry-After`.
   */
  retryAfterSeconds?: number;

  constructor(
    logicalModel: string,
    attemptedRoutes: Attempt[],
    errors: Array<Record<string, unknown>>,
    message: string,
  ) {
    super(message);
    this.name = "RoutingError";
    this.logicalModel = logicalModel;
    this.attemptedRoutes = attemptedRoutes;
    this.errors = errors;
  }

  summary(): string {
    return (
      `All ${this.attemptedRoutes.length} routes failed for ` +
      `'${this.logicalModel}' with ${this.errors.length} error(s)`
    );
  }

  /**
   * When every recorded route failure collapses to a single actionable cause
   * (same specific status across all attempts, or a lone attempt), return that
   * cause so callers can surface the provider's real message/status/code to
   * the client instead of a generic "all routes failed" wrapper. This keeps
   * conditions like a Prism session/usage rejection (401/403) or a payload
   * that is too large (413) visible to clients such as OpenCode rather than
   * flattening them into an opaque 503 with a null code (the silent-empty
   * stream symptom). Returns undefined when the failures are heterogeneous or
   * carry no specific status.
   */
  dominantError():
    | {
        message: string;
        status: number;
        code: string | undefined;
        type: string | undefined;
        retryAfterSeconds?: number;
      }
    | undefined {
    if (this.errors.length === 0) return undefined;
    const withStatus = this.errors.filter((e) => typeof e["status_code"] === "number");
    if (withStatus.length !== this.errors.length) return undefined;
    const statuses = new Set(withStatus.map((e) => e["status_code"] as number));
    if (statuses.size !== 1) return undefined;
    const status = withStatus[0]!["status_code"] as number;
    // Only surface specific, actionable client/upstream conditions. Generic
    // 500/502 stay wrapped so unrelated flakiness is not mistaken for a
    // definitive client-actionable failure.
    const ACTIONABLE = new Set([400, 401, 403, 404, 408, 413, 422, 429, 503, 504]);
    if (!ACTIONABLE.has(status)) return undefined;
    const codes = new Set(
      withStatus
        .map((e) => (typeof e["error_code"] === "string" ? (e["error_code"] as string) : undefined))
        .filter((c): c is string => c !== undefined),
    );
    const code = codes.size === 1 ? [...codes][0] : undefined;
    const last = withStatus[withStatus.length - 1]!;
    const message = typeof last["error"] === "string" ? (last["error"] as string) : this.message;
    const type =
      typeof last["error_type"] === "string" ? (last["error_type"] as string) : undefined;
    // Every route was throttled: hint the longest retry-after any route asked for.
    const ras = withStatus
      .map((e) => e["retry_after_seconds"])
      .filter((v): v is number => typeof v === "number" && v > 0);
    const retryAfterSeconds = status === 429 && ras.length > 0 ? Math.max(...ras) : undefined;
    return {
      message,
      status,
      code,
      type,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }

  toJSON(): Record<string, unknown> {
    return {
      logical_model: this.logicalModel,
      attempted_routes_count: this.attemptedRoutes.length,
      errors: this.errors,
      message: this.message,
    };
  }
}
