import { envFlag } from "../shared/utils.ts";
import { requestLogRingBuffer, type RequestLogRecord } from "../observability/ring-buffer.ts";
import { recordCacheMatch, type CacheMatchResult } from "../observability/cache-matcher.ts";
import { createLogger } from "../observability/logger.ts";
import { calculateCosts, resolvePricing } from "../observability/pricing.ts";
import {
  mergeUsage,
  normalizeUsageFromResponse,
  type UsageSnapshot,
} from "../observability/usage.ts";
import {
  activeRequestCountForUser as activeReservationCountForUser,
  commitRequestUsage,
  releaseRequest,
  reserveRequest,
  STALE_RESERVATION_MS,
  type LimitDecision,
} from "../storage/limit-store.ts";
import type { Principal } from "../storage/identity-store.ts";
import { writeCompletionEnvelope } from "../storage/completion-store.ts";
import { writeRequestMetric } from "../storage/metrics-store.ts";
import { enqueueUsage } from "../hosted/control-plane.ts";
import { getPrivacyContext, unregisterPrivacyContext } from "../privacy/request-registry.ts";
import type { CompletionEnvelope } from "../storage/types.ts";

export interface StartEntry {
  requestId: string;
  endpoint: string;
  method: string;
  requestedModel: string;
  resolvedModel?: string;
  resolvedProvider?: string;
  wireProtocol?: "openai" | "anthropic" | "audio" | "responses" | "decisions";
  userId?: string;
  apiKeyId?: string;
  principalRole?: string;
  ownerBypass?: boolean;
  isStreaming: boolean;
  enforceMode: boolean;
  hedgedRouting?: boolean;
  promptTokens?: number;
  promptTokensEstimated?: boolean;
  requestBody?: unknown;
  persistCompletions?: boolean;
}

export interface FinishEntry {
  requestId: string;
  responseStatus: number;
  responseTimeMs: number;
  retryCount?: number;
  errorMessage?: string;
  errorType?: string;
  promptTokens?: number;
  promptTokensEstimated?: boolean;
  completionTokens?: number;
  completionTokensEstimated?: boolean;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cachedTokens?: number;
  resolvedProvider?: string;
  resolvedModel?: string;
  apiKeyEnvVar?: string;
  keyHint?: string;
  responseBody?: unknown;
  usage?: Partial<UsageSnapshot>;
}

export interface ProgressEntry {
  requestId: string;
  resolvedProvider?: string;
  resolvedModel?: string;
  apiKeyEnvVar?: string;
  keyHint?: string;
  streamBytes?: number;
  streamChunkCount?: number;
  retryCount?: number;
  hedgedRouting?: boolean;
  hedgeCandidateCount?: number;
  hedgeCancelledCount?: number;
  hedgeFailedCount?: number;
}

type InflightRecord = RequestLogRecord & {
  startedAtEpochMs: number;
  requestBody?: unknown;
  persistCompletions?: boolean;
};

const inflight = new Map<string, InflightRecord>();
const log = createLogger("request-log");
const CLIENT_CLOSED_STATUS = 499;
const STALE_INFLIGHT_MS = STALE_RESERVATION_MS;

/**
 * Reserve the caller's concurrency/rate-limit slot and record the request
 * start as one step, so no code path can hold a reservation without an
 * inflight record that will release it on finish. Returns the limit decision;
 * nothing is recorded when the request is not allowed.
 */
export function reserveAndRecordRequestStart(
  p: Principal | undefined,
  entry: StartEntry,
): LimitDecision {
  const decision = reserveRequest(p, 0, entry.requestId);
  if (!decision.allowed) return decision;
  try {
    recordRequestStart(entry);
  } catch (err) {
    if (p?.userId !== undefined) releaseRequest(p.userId, entry.requestId);
    throw err;
  }
  return decision;
}

