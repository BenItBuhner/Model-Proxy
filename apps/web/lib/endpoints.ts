"use client";

import type { RequestLogRecord } from "@model-proxy/contracts/api/log-records.ts";

import { ApiException, apiFetch } from "./api";

export type { RequestLogRecord } from "@model-proxy/contracts/api/log-records.ts";

export interface HealthDetailed {
  status: string;
  uptime_seconds: number;
  auth_configured: boolean;
  models_count: number;
  providers_count: number;
  models: string[];
  providers: string[];
  runtime: { bun?: string; platform?: string; arch?: string; node_env?: string };
}

export interface ObservabilityFilters {
  provider?: string;
  model?: string;
  apiKeyEnvVar?: string;
  status?: "ok" | "error" | "running";
  state?: "running" | "completed";
  cacheHit?: boolean;
  since?: string;
  until?: string;
  search?: string;
}

export interface AnalyticsSummary {
  totalRequests: number;
  completedRequests: number;
  failedRequests: number;
  activeRequests: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  matchedTokens: number;
  cacheHits: number;
  userCostUsd: number;
  typicalCostUsd: number;
  savedCostUsd: number;
  avgLatencyMs?: number;
  p95LatencyMs?: number;
  avgTokensPerSecond?: number;
  byProviderKey: Array<{
    provider: string;
    apiKeyEnvVar: string;
    model: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    matchedTokens: number;
    userCostUsd: number;
    typicalCostUsd: number;
    savedCostUsd: number;
    cacheHits: number;
  }>;
}

export interface UserLimits {
  requestsPerMinute?: number;
  requestsPerDay?: number;
  tokensPerDay?: number;
  costUsdPerDay?: number;
  concurrentRequests?: number;
}

export interface AvailableModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  context_window?: number;
  context_length?: number;
  limit?: { context?: number };
}

export interface ModelListItem {
  logical_name: string;
  path: string;
  modified_at: string;
}

export interface ProviderListItem {
  name: string;
  path: string;
  modified_at: string;
  enabled: boolean;
}

export interface EnvEntry {
  key: string;
  value: string;
  masked: boolean;
}

// -------- Health --------
export function getHealth(signal?: AbortSignal): Promise<HealthDetailed> {
  return apiFetch<HealthDetailed>("/health/detailed", signal !== undefined ? { signal } : {});
}

// -------- First-run setup --------
export function getSetupStatus(): Promise<{
  needs_setup: boolean;
  models_count: number;
  providers_count: number;
}> {
  return apiFetch("/v1/admin/setup/status");
}

// -------- Auth --------
export interface AuthStatus {
  authenticated: boolean;
  reason?: string;
  header_authenticated?: boolean;
  session_authenticated?: boolean;
  /** No owner account yet: the first visitor with the console setup link creates it. */
  needs_owner?: boolean;
  open_signup?: boolean;
  invite_signup?: boolean;
  /** "console" = offline: mail is printed to the server console and the admin outbox. */
  mail_delivery?: "smtp" | "console";
  /** "clerk" = hosted profile: Clerk's components handle sign-up and sign-in. */
  auth_provider?: "local" | "clerk";
  clerk_publishable_key?: string | null;
}

/** Auth state, including when signed out (the server answers 401 with the same shape). */
export async function authStatus(): Promise<AuthStatus> {
  try {
    return await apiFetch<AuthStatus>("/v1/auth/status");
  } catch (err) {
    if (err instanceof ApiException && err.status === 401 && typeof err.body === "object") {
      return err.body as AuthStatus;
    }
    throw err;
  }
}

/** A newly generated API key. `key` is shown once and never retrievable again. */
export interface NewApiKey {
  id: string;
  key: string;
  key_prefix: string;
  key_last_four: string;
}

export function errorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiException) || typeof err.body !== "object" || err.body === null) {
    return undefined;
  }
  const code = (err.body as Record<string, unknown>)["code"];
  return typeof code === "string" ? code : undefined;
}

export async function signIn(email: string, password: string): Promise<void> {
  await apiFetch("/v1/auth/login", { method: "POST", body: { email, password } });
}

export function signUp(body: {
  email: string;
  password: string;
  invite_token?: string;
  setup_code?: string;
}): Promise<{
  verification_required?: boolean;
  delivery?: "smtp" | "console";
  delivery_ok?: boolean;
  bootstrap_owner?: boolean;
  api_key?: NewApiKey;
}> {
  return apiFetch("/v1/auth/signup", { method: "POST", body });
}

