import { z } from "zod";

export const PrivacyModeSchema = z.enum(["off", "audit", "enforce"]);
export type PrivacyMode = z.infer<typeof PrivacyModeSchema>;

export const PrivacyProfileSchema = z.enum(["fast", "balanced", "strict"]);
export type PrivacyProfile = z.infer<typeof PrivacyProfileSchema>;

export const PrivacyActionSchema = z.enum([
  "vault",
  "surrogate",
  "redact",
  "block",
  "audit",
  "keep",
]);
export type PrivacyAction = z.infer<typeof PrivacyActionSchema>;

export const PrivacyFailModeSchema = z.enum(["closed", "open"]);
export type PrivacyFailMode = z.infer<typeof PrivacyFailModeSchema>;

export const PrivacyVaultBackendSchema = z.enum(["memory", "shared-sqlite", "stateless"]);
export type PrivacyVaultBackend = z.infer<typeof PrivacyVaultBackendSchema>;

export const PrivacyImagePolicySchema = z.enum(["allow", "block", "ocr"]);
export type PrivacyImagePolicy = z.infer<typeof PrivacyImagePolicySchema>;

export const PrivacyAudioPolicySchema = z.enum(["allow", "block", "scan_output"]);
export type PrivacyAudioPolicy = z.infer<typeof PrivacyAudioPolicySchema>;

export const PrivacyDeniedRehydrateSchema = z.union([
  z.enum(["block", "keep", "redact"]),
  z.record(z.string(), z.enum(["block", "keep", "redact"])),
]);
export type PrivacyDeniedRehydrate = z.infer<typeof PrivacyDeniedRehydrateSchema>;

export const PrivacyDirectionsSchema = z
  .object({
    inbound: z.boolean(),
    outbound: z.boolean(),
    tool_calls: z.boolean(),
    storage: z.boolean(),
  })
  .partial()
  .strict();

export const PrivacyClassifierConfigSchema = z
  .object({
    enabled: z.boolean(),
    model: z.string().min(1),
    threshold: z.number().min(0).max(1),
    max_chars: z.number().int().positive(),
    timeout_ms: z.number().int().positive(),
    batch_size: z.number().int().positive(),
    require_classifier: z.boolean(),
  })
  .partial()
  .strict();

export const PrivacyDetectorsConfigSchema = z
  .object({
    literals: z.object({ enabled: z.boolean() }).partial().strict(),
    regex: z
      .object({
        enabled: z.boolean(),
        packs: z.array(z.string().min(1)),
      })
      .partial()
      .strict(),
    validators: z.object({ enabled: z.boolean() }).partial().strict(),
    entropy: z
      .object({
        enabled: z.boolean(),
        min_length: z.number().int().positive(),
        threshold: z.number().min(0).max(8),
      })
      .partial()
      .strict(),
    classifier: PrivacyClassifierConfigSchema,
  })
  .partial()
  .strict();

export const PrivacyStreamingConfigSchema = z
  .object({
    holdback_chars: z.number().int().min(0).max(16_384),
    holdback_chars_classifier: z.number().int().min(0).max(65_536),
    holdback_ms: z.number().int().min(0).max(10_000),
    tool_call_buffer: z.boolean(),
    strict_buffer_full_response: z.boolean(),
  })
  .partial()
  .strict();

export const PrivacyVaultConfigSchema = z
  .object({
    backend: PrivacyVaultBackendSchema,
    ttl_seconds: z.number().int().positive(),
    max_entries_per_session: z.number().int().positive(),
    max_sessions: z.number().int().positive(),
    rehydrate_in_reasoning: z.boolean(),
    rehydrate_in_code_blocks: z.boolean(),
  })
  .partial()
  .strict();