export function recordRequestStart(entry: StartEntry): void {
  const privacy = getPrivacyContext(entry.requestId);
  inflight.set(entry.requestId, {
    requestId: entry.requestId,
    timestamp: new Date().toISOString(),
    completedAt: undefined,
    endpoint: entry.endpoint,
    method: entry.method,
    requestedModel: entry.requestedModel,
    resolvedProvider: entry.resolvedProvider,
    resolvedModel: entry.resolvedModel,
    apiKeyEnvVar: undefined,
    keyHint: undefined,
    wireProtocol: entry.wireProtocol,
    userId: entry.userId,
    apiKeyId: entry.apiKeyId,
    principalRole: entry.principalRole,
    ownerBypass: entry.ownerBypass,
    state: "running",
    responseStatus: undefined,
    responseTimeMs: undefined,
    elapsedMs: 0,
    isStreaming: entry.isStreaming,
    enforceMode: entry.enforceMode,
    hedgedRouting: entry.hedgedRouting,
    hedgeCandidateCount: undefined,
    hedgeCancelledCount: undefined,
    hedgeFailedCount: undefined,
    retryCount: 0,
    errorMessage: undefined,
    errorType: undefined,
    // Never surface a proxy-side estimate, even while in flight.
    promptTokens: entry.promptTokensEstimated ? undefined : entry.promptTokens,
    promptTokensEstimated: false,
    completionTokens: undefined,
    completionTokensEstimated: undefined,
    totalTokens: undefined,
    cacheReadTokens: undefined,
    cacheCreationTokens: undefined,
    cachedTokens: undefined,
    matchedTokens: undefined,
    isCacheHit: undefined,
    msSinceLastMatch: undefined,
    userCostUsd: undefined,
    typicalCostUsd: undefined,
    savedCostUsd: undefined,
    streamChunkCount: undefined,
    streamBytes: undefined,
    startedAtEpochMs: Date.now(),
    requestBody:
      privacy !== undefined && !privacy.policy.storage.storeRaw
        ? privacy.sanitizeForStorage(entry.requestBody, { recordFindings: false })
        : entry.requestBody,
    persistCompletions: entry.persistCompletions,
    ...(privacy !== undefined
      ? {
          privacyMode: privacy.policy.mode,
          privacyProfile: privacy.policy.profile,
          privacyFindings: 0,
          privacyBlocked: false,
          privacyLatencyMs: 0,
        }
      : {}),
  });
}

export function recordRequestProgress(entry: ProgressEntry): void {
  const current = inflight.get(entry.requestId);
  if (current === undefined) return;
  if (entry.resolvedProvider !== undefined) current.resolvedProvider = entry.resolvedProvider;
  if (entry.resolvedModel !== undefined) current.resolvedModel = entry.resolvedModel;
  if (entry.apiKeyEnvVar !== undefined) current.apiKeyEnvVar = entry.apiKeyEnvVar;
  if (entry.keyHint !== undefined) current.keyHint = entry.keyHint;
  if (entry.retryCount !== undefined) current.retryCount = entry.retryCount;
  if (entry.hedgedRouting !== undefined) current.hedgedRouting = entry.hedgedRouting;
  if (entry.hedgeCandidateCount !== undefined) {
    current.hedgeCandidateCount = entry.hedgeCandidateCount;
  }
  if (entry.hedgeCancelledCount !== undefined) {
    current.hedgeCancelledCount = entry.hedgeCancelledCount;
  }
  if (entry.hedgeFailedCount !== undefined) {
    current.hedgeFailedCount = entry.hedgeFailedCount;
  }
  if (entry.streamBytes !== undefined) {
    current.streamBytes = (current.streamBytes ?? 0) + entry.streamBytes;
  }
  if (entry.streamChunkCount !== undefined) {
    current.streamChunkCount = (current.streamChunkCount ?? 0) + entry.streamChunkCount;
  }
}