export function verifyEmail(token: string): Promise<{ api_key: NewApiKey | null }> {
  return apiFetch("/v1/auth/verify", { method: "POST", body: { token } });
}

export function resendVerification(email: string): Promise<{ delivery: "smtp" | "console" }> {
  return apiFetch("/v1/auth/verify/resend", { method: "POST", body: { email } });
}

export function forgotPassword(email: string): Promise<{ delivery: "smtp" | "console" }> {
  return apiFetch("/v1/auth/password/forgot", { method: "POST", body: { email } });
}

export async function resetPassword(token: string, password: string): Promise<void> {
  await apiFetch("/v1/auth/password/reset", { method: "POST", body: { token, password } });
}

/** Trade a Clerk session token for this server's session (and a first API key). */
export async function clerkExchange(
  clerkToken: string,
): Promise<{ created: boolean; api_key: NewApiKey | null }> {
  return apiFetch("/v1/auth/clerk/exchange", {
    method: "POST",
    headers: { authorization: `Bearer ${clerkToken}` },
  });
}

export async function logout(): Promise<void> {
  await apiFetch("/v1/auth/logout", { method: "POST" });
}

export function getMailOutbox(): Promise<{
  delivery: "smtp" | "console";
  messages: Array<{
    id: string;
    recipient: string;
    subject: string;
    body: string;
    delivery: "smtp" | "console";
    error: string | null;
    created_at: string;
  }>;
}> {
  return apiFetch("/v1/admin/mail-outbox");
}

// -------- Observability --------
export interface LogsResponse {
  count: number;
  limit: number;
  offset: number;
  total: number;
  records: RequestLogRecord[];
  total_completed: number;
  total_in_buffer: number;
  active_count: number;
  has_more: boolean;
  filters_applied?: ObservabilityFilters;
}

export async function getLogs(
  limit = 100,
  offset = 0,
  filters: ObservabilityFilters = {},
): Promise<LogsResponse> {
  return apiFetch(`/v1/admin/logs?${observabilityQuery({ limit, offset, filters })}`);
}

export interface AnalyticsTimeseriesPoint {
  bucket: string;
  requests: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens: number;
  userCostUsd: number;
  typicalCostUsd: number;
  savedCostUsd: number;
}

export interface AnalyticsTimeseriesResponse {
  bucket: "hour" | "day";
  filters_applied: ObservabilityFilters;
  points: AnalyticsTimeseriesPoint[];
}

export function getAnalytics(filters: ObservabilityFilters = {}): Promise<{
  filters_applied: ObservabilityFilters;
  summary: AnalyticsSummary;
}> {
  return apiFetch(`/v1/admin/analytics?${observabilityQuery({ filters })}`);
}

export function getAnalyticsTimeseries(
  filters: ObservabilityFilters = {},
  bucket: "hour" | "day" = "hour",
): Promise<AnalyticsTimeseriesResponse> {
  return apiFetch(
    `/v1/admin/analytics/timeseries?${observabilityQuery({ filters, extra: { bucket } })}`,
  );
}

export function getAnalyticsPricing(): Promise<{ pricing: Record<string, unknown> }> {
  return apiFetch("/v1/admin/analytics/pricing");
}

export function saveAnalyticsPricing(
  pricing: Record<string, unknown>,
): Promise<{ pricing: Record<string, unknown> }> {
  return apiFetch("/v1/admin/analytics/pricing", { method: "PUT", body: pricing });
}

export function getStoredCompletion(
  requestId: string,
): Promise<{ completion: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/storage/completions/${encodeURIComponent(requestId)}`);
}

function observabilityQuery({
  limit,
  offset,
  filters = {},
  extra = {},
}: {
  limit?: number;
  offset?: number;
  filters?: ObservabilityFilters;
  extra?: Record<string, string>;
}): string {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  if (offset !== undefined) params.set("offset", String(offset));
  if (filters.provider !== undefined) params.set("provider", filters.provider);
  if (filters.model !== undefined) params.set("model", filters.model);
  if (filters.apiKeyEnvVar !== undefined) params.set("api_key_env", filters.apiKeyEnvVar);
  if (filters.status !== undefined) params.set("status", filters.status);
  if (filters.state !== undefined) params.set("state", filters.state);
  if (filters.cacheHit !== undefined) params.set("cache_hit", String(filters.cacheHit));
  if (filters.since !== undefined) params.set("since", filters.since);
  if (filters.until !== undefined) params.set("until", filters.until);
  if (filters.search !== undefined) params.set("search", filters.search);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return params.toString();
}

// -------- Models --------
export async function listModels(): Promise<{ models: ModelListItem[] }> {
  return apiFetch("/v1/admin/config/models");
}

export async function listAvailableModels(): Promise<{ object: "list"; data: AvailableModel[] }> {
  return apiFetch("/v1/models");
}

export async function getModel(name: string): Promise<{ model: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/config/models/${encodeURIComponent(name)}`);
}

