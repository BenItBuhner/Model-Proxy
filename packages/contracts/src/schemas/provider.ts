import { z } from "zod";
import { PricingConfigSchema } from "./pricing.ts";

const EnvSubstitutedUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.includes("${") || z.string().url().safeParse(value).success,
    "Expected a valid URL or an environment-substituted URL like ${PROVIDER_BASE_URL}.",
  );

/** Schema for `config/providers/<name>.json` files. */

export const ApiKeyPatternSchema = z
  .object({
    env_var_pattern: z.string().optional(),
    env_var_patterns: z.array(z.string().min(1)).default([]),
    /** Used when no env vars match (e.g. OpenCode Zen free tier uses `"public"`). */
    default_value: z.string().optional(),
    description: z.string().optional(),
    pricing_by_env_var: z.record(z.string(), PricingConfigSchema).optional(),
  })
  .passthrough();

export const EgressProxyVerificationSchema = z
  .object({
    enabled: z.boolean().default(false),
    url: EnvSubstitutedUrlSchema.optional(),
    method: z.enum(["GET", "POST", "HEAD"]).default("GET"),
    success_statuses: z.array(z.number().int().positive()).default([200]),
    timeout_ms: z.number().int().positive().default(15000),
    auth: z.enum(["none", "public", "provider_key"]).default("provider_key"),
  })
  .passthrough();

export const EgressProxiesSchema = z
  .object({
    enabled: z.boolean().default(true),
    env_var_patterns: z.array(z.string().min(1)).default([]),
    cooldown_seconds: z.number().int().nonnegative().default(86400),
    description: z.string().optional(),
    verification: EgressProxyVerificationSchema.optional(),
  })
  .passthrough();

export const EndpointsSchema = z
  .object({
    base_url: EnvSubstitutedUrlSchema,
    completions: z.string().min(1),
    streaming: z.string().min(1).optional(),
    responses: z.string().min(1).optional(),
    responses_streaming: z.string().min(1).optional(),
    /** OpenRouter Decisions API path (System One decision models). Defaults to "/decisions". */
    decisions: z.string().min(1).optional(),
    audio_transcriptions: z.string().min(1).optional(),
    audio_translations: z.string().min(1).optional(),
    audio_streaming: z.string().min(1).optional(),
    compatible_format: z.enum(["openai", "anthropic", "responses"]).default("openai"),
  })
  .passthrough();

export const AuthenticationSchema = z
  .object({
    type: z.enum(["bearer", "x-api-key", "api-key-header", "none"]),
    header_name: z.string().min(1).optional(),
    header_format: z.string().optional(),
    additional_headers: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const RequestConfigSchema = z
  .object({
    timeout_seconds: z.number().int().positive().default(60),
    max_retries: z.number().int().nonnegative().default(0),
    retry_on_status: z.array(z.number().int()).default([]),
    default_parameters: z.record(z.string(), z.unknown()).default({}),
    required_parameters: z.array(z.string()).default([]),
    bust_prefix_cache: z.boolean().optional(),
    retry_unusable_output: z.boolean().optional(),
  })
  .passthrough();

export const RateLimitingSchema = z
  .object({
    enabled: z.boolean().default(false),
    requests_per_minute: z.number().int().positive().nullable().optional(),
    tokens_per_minute: z.number().int().positive().nullable().optional(),
    cooldown_seconds: z.number().int().nonnegative().default(180),
  })
  .passthrough();

/**
 * Per-key concurrency limits (e.g. an upstream that allows N concurrent
 * streams per account). Omitted / null = unlimited (plain round-robin).
 */
export const KeyConcurrencySchema = z
  .object({
    /** Max in-flight requests (streaming + non-streaming) per API key. */
    max_concurrent_requests_per_key: z.number().int().positive().nullable().optional(),
    /**
     * How long a request waits for a free slot when every usable key is at
     * its cap before the route gives up (429 + Retry-After, or the next
     * fallback route). 0 = never wait. Default 30 s, or the route's remaining
     * `overload_retry.max_total_seconds` budget when that is configured.
     */
    queue_timeout_seconds: z.number().nonnegative().max(1800).optional(),
  })
  .passthrough();

export const ErrorActionSchema = z
  .object({
    action: z.enum([
      "global_key_failure",
      "model_key_failure",
      "route_failure",
      "provider_cooldown",
      "fallback_no_cooldown",
      "auto_fix_tool_responses",
      "retry",
      "pass_through",
    ]),
  })
  .passthrough();

/**
 * Runtime adapter used for a provider. `openai-compat` covers every plain
 * OpenAI-compatible upstream; the rest select specialty adapters. When
 * omitted, the type is inferred from well-known provider names and falls
 * back to `openai-compat` — adding a new OpenAI-compatible provider is
 * pure JSON, zero code.
 */
export const ProviderTypeSchema = z.enum([
  "openai-compat",
  "anthropic",
  "gemini",
  "opencode",
  "codex",
  "supergrok",
  "prism-astra",
  "kimi-web",
  // Pooled Claude subscriptions (Claude Code traffic only).
  "claude-subscription",
]);

export type ProviderType = z.infer<typeof ProviderTypeSchema>;

/**
 * Consumer-subscription and browser-session transports kept for operators who
 * already run them locally. They are opt-out (`MODEL_PROXY_LEGACY_PROVIDERS=off`)
 * and are never needed for official-API deployments.
 */
export const LEGACY_PROVIDER_TYPES = [
  "opencode",
  "codex",
  "supergrok",
  "prism-astra",
  "kimi-web",
  "claude-subscription",
] as const satisfies readonly ProviderType[];

export function isLegacyProviderType(type: string | undefined): boolean {
  return type !== undefined && (LEGACY_PROVIDER_TYPES as readonly string[]).includes(type);
}

export const ProviderConfigSchema = z
  .object({
    name: z.string().min(1),
    display_name: z.string().optional(),
    type: ProviderTypeSchema.optional(),
    enabled: z.boolean().default(true),
    api_keys: ApiKeyPatternSchema,
    endpoints: EndpointsSchema,
    authentication: AuthenticationSchema,
    request_config: RequestConfigSchema.prefault({}),
    rate_limiting: RateLimitingSchema.prefault({}),
    models: z.record(z.string(), z.unknown()).default({}),
    /**
     * Set to `false` for upstreams that have no `GET /v1/models` (browser
     * session transports, job brokers). Context windows then come from
     * `models.<id>.context_length` or the route/model config.
     */
    model_discovery: z.boolean().optional(),
    default_pricing: PricingConfigSchema.optional(),
    error_handling: z.record(z.string(), ErrorActionSchema).default({}),
    proxy_support: z
      .object({
        enabled: z.boolean().default(false),
        base_url_override: EnvSubstitutedUrlSchema.nullable().optional(),
        description: z.string().optional(),
      })
      .passthrough()
      .optional(),
    model_mapping: z.record(z.string(), z.string()).default({}),
    egress_proxies: EgressProxiesSchema.optional(),
    concurrency: KeyConcurrencySchema.optional(),
  })
  .passthrough();

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type EndpointConfig = z.infer<typeof EndpointsSchema>;
export type AuthenticationConfig = z.infer<typeof AuthenticationSchema>;
