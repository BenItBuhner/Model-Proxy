import type {
  PrivacyAction,
  PrivacyConfig,
  PrivacyFinding,
  PrivacyMode,
  PrivacyProfile,
  PrivacyRule,
} from "@model-proxy/contracts/schemas/privacy.ts";

export type PrivacyProtocol = "openai" | "anthropic" | "responses";
export type PrivacyDirection = "inbound" | "outbound" | "tool_call" | "storage";
export type PrivacySource = "literal" | "regex" | "validator" | "entropy" | "classifier" | "tool";

export interface PrivacySpan {
  start: number;
  end: number;
  kind: string;
  ruleId: string;
  source: PrivacySource;
  confidence: number;
  action?: PrivacyAction;
  priority: number;
  value?: string;
}

export interface PrivacyRehydrateRule {
  tool: string;
  arg_paths: string[];
  secret_kinds: string[];
  destinations?: string[];
}

export interface PrivacyToolBlockRule {
  tool: string;
  command_policy?: string;
  deny_if?: "contains_secret_token" | "contains_any_token";
  reason?: string;
}

export interface ResolvedPrivacyPolicy {
  version: number;
  mode: PrivacyMode;
  profile: PrivacyProfile;
  failMode: "closed" | "open";
  allowClientDisable: boolean;
  directions: {
    inbound: boolean;
    outbound: boolean;
    toolCalls: boolean;
    storage: boolean;
  };
  actions: Record<string, PrivacyAction>;
  detectors: {
    literals: { enabled: boolean };
    regex: { enabled: boolean; packs: string[] };
    validators: { enabled: boolean };
    entropy: { enabled: boolean; minLength: number; threshold: number };
    classifier: {
      enabled: boolean;
      model: string;
      threshold: number;
      maxChars: number;
      timeoutMs: number;
      batchSize: number;
      requireClassifier: boolean;
    };
  };
  streaming: {
    holdbackChars: number;
    holdbackCharsClassifier: number;
    holdbackMs: number;
    toolCallBuffer: boolean;
    strictBufferFullResponse: boolean;
  };
  vault: {
    backend: "memory" | "shared-sqlite" | "stateless";
    ttlSeconds: number;
    maxEntriesPerSession: number;
    maxSessions: number;
    rehydrateInReasoning: boolean;
    rehydrateInCodeBlocks: boolean;
  };
  toolPolicy: {
    defaultAction: "allow" | "block" | "audit";
    defaultRehydrate: "deny" | "allow";
    onDeniedRehydrate: "block" | "keep" | "redact" | Record<string, "block" | "keep" | "redact">;
    blockResponse: "in_band" | "http_403";
    schemaValidation: "off" | "warn" | "block";
    commandParser: "tree-sitter-bash" | "conservative";
    failClosedOnParseError: boolean;
    rehydrateRules: PrivacyRehydrateRule[];
    blockRules: PrivacyToolBlockRule[];
  };
  storage: {
    redactCompletions: boolean;
    redactResponseStore: boolean;
    redactFusionCache: boolean;
    redactErrors: boolean;
    storeRaw: boolean;
  };
  audit: {
    emitEvents: boolean;
    logPreview: boolean;
    retentionDays: number;
  };
  images: "allow" | "block" | "ocr";
  audio: "allow" | "block" | "scan_output";
}

export interface PrivacyPolicySnapshot {
  policy: ResolvedPrivacyPolicy;
  rules: PrivacyRule[];
  errors: string[];
  version: string;
}

export interface PrivacyBlock {
  message: string;
  ruleId?: string;
  kind?: string;
  status: number;
}

export interface PrivacyFindingRecord extends PrivacyFinding {
  at: string;
  requestId?: string;
  model?: string;
}

export interface PrivacyVaultEntry {
  tokenId: string;
  sessionHash: string;
  kind: string;
  action: PrivacyAction;
  value: Buffer;
  surrogate?: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
}

export interface PrivacyVaultSnapshotEntry {
  tokenId: string;
  kind: string;
  action: PrivacyAction;
  value: string;
  surrogate?: string;
  createdAt: number;
  expiresAt: number;
}

export interface PrivacyVaultSnapshot {
  version: 1;
  entries: PrivacyVaultSnapshotEntry[];
}

export interface PrivacyRequestContextInit {
  requestId: string;
  model?: string;
  policy: ResolvedPrivacyPolicy;
  rules: PrivacyRule[];
  principalId?: string;
  sessionSeed?: string;
  previousVaultBlob?: string;
}

export type PrivacyConfigInput = PrivacyConfig;