export async function saveModel(
  name: string,
  config: Record<string, unknown>,
): Promise<{ model: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/config/models/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: config,
  });
}

export async function createModel(
  name: string,
  config: Record<string, unknown>,
): Promise<{ model: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/config/models/${encodeURIComponent(name)}`, {
    method: "POST",
    body: config,
  });
}

export async function deleteModel(name: string): Promise<void> {
  await apiFetch(`/v1/admin/config/models/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
}

// -------- Providers --------
export async function listProviders(): Promise<{ providers: ProviderListItem[] }> {
  return apiFetch("/v1/admin/config/providers");
}

export async function getProvider(name: string): Promise<{ provider: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/config/providers/${encodeURIComponent(name)}`);
}

export async function saveProvider(
  name: string,
  config: Record<string, unknown>,
): Promise<{ provider: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/config/providers/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: config,
  });
}

export async function deleteProvider(name: string): Promise<void> {
  await apiFetch(`/v1/admin/config/providers/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
}

// -------- Env --------
export async function getEnv(reveal = false): Promise<{ entries: EnvEntry[]; path: string }> {
  return apiFetch(`/v1/admin/config/env${reveal ? "?reveal=true" : ""}`);
}

export async function saveEnv(
  entries: Array<{ key: string; value: string } | { key: string; keepFrom: string }>,
): Promise<{
  applied: number;
  skipped: string[];
  path: string;
}> {
  return apiFetch("/v1/admin/config/env", {
    method: "PUT",
    body: { entries },
  });
}

// -------- Multi-user --------
export interface PrincipalInfo {
  userId?: string;
  apiKeyId?: string;
  email?: string;
  role: "owner" | "admin" | "user";
  isOwner: boolean;
  ownerBypass: boolean;
  completionLoggingEnabled: boolean;
}

