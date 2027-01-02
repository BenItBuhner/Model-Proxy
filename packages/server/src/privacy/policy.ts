import type {
  PrivacyAction,
  PrivacyConfig,
  PrivacyMode,
  PrivacyProfile,
} from "@model-proxy/contracts/schemas/privacy.ts";

import type { ResolvedPrivacyPolicy } from "./types.ts";

export const DEFAULT_PRIVACY_POLICY: ResolvedPrivacyPolicy = {
  version: 1,
  mode: "off",
  profile: "balanced",
  failMode: "closed",
  allowClientDisable: false,
  directions: {
    inbound: true,
    outbound: true,
    toolCalls: true,
    storage: true,
  },
  actions: {
    "secret.credential": "vault",
    "secret.api_key": "vault",
    "secret.private_key": "redact",
    "secret.crypto_seed": "redact",
    "pii.person": "surrogate",
    "pii.email": "surrogate",
    "pii.phone": "surrogate",
    "pii.address": "surrogate",
    "pii.government_id": "vault",
    "fin.account": "vault",
    "fin.card": "vault",
    "fin.iban": "vault",
    "net.ip": "surrogate",
    "net.mac": "surrogate",
    "net.url": "vault",
    custom: "vault",
  },
  detectors: {
    literals: { enabled: true },
    regex: {
      enabled: true,
      packs: ["default-secrets", "default-pii", "default-crypto", "default-network"],
    },
    validators: { enabled: true },
    entropy: { enabled: true, minLength: 20, threshold: 4.2 },
    classifier: {
      enabled: false,
      model: "privaite-pii-minilm-int8",
      threshold: 0.55,
      maxChars: 8000,
      timeoutMs: 250,
      batchSize: 8,
      requireClassifier: false,
    },
  },
  streaming: {
    holdbackChars: 96,
    holdbackCharsClassifier: 256,
    holdbackMs: 60,
    toolCallBuffer: true,
    strictBufferFullResponse: false,
  },
  vault: {
    backend: "memory",
    ttlSeconds: 900,
    maxEntriesPerSession: 10_000,
    maxSessions: 1_000,
    rehydrateInReasoning: false,
    rehydrateInCodeBlocks: true,
  },
  toolPolicy: {
    defaultAction: "allow",
    defaultRehydrate: "deny",
    onDeniedRehydrate: { secret: "block", pii: "keep" },
    blockResponse: "in_band",
    schemaValidation: "warn",
    commandParser: "conservative",
    failClosedOnParseError: true,
    rehydrateRules: [
      {
        tool: "browser.fill",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
      {
        tool: "browser.type",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
      {
        tool: "playwright.fill",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
      {
        tool: "puppeteer.type",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
      {
        tool: "computer.type",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
      {
        tool: "desktop.type",
        arg_paths: [
          "password",
          "passwd",
          "secret",
          "token",
          "apiKey",
          "api_key",
          "credential",
          "value",
        ],
        secret_kinds: ["secret.*"],
      },
    ],
    blockRules: [
      { tool: "shell.exec", command_policy: "default-commands" },
      { tool: "bash", command_policy: "default-commands" },
      { tool: "terminal.run", command_policy: "default-commands" },
      { tool: "http.request", deny_if: "contains_secret_token" },
      { tool: "http.fetch", deny_if: "contains_secret_token" },
      { tool: "fetch", deny_if: "contains_secret_token" },
      { tool: "webhook.send", deny_if: "contains_secret_token" },
      { tool: "email.send", deny_if: "contains_secret_token" },
      { tool: "write_file", deny_if: "contains_secret_token" },
    ],
  },
  storage: {
    redactCompletions: true,
    redactResponseStore: true,
    redactFusionCache: true,
    redactErrors: true,
    storeRaw: false,
  },
  audit: {
    emitEvents: true,
    logPreview: false,
    retentionDays: 7,
  },
  images: "allow",
  audio: "allow",
};

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepMerge<T extends PlainObject>(base: T, override: PlainObject | undefined): T {
  if (override === undefined) return { ...base };
  const out: PlainObject = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const current = out[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      out[key] = deepMerge(current, value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

function profileDefaults(profile: PrivacyProfile): PrivacyConfig {
  if (profile === "fast") {
    return {
      profile: "fast",
      detectors: { classifier: { enabled: false } },
      streaming: {
        holdback_chars: 64,
        holdback_chars_classifier: 64,
        strict_buffer_full_response: false,
      },
      tool_policy: { schema_validation: "warn" },
      images: "allow",
      audio: "allow",
    };
  }
  if (profile === "strict") {
    return {
      profile: "strict",
      streaming: {
        holdback_chars: 256,
        holdback_chars_classifier: 512,
        strict_buffer_full_response: true,
      },
      tool_policy: { schema_validation: "block", fail_closed_on_parse_error: true },
      images: "block",
      audio: "block",
    };
  }
  return {
    profile: "balanced",
    streaming: {
      holdback_chars: 96,
      holdback_chars_classifier: 256,
      strict_buffer_full_response: false,
    },
    tool_policy: { schema_validation: "warn" },
    images: "allow",
    audio: "allow",
  };
}

const MODE_RANK: Record<PrivacyMode, number> = { off: 0, audit: 1, enforce: 2 };

function parseHeaderMode(raw: string | undefined): PrivacyMode | undefined {
  if (raw === undefined) return undefined;
  const values = raw
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value === "off" || value === "audit" || value === "enforce");
  if (values.length === 0) return undefined;
  return values.sort(
    (a, b) => MODE_RANK[b as PrivacyMode] - MODE_RANK[a as PrivacyMode],
  )[0] as PrivacyMode;
}

function normalizeActions(
  base: Record<string, PrivacyAction>,
  override: Record<string, PrivacyAction> | undefined,
): Record<string, PrivacyAction> {
  return { ...base, ...(override ?? {}) };
}

function normalizeDeniedRehydrate(
  value: ResolvedPrivacyPolicy["toolPolicy"]["onDeniedRehydrate"],
): ResolvedPrivacyPolicy["toolPolicy"]["onDeniedRehydrate"] {
  return value;
}

/**
 * Resolve the effective policy with precedence:
 *   request header (tighten only) > per-model override > global policy > profile defaults > built-ins.
 */
export function resolvePrivacyPolicy(
  globalConfig: PrivacyConfig | undefined,
  modelConfig: PrivacyConfig | undefined,
  options: { headerMode?: string; allowClientDisable?: boolean } = {},
): ResolvedPrivacyPolicy {
  const profile = modelConfig?.profile ?? globalConfig?.profile ?? DEFAULT_PRIVACY_POLICY.profile;
  const globalProfile = globalConfig?.profile ?? DEFAULT_PRIVACY_POLICY.profile;
  let mergedRaw = deepMerge(
    DEFAULT_PRIVACY_POLICY as unknown as PlainObject,
    profileDefaults(globalProfile) as PlainObject,
  );
  mergedRaw = deepMerge(mergedRaw, (globalConfig ?? {}) as PlainObject);
  if (modelConfig?.profile !== undefined) {
    mergedRaw = deepMerge(mergedRaw, profileDefaults(modelConfig.profile) as PlainObject);
  }
  const merged = deepMerge(mergedRaw, (modelConfig ?? {}) as PlainObject) as unknown as {
    version: number;
    mode: PrivacyMode;
    profile: PrivacyProfile;
    fail_mode: "closed" | "open";
    allow_client_disable: boolean;
    directions: { inbound?: boolean; outbound?: boolean; tool_calls?: boolean; storage?: boolean };
    actions: Record<string, PrivacyAction>;
    detectors: PrivacyConfig["detectors"];
    streaming: PrivacyConfig["streaming"];
    vault: PrivacyConfig["vault"];
    tool_policy: PrivacyConfig["tool_policy"];
    storage: PrivacyConfig["storage"];
    audit: PrivacyConfig["audit"];
    images: "allow" | "block" | "ocr";
    audio: "allow" | "block" | "scan_output";
  };

  const allowClientDisable = options.allowClientDisable ?? merged.allow_client_disable ?? false;
  let mode = merged.mode ?? "off";
  const headerMode = parseHeaderMode(options.headerMode);
  if (headerMode !== undefined) {
    if (headerMode === "off") {
      if (allowClientDisable) mode = "off";
    } else if (MODE_RANK[headerMode] > MODE_RANK[mode]) {
      mode = headerMode;
    }
  }

  const d = merged.detectors ?? {};
  const s = merged.streaming ?? {};
  const v = merged.vault ?? {};
  const tp = merged.tool_policy ?? {};
  const st = merged.storage ?? {};
  const au = merged.audit ?? {};

  return {
    version: merged.version ?? 1,
    mode,
    profile: merged.profile ?? profile,
    failMode: merged.fail_mode ?? "closed",
    allowClientDisable,
    directions: {
      inbound: merged.directions?.inbound ?? true,
      outbound: merged.directions?.outbound ?? true,
      toolCalls: merged.directions?.tool_calls ?? true,
      storage: merged.directions?.storage ?? true,
    },
    actions: normalizeActions(DEFAULT_PRIVACY_POLICY.actions, merged.actions),
    detectors: {
      literals: { enabled: d.literals?.enabled ?? true },
      regex: {
        enabled: d.regex?.enabled ?? true,
        packs: d.regex?.packs ?? DEFAULT_PRIVACY_POLICY.detectors.regex.packs,
      },
      validators: { enabled: d.validators?.enabled ?? true },
      entropy: {
        enabled: d.entropy?.enabled ?? true,
        minLength: d.entropy?.min_length ?? 20,
        threshold: d.entropy?.threshold ?? 4.2,
      },
      classifier: {
        enabled: d.classifier?.enabled ?? false,
        model: d.classifier?.model ?? "privaite-pii-minilm-int8",
        threshold: d.classifier?.threshold ?? 0.55,
        maxChars: d.classifier?.max_chars ?? 8000,
        timeoutMs: d.classifier?.timeout_ms ?? 250,
        batchSize: d.classifier?.batch_size ?? 8,
        requireClassifier: d.classifier?.require_classifier ?? false,
      },
    },
    streaming: {
      holdbackChars: s.holdback_chars ?? 96,
      holdbackCharsClassifier: s.holdback_chars_classifier ?? 256,
      holdbackMs: s.holdback_ms ?? 60,
      toolCallBuffer: s.tool_call_buffer ?? true,
      strictBufferFullResponse: s.strict_buffer_full_response ?? false,
    },
    vault: {
      backend: v.backend ?? "memory",
      ttlSeconds: v.ttl_seconds ?? 900,
      maxEntriesPerSession: v.max_entries_per_session ?? 10_000,
      maxSessions: v.max_sessions ?? 1_000,
      rehydrateInReasoning: v.rehydrate_in_reasoning ?? false,
      rehydrateInCodeBlocks: v.rehydrate_in_code_blocks ?? true,
    },
    toolPolicy: {
      defaultAction: tp.default_action ?? "allow",
      defaultRehydrate: tp.default_rehydrate ?? "deny",
      onDeniedRehydrate: normalizeDeniedRehydrate(
        tp.on_denied_rehydrate ?? { secret: "block", pii: "keep" },
      ),
      blockResponse: tp.block_response ?? "in_band",
      schemaValidation: tp.schema_validation ?? "warn",
      commandParser: tp.command_parser ?? "conservative",
      failClosedOnParseError: tp.fail_closed_on_parse_error ?? true,
      rehydrateRules: tp.rehydrate_rules ?? DEFAULT_PRIVACY_POLICY.toolPolicy.rehydrateRules,
      blockRules: tp.block_rules ?? DEFAULT_PRIVACY_POLICY.toolPolicy.blockRules,
    },
    storage: {
      redactCompletions: st.redact_completions ?? true,
      redactResponseStore: st.redact_response_store ?? true,
      redactFusionCache: st.redact_fusion_cache ?? true,
      redactErrors: st.redact_errors ?? true,
      storeRaw: st.store_raw ?? false,
    },
    audit: {
      emitEvents: au.emit_events ?? true,
      logPreview: au.log_preview ?? false,
      retentionDays: au.retention_days ?? 7,
    },
    images: merged.images ?? "allow",
    audio: merged.audio ?? "allow",
  };
}