export const PrivacyRehydrateRuleSchema = z
  .object({
    tool: z.string().min(1),
    arg_paths: z.array(z.string().min(1)).default(["*"]),
    secret_kinds: z.array(z.string().min(1)).default(["*"]),
    destinations: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const PrivacyToolBlockRuleSchema = z
  .object({
    tool: z.string().min(1),
    command_policy: z.string().min(1).optional(),
    deny_if: z.enum(["contains_secret_token", "contains_any_token"]).optional(),
    reason: z.string().optional(),
  })
  .strict();

export const PrivacyToolPolicyConfigSchema = z
  .object({
    default_action: z.enum(["allow", "block", "audit"]),
    default_rehydrate: z.enum(["deny", "allow"]),
    on_denied_rehydrate: PrivacyDeniedRehydrateSchema,
    block_response: z.enum(["in_band", "http_403"]),
    schema_validation: z.enum(["off", "warn", "block"]),
    command_parser: z.enum(["tree-sitter-bash", "conservative"]),
    fail_closed_on_parse_error: z.boolean(),
    rehydrate_rules: z.array(PrivacyRehydrateRuleSchema),
    block_rules: z.array(PrivacyToolBlockRuleSchema),
  })
  .partial()
  .strict();

export const PrivacyStorageConfigSchema = z
  .object({
    redact_completions: z.boolean(),
    redact_response_store: z.boolean(),
    redact_fusion_cache: z.boolean(),
    redact_errors: z.boolean(),
    store_raw: z.boolean(),
  })
  .partial()
  .strict();

export const PrivacyAuditConfigSchema = z
  .object({
    emit_events: z.boolean(),
    log_preview: z.boolean(),
    retention_days: z.number().int().positive(),
  })
  .partial()
  .strict();

/**
 * Privacy Shield configuration. Used both as the global policy file shape
 * (`config/privacy/policy.json`) and as the optional per-model override
 * (`ModelRoutingConfig.privacy`). All fields are optional; the server merges
 * them over built-in defaults.
 */
export const PrivacyConfigSchema = z
  .object({
    version: z.number().int().positive().optional(),
    mode: PrivacyModeSchema.optional(),
    profile: PrivacyProfileSchema.optional(),
    fail_mode: PrivacyFailModeSchema.optional(),
    allow_client_disable: z.boolean().optional(),
    directions: PrivacyDirectionsSchema.optional(),
    actions: z.record(z.string(), PrivacyActionSchema).optional(),
    detectors: PrivacyDetectorsConfigSchema.optional(),
    streaming: PrivacyStreamingConfigSchema.optional(),
    vault: PrivacyVaultConfigSchema.optional(),
    tool_policy: PrivacyToolPolicyConfigSchema.optional(),
    storage: PrivacyStorageConfigSchema.optional(),
    audit: PrivacyAuditConfigSchema.optional(),
    images: PrivacyImagePolicySchema.optional(),
    audio: PrivacyAudioPolicySchema.optional(),
  })
  .partial()
  .strict();

export type PrivacyConfig = z.infer<typeof PrivacyConfigSchema>;

export const PrivacyValidatorSchema = z.enum([
  "luhn",
  "iban",
  "jwt",
  "pem",
  "ipv4",
  "ipv6",
  "mac",
  "ssn",
]);
export type PrivacyValidator = z.infer<typeof PrivacyValidatorSchema>;

export const PrivacyRegexRuleSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("regex"),
    kind: z.string().min(1),
    pattern: z.string().min(1).max(512),
    flags: z.string().max(8).optional(),
    keywords: z.array(z.string().min(1)).optional(),
    secret_group: z.number().int().min(0).max(20).optional(),
    entropy: z.number().min(0).max(8).optional(),
    validator: PrivacyValidatorSchema.optional(),
    allowlist: z.array(z.string().min(1)).optional(),
    action: PrivacyActionSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const PrivacyLiteralRuleSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("literal"),
    kind: z.string().min(1),
    values: z.array(z.string().min(1)).min(1),
    case_sensitive: z.boolean().optional(),
    action: PrivacyActionSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const PrivacyCommandPolicyRuleSchema = z
  .object({
    id: z.string().min(1),
    argv0: z.array(z.string().min(1)).optional(),
    flags_any: z.array(z.string().min(1)).optional(),
    paths_any: z.array(z.string().min(1)).optional(),
    args_all: z.array(z.string().min(1)).optional(),
    args_any: z.array(z.string().min(1)).optional(),
    raw_contains: z.array(z.string().min(1)).optional(),
    pipeline_any: z.array(z.array(z.string().min(1)).min(2)).optional(),
    no_args: z.boolean().optional(),
    remote_target: z.boolean().optional(),
    reason: z.string().optional(),
    action: z.enum(["block", "audit"]).optional(),
  })
  .strict();

export const PrivacyCommandRuleSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("command"),
    kind: z.string().min(1).default("command"),
    command_rules: z.array(PrivacyCommandPolicyRuleSchema).min(1),
    enabled: z.boolean().optional(),
  })
  .strict();

export const PrivacyRuleSchema = z.discriminatedUnion("type", [
  PrivacyRegexRuleSchema,
  PrivacyLiteralRuleSchema,
  PrivacyCommandRuleSchema,
]);
export type PrivacyRule = z.infer<typeof PrivacyRuleSchema>;
export type PrivacyRegexRule = z.infer<typeof PrivacyRegexRuleSchema>;
export type PrivacyLiteralRule = z.infer<typeof PrivacyLiteralRuleSchema>;
export type PrivacyCommandRule = z.infer<typeof PrivacyCommandRuleSchema>;
export type PrivacyCommandPolicyRule = z.infer<typeof PrivacyCommandPolicyRuleSchema>;

export const PrivacyFindingSchema = z.object({
  ruleId: z.string(),
  kind: z.string(),
  action: PrivacyActionSchema,
  source: z.enum(["literal", "regex", "validator", "entropy", "classifier", "tool", "media"]),
  direction: z.enum(["inbound", "outbound", "tool_call", "storage"]),
  fieldPath: z.string().optional(),
  spanLength: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).optional(),
  tokenId: z.string().optional(),
  preview: z.string().optional(),
});
export type PrivacyFinding = z.infer<typeof PrivacyFindingSchema>;
