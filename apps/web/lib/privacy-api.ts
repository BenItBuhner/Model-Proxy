"use client";

import { apiFetch } from "./api";

export interface PrivacyFinding {
  ruleId: string;
  kind: string;
  action: string;
  source: string;
  direction: string;
  fieldPath?: string;
  spanLength: number;
  confidence?: number;
  tokenId?: string;
  at: string;
  requestId?: string;
  model?: string;
}

export interface PrivacyRuleMetadata {
  id: string;
  type: string;
  kind: string;
  action?: string;
  enabled: boolean;
  value_count?: number;
  values_sealed?: boolean;
  pattern?: string;
  flags?: string;
  validator?: string;
  entropy?: number;
  command_rule_count?: number;
}

export interface PrivacyLatencySnapshot {
  count: number;
  sumMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  buckets: Record<string, number>;
}

export interface PrivacyMetrics {
  startedAt: string;
  lastUpdatedAt: string;
  requests: {
    total: number;
    byMode: Record<string, number>;
    byProfile: Record<string, number>;
    byModel: Record<string, number>;
  };
  findings: {
    total: number;
    byKind: Record<string, number>;
    byAction: Record<string, number>;
    bySource: Record<string, number>;
    byRule: Record<string, number>;
  };
  blocked: {
    requests: number;
    toolCalls: number;
  };
  classifier: {
    calls: number;
    timeouts: number;
    degraded: number;
    latency: PrivacyLatencySnapshot;
  };
  rehydrations: {
    total: number;
    byContext: Record<string, number>;
  };
  storageRedactions: number;
  vault: {
    entries: number;
    maxEntries: number;
  };
  latency: PrivacyLatencySnapshot;
  stages: {
    inbound: PrivacyLatencySnapshot;
    outbound: PrivacyLatencySnapshot;
    tool: PrivacyLatencySnapshot;
    storage: PrivacyLatencySnapshot;
  };
}

export interface PrivacyStatus {
  mode: "off" | "audit" | "enforce";
  profile: "fast" | "balanced" | "strict";
  policy: Record<string, unknown>;
  version: string;
  errors: string[];
  rules: PrivacyRuleMetadata[];
  rule_counts: {
    total: number;
    literals: number;
    regex: number;
    command: number;
    literal_patterns: number;
    regex_compiled: number;
  };
  classifier: {
    enabled: boolean;
    model: string;
    backend: string;
    threshold: number;
    timeout_ms: number;
  };
  vault: {
    backend: string;
    ttl_seconds: number;
    max_entries_per_session: number;
  };
  findings: PrivacyFinding[];
  metrics: PrivacyMetrics;
}

export interface PrivacyModelOverride {
  name: string;
  privacy?: Record<string, unknown>;
}

export interface PrivacyModelsResponse {
  models: PrivacyModelOverride[];
}

export interface PrivacyPolicyResponse {
  policy: Record<string, unknown>;
  resolved: Record<string, unknown>;
  version: string;
  errors: string[];
}

export interface PrivacyRulesResponse {
  rules: PrivacyRuleMetadata[];
  errors?: string[];
}

export interface PrivacyFindingsResponse {
  findings: PrivacyFinding[];
}

export async function getPrivacyStatus(): Promise<PrivacyStatus> {
  return apiFetch<PrivacyStatus>("/v1/admin/privacy/status");
}

export async function getPrivacyMetrics(): Promise<PrivacyMetrics> {
  return apiFetch<PrivacyMetrics>("/v1/admin/privacy/metrics");
}

export async function getPrivacyModels(): Promise<PrivacyModelsResponse> {
  return apiFetch<PrivacyModelsResponse>("/v1/admin/privacy/models");
}

export async function updatePrivacyModel(
  name: string,
  privacy: Record<string, unknown>,
): Promise<{ name: string; privacy?: Record<string, unknown> }> {
  return apiFetch<{ name: string; privacy?: Record<string, unknown> }>(
    `/v1/admin/privacy/models/${encodeURIComponent(name)}`,
    {
      method: "PUT",
      body: { privacy },
    },
  );
}

export async function getPrivacyPolicy(): Promise<PrivacyPolicyResponse> {
  return apiFetch<PrivacyPolicyResponse>("/v1/admin/privacy/policy");
}

export async function updatePrivacyPolicy(
  policy: Record<string, unknown>,
): Promise<PrivacyPolicyResponse> {
  return apiFetch<PrivacyPolicyResponse>("/v1/admin/privacy/policy", {
    method: "PUT",
    body: policy,
  });
}

export async function getPrivacyRules(): Promise<PrivacyRulesResponse> {
  return apiFetch<PrivacyRulesResponse>("/v1/admin/privacy/rules");
}

export async function createPrivacyRule(
  rule: Record<string, unknown>,
): Promise<PrivacyRulesResponse> {
  return apiFetch<PrivacyRulesResponse>("/v1/admin/privacy/rules", {
    method: "POST",
    body: rule,
  });
}

export async function deletePrivacyRules(): Promise<PrivacyRulesResponse> {
  return apiFetch<PrivacyRulesResponse>("/v1/admin/privacy/rules", { method: "DELETE" });
}

export async function getPrivacyFindings(limit = 100): Promise<PrivacyFindingsResponse> {
  return apiFetch<PrivacyFindingsResponse>(`/v1/admin/privacy/findings?limit=${limit}`);
}

export async function reloadPrivacy(): Promise<PrivacyRulesResponse & { version: string }> {
  return apiFetch<PrivacyRulesResponse & { version: string }>("/v1/admin/privacy/reload", {
    method: "POST",
  });
}

export interface PrivacyTestResult {
  mode: string;
  profile: string;
  inbound?: string;
  outbound?: string;
  toolCall?: {
    response: unknown;
    blocked?: { message: string; status: number; ruleId?: string; kind?: string };
  };
  findings: PrivacyFinding[];
  blocked?: { message: string; status: number; ruleId?: string; kind?: string };
}

export async function testPrivacy(input: {
  text?: string;
  toolCall?: { name: string; arguments?: unknown };
  mode?: "off" | "audit" | "enforce";
}): Promise<PrivacyTestResult> {
  return apiFetch<PrivacyTestResult>("/v1/admin/privacy/test", {
    method: "POST",
    body: input,
  });
}