export interface UserRecord {
  id: string;
  email: string;
  role: "owner" | "admin" | "user";
  status: "active" | "disabled";
  completionLoggingEnabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface SignupSettings {
  multiUserEnabled: boolean;
  openSignupEnabled: boolean;
  inviteSignupEnabled: boolean;
  allowUserKeyCreation: boolean;
  allowUserCompletionLogging: boolean;
  defaultLimits: Record<string, unknown>;
  inviteLimits: Record<string, unknown>;
}

export interface InviteRecord {
  id: string;
  email?: string;
  expiresAt: string;
  usedByUserId?: string;
  usedAt?: string;
  revokedAt?: string;
  createdAt: string;
}

export function getMe(): Promise<{
  principal: PrincipalInfo;
  signup: SignupSettings;
  owner_user_exists: boolean;
}> {
  return apiFetch("/v1/auth/me");
}

export function getCurrentUserLimits(): Promise<{ limits: UserLimits }> {
  return apiFetch("/v1/user/limits");
}

export function getCurrentUserAnalytics(filters: ObservabilityFilters = {}): Promise<{
  filters_applied: ObservabilityFilters & { userId?: string };
  summary: AnalyticsSummary;
}> {
  return apiFetch(`/v1/user/analytics?${observabilityQuery({ filters })}`);
}

export function getCurrentUserAnalyticsTimeseries(
  filters: ObservabilityFilters = {},
  bucket: "hour" | "day" = "hour",
): Promise<AnalyticsTimeseriesResponse> {
  return apiFetch(
    `/v1/user/analytics/timeseries?${observabilityQuery({ filters, extra: { bucket } })}`,
  );
}

export function getCurrentUserLogs(
  limit = 100,
  offset = 0,
  filters: ObservabilityFilters = {},
): Promise<LogsResponse> {
  return apiFetch(`/v1/user/logs?${observabilityQuery({ limit, offset, filters })}`);
}

export function listUsersAdmin(): Promise<{ users: UserRecord[] }> {
  return apiFetch("/v1/admin/users");
}

export function getUserEntitlements(
  userId: string,
): Promise<{ entitlements: Array<Record<string, unknown>> }> {
  return apiFetch(`/v1/admin/users/${encodeURIComponent(userId)}/entitlements`);
}

export function saveUserEntitlements(
  userId: string,
  entitlements: Array<Record<string, unknown>>,
): Promise<{ entitlements: Array<Record<string, unknown>> }> {
  return apiFetch(`/v1/admin/users/${encodeURIComponent(userId)}/entitlements`, {
    method: "PUT",
    body: { entitlements },
  });
}

export function getUserLimits(userId: string): Promise<{ limits: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/users/${encodeURIComponent(userId)}/limits`);
}

export function saveUserLimits(
  userId: string,
  limits: Record<string, unknown>,
): Promise<{ limits: Record<string, unknown> }> {
  return apiFetch(`/v1/admin/users/${encodeURIComponent(userId)}/limits`, {
    method: "PUT",
    body: limits,
  });
}

export function listInvitesAdmin(): Promise<{ invites: InviteRecord[] }> {
  return apiFetch("/v1/admin/invites");
}

export function createInviteAdmin(
  input: Record<string, unknown>,
): Promise<{ invite: InviteRecord; token: string }> {
  return apiFetch("/v1/admin/invites", { method: "POST", body: input });
}

export function getSignupSettingsAdmin(): Promise<{ signup: SignupSettings }> {
  return apiFetch("/v1/admin/signup-settings");
}

export function saveSignupSettingsAdmin(
  input: Record<string, unknown>,
): Promise<{ signup: SignupSettings }> {
  return apiFetch("/v1/admin/signup-settings", { method: "PUT", body: input });
}

export function createUserApiKey(
  label: string,
): Promise<{ api_key: { id: string; key: string; keyPrefix: string; keyLastFour: string } }> {
  return apiFetch("/v1/user/api-keys", { method: "POST", body: { label } });
}

export interface UserApiKeySummary {
  id: string;
  keyPrefix: string;
  keyLastFour: string;
  label: string | undefined;
  status: string;
  createdAt: string;
  lastUsedAt: string | undefined;
  revokedAt: string | undefined;
}

export function listUserApiKeys(): Promise<{ keys: UserApiKeySummary[] }> {
  return apiFetch("/v1/user/api-keys");
}

export async function deleteUserApiKey(id: string): Promise<void> {
  await apiFetch(`/v1/user/api-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// -------- Provider subscription accounts --------

/** False when the server runs with MODEL_PROXY_LEGACY_PROVIDERS=off (routes not mounted). */
export async function legacyAccountsAvailable(): Promise<boolean> {
  try {
    await apiFetch("/v1/accounts/status");
    return true;
  } catch (reason) {
    return !(reason instanceof ApiException && reason.status === 404);
  }
}

// -------- Proxies --------
export interface ProxyProviderStatus {
  provider: string;
  enabled: boolean;
  proxyCount: number;
  proxies: string[];
}

export interface ProxyDiscoveryReport {
  targetCount: number;
  providers: string[];
  candidatesFetched: number;
  candidatesTested: number;
  accepted: Array<{ url: string }>;
  rejectedByProvider: Record<string, number>;
  skippedProviders: Record<string, string>;
  persisted?: { path: string; applied: number; removed: string[] };
}

export interface ProxyDiscoveryProgress {
  targetCount: number;
  providers: string[];
  candidatesFetched: number;
  candidatesTested: number;
  accepted: number;
  rejectedByProvider: Record<string, number>;
  skippedProviders: Record<string, string>;
}

export interface ProxyDiscoveryJob {
  id: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt?: string;
  error?: string;
  progress?: ProxyDiscoveryProgress;
  report?: ProxyDiscoveryReport;
}

export async function getProxyStatus(): Promise<{
  status: { shared: string[]; providers: ProxyProviderStatus[] };
  last_discovery?: ProxyDiscoveryReport;
  discovery_job?: ProxyDiscoveryJob;
}> {
  return apiFetch("/v1/admin/proxies");
}

export async function discoverProxies(options: {
  target_count?: number;
  providers?: string[];
  persist?: boolean;
  timeout_ms?: number;
  concurrency?: number;
  source_limit?: number;
}): Promise<{ job: ProxyDiscoveryJob }> {
  return apiFetch("/v1/admin/proxies/discover", { method: "POST", body: options });
}

// -- Subscription pool -------------------------------------------------------

export interface PoolWindow {
  id: string;
  /** Derived from what the upstream reports, e.g. "weekly", "weekly · fable". */
  label: string;
  /** Model scope; null = applies to every model. */
  scope: string | null;
  used_percent: number;
  resets_at: string | null;
  window_minutes: number | null;
}

export interface PoolAccount {
  id: string;
  provider: string;
  family: "codex" | "claude" | null;
  kind: "oauth" | "token";
  label: string;
  email?: string;
  /** The upstream's own plan id, detected — never chosen by hand. */
  plan: string | null;
  /** Display form of `plan`. */
  plan_label: string | null;
  status: "active" | "error" | "disabled";
  priority: number;
  last_error?: string;
  last_used_at?: string;
  expires_at?: string;
  created_at: string;
  usage: {
    observed_at: string;
    source: "headers" | "poll";
    limit_reached: boolean;
    windows: PoolWindow[];
  } | null;
  unavailable: { reason: string; until: string | null } | null;
  bound_sessions: number;
  can_manage: boolean;
  can_use: boolean;
}

export interface PoolStatus {
  credential_encryption: string;
  families: { codex: string | null; claude: string | null };
}

export async function listPoolAccounts(): Promise<{ accounts: PoolAccount[] }> {
  return apiFetch("/v1/accounts");
}

export async function getPoolStatus(): Promise<PoolStatus> {
  return apiFetch("/v1/accounts/status");
}

export async function addClaudeSetupToken(body: {
  access_token: string;
  label?: string;
}): Promise<{ account: PoolAccount }> {
  return apiFetch("/v1/accounts/claude/token", { method: "POST", body });
}

export async function patchPoolAccount(
  id: string,
  body: {
    label?: string;
    status?: "active" | "disabled";
    priority?: number;
  },
): Promise<{ account: PoolAccount }> {
  return apiFetch(`/v1/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body });
}

export async function deletePoolAccount(id: string): Promise<void> {
  await apiFetch(`/v1/accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function poolAccountAction(
  id: string,
  action: "refresh" | "usage" | "reset-cooldown",
): Promise<{ account: PoolAccount }> {
  return apiFetch(`/v1/accounts/${encodeURIComponent(id)}/${action}`, { method: "POST" });
}

export async function startCodexDeviceLogin(): Promise<{
  flow: {
    id: string;
    user_code: string;
    verification_url: string;
    interval_ms: number;
    expires_at: string;
  };
}> {
  return apiFetch("/v1/accounts/codex/device/start", { method: "POST" });
}

export async function pollCodexDeviceLogin(
  flowId: string,
  signal?: AbortSignal,
): Promise<{ account: PoolAccount }> {
  return apiFetch(`/v1/accounts/codex/device/${encodeURIComponent(flowId)}/poll`, {
    method: "POST",
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function startCodexBrowserLogin(): Promise<{
  flow: { id: string; authorize_url: string; expires_at: string; callback_uri: string };
}> {
  return apiFetch("/v1/accounts/codex/oauth/start", { method: "POST" });
}

export async function completeCodexBrowserLogin(
  callbackUrl: string,
): Promise<{ account: PoolAccount }> {
  return apiFetch("/v1/accounts/codex/oauth/complete", {
    method: "POST",
    body: { callback_url: callbackUrl },
  });
}

export async function importLocalCodexLogin(): Promise<{ account: PoolAccount }> {
  return apiFetch("/v1/accounts/codex/import-local", { method: "POST" });
}

export async function startSuperGrokDeviceLogin(): Promise<{
  flow: {
    id: string;
    user_code: string;
    verification_url: string;
    interval_ms: number;
    expires_at: string;
  };
}> {
  return apiFetch("/v1/accounts/supergrok/device/start", { method: "POST" });
}

export async function pollSuperGrokDeviceLogin(
  flowId: string,
  signal?: AbortSignal,
): Promise<{ account: PoolAccount }> {
  return apiFetch(`/v1/accounts/supergrok/device/${encodeURIComponent(flowId)}/poll`, {
    method: "POST",
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function attachProviderToken(body: {
  provider: string;
  access_token: string;
  label?: string;
}): Promise<{ account: PoolAccount }> {
  return apiFetch("/v1/accounts/token", { method: "POST", body });
}