export function recordRequestFinish(entry: FinishEntry): void {
  const base = inflight.get(entry.requestId);
  const privacy = getPrivacyContext(entry.requestId);
  if (base === undefined) {
    if (privacy !== undefined) {
      privacy.finish();
      unregisterPrivacyContext(entry.requestId);
    }
    return;
  }
  inflight.delete(entry.requestId);
  const completedAt = new Date().toISOString();
  const resolvedProvider = entry.resolvedProvider ?? base.resolvedProvider;
  const resolvedModel = entry.resolvedModel ?? base.resolvedModel;
  const apiKeyEnvVar = entry.apiKeyEnvVar ?? base.apiKeyEnvVar;
  const keyHint = entry.keyHint ?? base.keyHint;
  const usage = buildUsageSnapshot(base, entry);
  let cache: CacheMatchResult;
  try {
    cache = recordCacheMatch({
      requestBody: base.requestBody,
      completedAt,
      provider: resolvedProvider,
      model: resolvedModel,
      apiKeyEnvVar,
      promptTokens: usage.promptTokens,
      cacheReadTokens: usage.cacheReadTokens,
    });
  } catch (err) {
    log.warn("cache match recording failed", {
      requestId: entry.requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    cache = {
      cacheScope: undefined,
      promptFingerprint: undefined,
      matchedTokens: 0,
      isCacheHit: false,
      msSinceLastMatch: undefined,
    };
  }
  // Token figures (and therefore cost) come only from the upstream provider's
  // own usage. A prompt-fingerprint cache match is NOT turned into synthetic
  // cache-read tokens.
  const usageForAnalytics = usage;
  const costs = calculateCosts(
    usageForAnalytics,
    resolvePricing({
      requestedModel: base.requestedModel,
      resolvedProvider,
      resolvedModel,
      apiKeyEnvVar,
    }),
  );

  const record: RequestLogRecord = {
    requestId: entry.requestId,
    timestamp: base?.timestamp ?? completedAt,
    completedAt,
    endpoint: base?.endpoint ?? "",
    method: base?.method ?? "POST",
    requestedModel: base?.requestedModel ?? "",
    resolvedProvider,
    resolvedModel,
    apiKeyEnvVar,
    keyHint,
    wireProtocol: base?.wireProtocol,
    userId: base.userId,
    apiKeyId: base.apiKeyId,
    principalRole: base.principalRole,
    ownerBypass: base.ownerBypass,
    state: "completed",
    responseStatus: entry.responseStatus,
    responseTimeMs: entry.responseTimeMs,
    elapsedMs: entry.responseTimeMs,
    isStreaming: base?.isStreaming ?? false,
    enforceMode: base?.enforceMode ?? false,
    hedgedRouting: base?.hedgedRouting,
    hedgeCandidateCount: base?.hedgeCandidateCount,
    hedgeCancelledCount: base?.hedgeCancelledCount,
    hedgeFailedCount: base?.hedgeFailedCount,
    retryCount: entry.retryCount ?? base?.retryCount ?? 0,
    errorMessage:
      entry.errorMessage !== undefined && privacy !== undefined
        ? privacy.sanitizeError(entry.errorMessage)
        : entry.errorMessage,
    errorType: entry.errorType,
    promptTokens: usageForAnalytics.promptTokens,
    promptTokensEstimated: usageForAnalytics.promptTokensEstimated,
    completionTokens: usageForAnalytics.completionTokens,
    completionTokensEstimated: usageForAnalytics.completionTokensEstimated,
    totalTokens: usageForAnalytics.totalTokens,
    cacheReadTokens: usageForAnalytics.cacheReadTokens,
    cacheCreationTokens: usageForAnalytics.cacheCreationTokens,
    cachedTokens: usageForAnalytics.cachedTokens,
    matchedTokens: cache.matchedTokens,
    isCacheHit: cache.isCacheHit,
    msSinceLastMatch: cache.msSinceLastMatch,
    userCostUsd: costs.userCostUsd,
    typicalCostUsd: costs.typicalCostUsd,
    savedCostUsd: costs.savedCostUsd,
    streamChunkCount: base?.streamChunkCount,
    streamBytes: base?.streamBytes,
    ...(privacy !== undefined
      ? {
          privacyMode: privacy.policy.mode,
          privacyProfile: privacy.policy.profile,
          privacyFindings: privacy.findings.length,
          privacyBlocked: privacy.blocked !== undefined,
          privacyLatencyMs: Date.now() - privacy.startedAt,
        }
      : {}),
  };

  requestLogRingBuffer.record(record);
  persistRequestMetric(record);
  commitUsage(record);
  enqueueUsage(record);
  if ((base.persistCompletions ?? completionPersistenceDefault()) === true) {
    persistCompletion(record, base, entry, usageForAnalytics, costs, cache);
  }
  if (privacy !== undefined) {
    privacy.finish();
    unregisterPrivacyContext(entry.requestId);
  }
}

export function recordRequestAbort(entry: {
  requestId: string;
  responseTimeMs: number;
  errorMessage?: string;
}): void {
  recordRequestFinish({
    requestId: entry.requestId,
    responseStatus: CLIENT_CLOSED_STATUS,
    responseTimeMs: entry.responseTimeMs,
    errorMessage: entry.errorMessage ?? "Client closed request before completion",
    errorType: "ClientAbort",
  });
}

export function recentRequestLogs(limit = 100, offset = 0): RequestLogRecord[] {
  pruneStaleInflight();
  const now = Date.now();
  const active = Array.from(inflight.values()).map((record) => {
    const privacy = getPrivacyContext(record.requestId);
    return {
      ...record,
      ...(privacy !== undefined && !privacy.policy.storage.storeRaw
        ? {
            requestBody: privacy.sanitizeForStorage(record.requestBody, {
              recordFindings: false,
            }),
          }
        : {}),
      elapsedMs: Math.max(0, now - record.startedAtEpochMs),
    };
  });
  return [...active, ...requestLogRingBuffer.recent()]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(offset, offset + limit);
}

export function activeRequestCount(): number {
  pruneStaleInflight();
  return inflight.size;
}

export function activeRequestCountForUser(userId: string): number {
  pruneStaleInflight();
  return activeReservationCountForUser(userId);
}

export function requestLogCount(): number {
  pruneStaleInflight();
  return inflight.size + requestLogRingBuffer.size;
}

export function resetRequestLogForTests(): void {
  inflight.clear();
  requestLogRingBuffer.clear();
}

function buildUsageSnapshot(base: InflightRecord, entry: FinishEntry): UsageSnapshot {
  const fromResponse = normalizeUsageFromResponse(base.wireProtocol, entry.responseBody);
  // Estimated figures are discarded up front so they can never shadow (or be
  // shadowed into) the upstream-reported usage merged below.
  const basePrompt = base.promptTokensEstimated ? undefined : base.promptTokens;
  const explicitUsage: Partial<UsageSnapshot> = {
    promptTokens: entry.promptTokensEstimated ? undefined : (entry.promptTokens ?? basePrompt),
    promptTokensEstimated: false,
    completionTokens: entry.completionTokensEstimated ? undefined : entry.completionTokens,
    completionTokensEstimated: false,
    totalTokens:
      entry.promptTokensEstimated || entry.completionTokensEstimated
        ? undefined
        : entry.totalTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheCreationTokens: entry.cacheCreationTokens,
    cachedTokens: entry.cachedTokens,
  };
  return stripEstimatedUsage(
    mergeUsage(mergeUsage(fromResponse, explicitUsage), entry.usage ?? {}),
  );
}

/**
 * Only upstream-reported usage is recorded. Any figure still flagged as an
 * estimate (or a provider payload marked `estimated`) is dropped to unknown,
 * so logs, analytics, limits and cost never use proxy-side estimates.
 */
export function stripEstimatedUsage(usage: UsageSnapshot): UsageSnapshot {
  const out: UsageSnapshot = { ...usage };
  if (out.promptTokensEstimated) {
    out.promptTokens = undefined;
    out.totalTokens = undefined;
  }
  if (out.completionTokensEstimated) {
    out.completionTokens = undefined;
    out.totalTokens = undefined;
  }
  out.promptTokensEstimated = false;
  out.completionTokensEstimated = false;
  return out;
}

function persistCompletion(
  record: RequestLogRecord,
  base: InflightRecord,
  entry: FinishEntry,
  usage: UsageSnapshot,
  costs: { userCostUsd: number; typicalCostUsd: number; savedCostUsd: number },
  cache: {
    cacheScope: string | undefined;
    promptFingerprint: string | undefined;
    matchedTokens: number;
    isCacheHit: boolean;
    msSinceLastMatch: number | undefined;
  },
): void {
  const privacy = getPrivacyContext(record.requestId);
  const redact =
    privacy !== undefined &&
    privacy.policy.storage.redactCompletions &&
    !privacy.policy.storage.storeRaw;
  const envelope: CompletionEnvelope = {
    version: 1,
    requestId: record.requestId,
    storedAt: new Date().toISOString(),
    request: {
      timestamp: record.timestamp,
      completedAt: record.completedAt,
      endpoint: record.endpoint,
      method: record.method,
      body: redact
        ? privacy.sanitizeForStorage(base.requestBody, { recordFindings: false })
        : base.requestBody,
    },
    route: {
      requestedModel: record.requestedModel,
      resolvedProvider: record.resolvedProvider,
      resolvedModel: record.resolvedModel,
      wireProtocol: record.wireProtocol,
      apiKeyEnvVar: record.apiKeyEnvVar,
      keyHint: record.keyHint,
    },
    response: {
      status: record.responseStatus,
      body: redact
        ? privacy.sanitizeForStorage(entry.responseBody, { recordFindings: false })
        : entry.responseBody,
      errorMessage: record.errorMessage,
      errorType: record.errorType,
      elapsedMs: record.elapsedMs,
      isStreaming: record.isStreaming,
      streamBytes: record.streamBytes,
      streamChunkCount: record.streamChunkCount,
    },
    usage,
    cost: costs,
    cache,
    logRecord: record,
  };
  try {
    writeCompletionEnvelope(envelope);
  } catch (err) {
    log.warn("failed to persist completion envelope", {
      requestId: record.requestId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function commitUsage(record: RequestLogRecord): void {
  try {
    commitRequestUsage(record);
  } catch (err) {
    log.warn("failed to commit request usage", {
      requestId: record.requestId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function persistRequestMetric(record: RequestLogRecord): void {
  try {
    writeRequestMetric(record);
  } catch (err) {
    log.warn("failed to persist request metric", {
      requestId: record.requestId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function pruneStaleInflight(): void {
  const now = Date.now();
  for (const record of Array.from(inflight.values())) {
    const elapsedMs = now - record.startedAtEpochMs;
    if (elapsedMs < STALE_INFLIGHT_MS) continue;
    recordRequestFinish({
      requestId: record.requestId,
      responseStatus: CLIENT_CLOSED_STATUS,
      responseTimeMs: elapsedMs,
      errorMessage: `Request was still marked running after ${STALE_INFLIGHT_MS}ms and was closed as stale`,
      errorType: "StaleInflightRequest",
    });
  }
}

function completionPersistenceDefault(): boolean {
  return envFlag("PERSIST_COMPLETIONS") === true;
}
