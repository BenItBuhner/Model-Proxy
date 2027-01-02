import { sleep } from "../shared/utils.ts";
import { providerRegistry } from "../providers/registry.ts";
import { randomUUID } from "node:crypto";
import {
  admitRoute,
  closeRouteBreaker,
  releaseRouteProbe,
  ROUTE_BREAKER_GONE_SECONDS,
  ROUTE_BREAKER_TIMEOUT_SECONDS,
  tripRouteBreaker,
} from "./route-breaker.ts";
import type {
  HedgedRoutingConfig,
  ModelRoutingConfig,
  ResolvedRoute,
  RouteConfig,
} from "@model-proxy/contracts/schemas/index.ts";
import { Attempt, RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import { modelConfigLoader } from "../config/model-loader.ts";
import { providerConfigLoader } from "../config/provider-loader.ts";
import { createLogger } from "../observability/logger.ts";
import { currentRequestId, emit, nowIso } from "../observability/request-context.ts";
import { canUseLogicalModel, canUseRouteConfig } from "../policy/access-control.ts";
import { KeyCycleTracker } from "../providers/api-key-manager.ts";
import {
  KEY_CONCURRENCY_429_COOLDOWN_SECONDS,
  keyConcurrency,
  type KeySlot,
} from "../providers/key-concurrency.ts";
import { deriveSessionKey, type PoolScope } from "../accounts/session-key.ts";
import {
  ProxyCycleTracker,
  providerHasEgressProxies,
  resolveRetryAfterSeconds,
} from "../providers/egress-proxy-manager.ts";
import {
  DecisionsUpstreamError,
  ProviderAPIError,
  ProviderTimeoutError,
  RouteExecutionError,
  type StreamStallPhase,
} from "../providers/errors.ts";
import { getProviderWireProtocol } from "../providers/provider-helpers.ts";
import { recordRequestProgress } from "../server/request-log.ts";
import type { Principal } from "../storage/identity-store.ts";
import { getProviderConfigContextWindow } from "./context-window.ts";
import { describeRequestImages, resolveVisionModel } from "./image-describer.ts";
import { execute, executeStream } from "./executor.ts";
import { analyzeRequestForRouting, type RoutingRequestAnalysis } from "./request-analysis.ts";
import {
  fixMissingToolResponsesOpenAI,
  fixMissingToolResultsAnthropic,
} from "./tool-response-fixer.ts";
import {
  extractErrorCode,
  extractStatusCode,
  formatErrorForLog,
  isAbortLikeError,
  isContextLengthError,
  isFallbackWorthy,
  isProviderTimeout,
  resolveErrorAction,
  isTransientRouteError,
  isConcurrencyLimitError,
  shouldCooldownProxyForError,
} from "./error-classification.ts";
import { streamErrorFromChunk } from "../providers/stream-error.ts";
import {
  isMeaningfulStreamChunk,
  requireMeaningfulStream,
  shouldIgnoreReasoningForStreamWinner,
} from "./stream-inspection.ts";

/** A provider whose config says `enabled: false` is never put in a route chain. */
export function isProviderDisabled(provider: string): boolean {
  try {
    return providerConfigLoader.loadProvider(provider).enabled === false;
  } catch {
    return false;
  }
}

function clientUserAgentOf(
  args: Pick<CallWithFallbackArgs, "extraHeaders" | "clientHeaders">,
): string | undefined {
  for (const headers of [args.clientHeaders, args.extraHeaders]) {
    if (headers === undefined) continue;
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "user-agent" && value.length > 0) return value;
    }
  }
  return undefined;
}

function keyHintOf(apiKey: string): string {
  if (usesPublicAuth(apiKey)) return "(public)";
  return apiKey.length >= 4 ? `...${apiKey.slice(-4)}` : "****";
}

function usesPublicAuth(apiKey: string): boolean {
  return apiKey === "public";
}

function proxyHintOf(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    return parsed.host;
  } catch {
    return proxyUrl.replace(/\/\/[^@/]+@/, "//***@");
  }
}

function recordRouteProgress(route: ResolvedRoute, attemptNumber: number): void {
  const requestId = currentRequestId();
  if (requestId === undefined) return;
  recordRequestProgress({
    requestId,
    resolvedProvider: route.provider,
    resolvedModel: route.model,
    apiKeyEnvVar: route.apiKeyEnvVar,
    keyHint: keyHintOf(route.apiKey),
    retryCount: Math.max(0, attemptNumber - 1),
  });
}

const log = createLogger("routing.fallback");

interface RouteTuple {
  routeConfig: RouteConfig;
  isFallback: boolean;
  sourceModel: string;
}

interface HedgedRouteTuple extends RouteTuple {
  routeIndex: number;
}

// No pre-flight context-size gate: requests always go to the route and a real
// upstream context-length error triggers fallback (see isContextLengthError).
type RouteSkipReason = "multimodal_unsupported";

/** Snapshot of the planned route for one request (used for response headers). */
export interface ContextRoutingPlan {
  /** Routes skipped because the request carries images and the route is text-only. */
  multimodalSkipped: Array<{ provider: string; model: string; sourceModel: string }>;
  /** First route that will be tried (undefined when none can take the request). */
  plannedRoute:
    | { provider: string; model: string; sourceModel: string; contextWindow: number | undefined }
    | undefined;
}

function isPaidRoute(routeConfig: RouteConfig): boolean {
  const cost = (routeConfig as { pricing?: { user_cost?: Record<string, unknown> } }).pricing
    ?.user_cost;
  if (cost === undefined) return false;
  const inp = typeof cost["input_per_1m"] === "number" ? (cost["input_per_1m"] as number) : 0;
  const out = typeof cost["output_per_1m"] === "number" ? (cost["output_per_1m"] as number) : 0;
  return inp > 0 || out > 0;
}

function sawContextLengthError(errors: Array<Record<string, unknown>>): boolean {
  return errors.some((e) => e["error_code"] === "context_length_exceeded");
}

function paidContextExclusion(attempt: number, routeConfig: RouteConfig): Record<string, unknown> {
  return {
    attempt,
    provider: routeConfig.provider,
    model: routeConfig.model,
    error:
      "paid_route_excluded: an upstream reported the request exceeds its context window; " +
      "paid routes are never used as a context fallback. Shorten or compact the conversation.",
    error_type: "invalid_request_error",
    status_code: 400,
    error_code: "context_length_exceeded",
  };
}

interface RouteSkip extends RouteTuple {
  reason: RouteSkipReason;
}

interface HedgedResolvedCandidate {
  route: ResolvedRoute;
  routeConfig: RouteConfig;
  resolved: { apiKey: string; envVar: string };
  tracker: KeyCycleTracker;
  proxyTracker: ProxyCycleTracker | undefined;
  attempt: Attempt;
  routeIndex: number;
  weight: number;
}

interface HedgedCandidateCollection {
  candidates: HedgedResolvedCandidate[];
  skipped: RouteSkip[];
}

type HedgedOutcome =
  | {
      type: "success";
      candidate: HedgedResolvedCandidate;
      result: Record<string, unknown>;
      latencyMs: number;
    }
  | {
      type: "failed";
      candidate: HedgedResolvedCandidate;
      error: unknown;
    }
  | {
      type: "cancelled";
      candidate: HedgedResolvedCandidate;
    };

interface HedgedStreamState {
  candidate: HedgedResolvedCandidate;
  controller: AbortController;
  buffer: string[];
  emittedCount: number;
  bufferedBytes: number;
  dropped: boolean;
}

/** Cap on pre-meaningful chunks buffered per hedged candidate. */
const HEDGE_BUFFER_MAX_BYTES = 1024 * 1024;

type HedgedStreamEvent =
  | { type: "ready"; state: HedgedStreamState; latencyMs: number }
  | { type: "chunk"; state: HedgedStreamState; chunk: string }
  | { type: "done"; state: HedgedStreamState }
  | { type: "failed"; state: HedgedStreamState; error: unknown }
  | { type: "cancelled"; state: HedgedStreamState };

interface FallbackRouterOptions {
  /** Restrict inbound MP Connect calls to a single approved deployment. */
  sharedConfig?: ModelRoutingConfig;
  random?: () => number;
  principal?: Principal;
  /** Inbound client headers for this request (see CallWithFallbackArgs.clientHeaders). */
  clientHeaders?: Record<string, string>;
}

function emitHedgeCancelled(
  candidate: HedgedResolvedCandidate,
  reason: "winner_selected" | "client_abort" | "not_started",
): void {
  emit({
    type: "route.hedge.candidate_cancelled",
    at: nowIso(),
    attempt: candidate.attempt.attemptNumber,
    provider: candidate.route.provider,
    model: candidate.route.model,
    reason,
  });
}

function emitHedgeFailed(candidate: HedgedResolvedCandidate, error: unknown): void {
  emit({
    type: "route.hedge.candidate_failed",
    at: nowIso(),
    attempt: candidate.attempt.attemptNumber,
    provider: candidate.route.provider,
    model: candidate.route.model,
    errorType: error instanceof Error ? error.name : "Unknown",
    message: error instanceof Error ? error.message : String(error),
  });
}

class AsyncQueue<T> {
  private values: T[] = [];
  private waiters: Array<(value: T) => void> = [];

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(value);
      return;
    }
    this.values.push(value);
  }

  next(): Promise<T> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve(value);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

export interface CallWithFallbackArgs {
  logicalModel: string;
  requestData: Record<string, unknown>;
  targetProtocol: "openai" | "anthropic" | "responses" | "decisions";
  maxKeyCycles?: number;
  signal?: AbortSignal;
  principal?: Principal;
  validateResponse?: boolean;
  /** Extra headers forwarded to upstream providers (e.g. x-opencode-*). */
  extraHeaders?: Record<string, string>;
  /**
   * Inbound client headers (credentials stripped). Only pooled-subscription
   * transports read these, to pass a native client's own headers through.
   */
  clientHeaders?: Record<string, string>;
  /** Internal: skip the image-description fallback (vision description calls). */
  skipImageDescription?: boolean;
  /**
   * Called when a route actually starts serving the response (first streamed
   * chunk, or a successful non-stream result). Lets callers report the
   * upstream that really answered instead of the planned primary route.
   */
  onRouteSelected?: (served: ServedRouteInfo) => void;
}

/** The upstream route that actually served a request. */
export interface ServedRouteInfo {
  sourceModel: string;
  provider: string;
  model: string;
  isFallback: boolean;
  contextWindow?: number;
}

interface RateLimitRetryState {
  retries: number;
  startMs: number;
}

/** Sleep-and-retry decision for upstream 429s on routes with `rate_limit_retry`. */
async function waitForRateLimitRetry(
  routeConfig: RouteConfig,
  err: unknown,
  st: RateLimitRetryState,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const cfg = (
    routeConfig as {
      rate_limit_retry?: {
        max_retries?: number;
        base_delay_seconds?: number;
        max_delay_seconds?: number;
        max_total_seconds?: number;
      };
    }
  ).rate_limit_retry;
  if (cfg === undefined) return false;
  if (extractStatusCode(err) !== 429) return false;
  if (signal?.aborted === true) return false;
  const maxRetries = cfg.max_retries ?? 4;
  if (st.retries >= maxRetries) return false;
  const baseMs = (cfg.base_delay_seconds ?? 2) * 1000;
  const capMs = (cfg.max_delay_seconds ?? 20) * 1000;
  const budgetMs = (cfg.max_total_seconds ?? 50) * 1000;
  const inner = (err as { originalError?: unknown }).originalError ?? err;
  const retryAfter =
    inner instanceof ProviderAPIError
      ? resolveRetryAfterSeconds(inner, routeConfig.provider)
      : undefined;
  const backoffMs = Math.min(capMs, baseMs * 2 ** st.retries) + Math.floor(Math.random() * 250);
  const delayMs = retryAfter !== undefined ? Math.max(retryAfter * 1000, 250) : backoffMs;
  const elapsedMs = Date.now() - st.startMs;
  if (elapsedMs + delayMs > budgetMs) {
    log.warn("429 retry budget exhausted", {
      ...requestIdField(),
      provider: routeConfig.provider,
      model: routeConfig.model,
      retries: st.retries,
      elapsedMs,
    });
    return false;
  }
  st.retries += 1;
  log.warn("upstream 429; retrying with backoff", {
    ...requestIdField(),
    provider: routeConfig.provider,
    model: routeConfig.model,
    retry: st.retries,
    maxRetries,
    delayMs,
    ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
  });
  try {
    await sleep(delayMs, signal);
  } catch {
    throw abortError();
  }
  return true;
}

/**
 * Error records (pushed to a request's `errors` list) that describe a
 * transient upstream failure. Kept out-of-band so the records themselves,
 * which can surface in client error bodies, stay unchanged.
 */
const TRANSIENT_ERROR_RECORDS = new WeakSet<object>();

function timeoutStallPhase(err: unknown): StreamStallPhase | undefined {
  let e: unknown = err;
  for (let i = 0; i < 3 && e !== undefined; i++) {
    if (e instanceof ProviderTimeoutError) return e.stallPhase;
    const o = e as { originalError?: unknown; cause?: unknown } | null;
    e = o?.originalError ?? o?.cause;
  }
  return undefined;
}

function markTransient<T extends object>(record: T): T {
  TRANSIENT_ERROR_RECORDS.add(record);
  return record;
}

/** Default wait for a free key slot when every key is at its concurrency cap. */
const KEY_SLOT_WAIT_DEFAULT_SECONDS = 30;
/** Re-check interval while waiting (also picks up cooldown expiry / leaked-slot expiry). */
const KEY_SLOT_WAIT_POLL_MS = 1000;
/** Retry-After sent when a request gives up waiting for a key slot. */
const KEY_SLOT_RETRY_AFTER_SECONDS = 5;
/** Slot-wait deadline per route visit (one tracker per visit). */
const KEY_SLOT_WAIT_DEADLINES = new WeakMap<KeyCycleTracker, number>();

/** Per-key concurrency cap for a route: route override, else provider config. */
export function routeConcurrencyCap(routeConfig: RouteConfig): number | undefined {
  if (routeConfig.max_concurrent_requests_per_key !== undefined) {
    return routeConfig.max_concurrent_requests_per_key;
  }
  try {
    const cap = providerConfigLoader.loadProvider(routeConfig.provider).concurrency
      ?.max_concurrent_requests_per_key;
    return typeof cap === "number" && cap >= 1 ? cap : undefined;
  } catch {
    return undefined;
  }
}

function keySlotWaitBudgetMs(
  routeConfig: RouteConfig,
  overload: OverloadRetryState,
  now: number,
): number {
  let configured: number | undefined;
  try {
    configured = providerConfigLoader.loadProvider(routeConfig.provider).concurrency
      ?.queue_timeout_seconds;
  } catch {
    configured = undefined;
  }
  const cfg = routeConfig.overload_retry;
  if (cfg === undefined) return (configured ?? KEY_SLOT_WAIT_DEFAULT_SECONDS) * 1000;
  // Honour the route's overload-retry budget: never wait past it.
  const remaining = Math.max(0, (cfg.max_total_seconds ?? 300) * 1000 - (now - overload.startMs));
  return configured !== undefined ? Math.min(configured * 1000, remaining) : remaining;
}

function keySlotAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

interface OverloadRetryState {
  routeIndex: number;
  passes: number;
  startMs: number;
  /** Attempts started on the current route in this request (0 = next one is the first). */
  attempts: number;
  /** First-token / no-response timeouts seen on the current route in this request. */
  timeouts: number;
}

function freshOverloadState(routeIndex: number): OverloadRetryState {
  return { routeIndex, passes: 0, startMs: Date.now(), attempts: 0, timeouts: 0 };
}

/**
 * Smallest Retry-After hint seen while failing fast (open circuit, every key
 * cooling down, retry budget exhausted). Attached to the final RoutingError.
 */
class RetryAfterHint {
  seconds: number | undefined;
  note(seconds: number | undefined): void {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return;
    const s = Math.max(1, Math.ceil(seconds));
    this.seconds = this.seconds === undefined ? s : Math.min(this.seconds, s);
  }
  noteMs(ms: number): void {
    this.note(ms / 1000);
  }
}

/** Error records of first-token / no-response timeouts (bounded by max_timeout_retries). */
const TIMEOUT_ERROR_RECORDS = new WeakSet<object>();

/** Keys that stalled before the first token sit out this long (env override). */
const TIMEOUT_KEY_COOLDOWN_SECONDS = (() => {
  const raw = Number(process.env.MODEL_PROXY_TIMEOUT_KEY_COOLDOWN_SECONDS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 60;
})();

/** Small margin added when sleeping until a cooldown ends, so the key is usable on wake-up. */
const COOLDOWN_WAKE_MARGIN_MS = 50;

function requestIdField(): { request_id: string | null } {
  return { request_id: currentRequestId() ?? null };
}

function abortError(): Error {
  return new DOMException("Request aborted by client", "AbortError");
}

/** Stop retries / backoffs / cooldown waits as soon as the client is gone. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError();
}

interface AttemptErrorContext {
  outputSent: boolean;
  ttftMs?: number;
  /** Per-call breaker owner token (see admitRoute). */
  breakerOwner?: string;
  /** The attempt's timeout was shortened to the remaining request budget. */
  timeoutCapped?: boolean;
}

interface OverloadBudget {
  budgetMs: number;
  minAttemptMs: number;
  maxTimeoutRetries: number;
}

function overloadBudgetOf(routeConfig: RouteConfig | undefined): OverloadBudget | undefined {
  const cfg = routeConfig?.overload_retry;
  if (cfg === undefined) return undefined;
  const budgetMs = (cfg.max_total_seconds ?? 300) * 1000;
  const minAttemptMs =
    cfg.min_attempt_seconds !== undefined
      ? cfg.min_attempt_seconds * 1000
      : Math.min(30_000, budgetMs / 10);
  return { budgetMs, minAttemptMs, maxTimeoutRetries: cfg.max_timeout_retries ?? 1 };
}

type AttemptBudget =
  { ok: true; capSeconds: number | undefined } | { ok: false; remainingMs: number };

/**
 * Hard request deadline for retries. The first attempt on a route always gets
 * its full configured timeout; every later attempt (next key, next pass, 429
 * retry) starts only if at least `min_attempt_seconds` of the overload budget
 * remains, and its timeout is capped to what remains.
 */
function attemptBudgetFor(
  routeConfig: RouteConfig,
  st: OverloadRetryState,
  now: number = Date.now(),
): AttemptBudget {
  const budget = overloadBudgetOf(routeConfig);
  if (budget === undefined || st.attempts === 0) return { ok: true, capSeconds: undefined };
  const remainingMs = budget.budgetMs - (now - st.startMs);
  if (remainingMs < budget.minAttemptMs) return { ok: false, remainingMs };
  return { ok: true, capSeconds: Math.max(1, Math.floor(remainingMs / 1000)) };
}

/** Apply a retry attempt's remaining-budget cap; true when a timeout was actually shortened. */
function capRouteTimeouts(route: ResolvedRoute, capSeconds: number | undefined): boolean {
  if (capSeconds === undefined) return false;
  let capped = false;
  if (route.timeoutSeconds > capSeconds) {
    route.timeoutSeconds = capSeconds;
    capped = true;
  }
  if (route.nonstreamTimeoutSeconds !== undefined && route.nonstreamTimeoutSeconds > capSeconds) {
    route.nonstreamTimeoutSeconds = capSeconds;
    capped = true;
  }
  return capped;
}

/** Errors thrown after streamed output reached the client: never retried. */
export class MidStreamRouteError extends Error {
  readonly originalError: unknown;
  constructor(err: unknown) {
    super(err instanceof Error ? err.message : String(err));
    this.name = err instanceof Error ? err.name : "MidStreamRouteError";
    this.originalError = err;
  }
}

/**
 * After one pass over a route (every key tried) ended only in transient
 * failures, decide whether to sleep and run the SAME route again. Returns the
 * next route index to run.
 *
 * - Timeouts are retried at most `max_timeout_retries` times per request.
 * - When every key / proxy is cooling down, the sleep lasts until the soonest
 *   one recovers (never a spin of empty passes).
 * - No retry is scheduled unless the sleep plus `min_attempt_seconds` fits in
 *   the remaining `max_total_seconds` budget; otherwise the route is given up
 *   with a Retry-After hint.
 * - A client abort ends the wait immediately (throws AbortError).
 */
async function nextRouteIndexAfterPass(
  routeConfig: RouteConfig | undefined,
  routeIndex: number,
  errors: Array<Record<string, unknown>>,
  passErrorStart: number,
  st: OverloadRetryState,
  signal: AbortSignal | undefined,
  random: () => number,
  recoveryMsFor: (routeConfig: RouteConfig) => number,
  hint: RetryAfterHint,
): Promise<number> {
  throwIfAborted(signal);
  const cfg = routeConfig?.overload_retry;
  const budget = overloadBudgetOf(routeConfig);
  if (cfg === undefined || budget === undefined || routeConfig === undefined) {
    return routeIndex + 1;
  }
  const pass = errors.slice(passErrorStart);
  if (pass.length === 0 || !pass.every((e) => TRANSIENT_ERROR_RECORDS.has(e)))
    return routeIndex + 1;
  const passTimeouts = pass.filter((e) => TIMEOUT_ERROR_RECORDS.has(e)).length;
  st.timeouts += passTimeouts;
  const logBase = {
    ...requestIdField(),
    provider: routeConfig.provider,
    model: routeConfig.model,
  };
  if (passTimeouts > 0 && st.timeouts > budget.maxTimeoutRetries) {
    log.warn("overload retry: timeout retry limit reached", {
      ...logBase,
      timeouts: st.timeouts,
      maxTimeoutRetries: budget.maxTimeoutRetries,
    });
    return routeIndex + 1;
  }
  st.passes += 1;
  const maxPasses = cfg.max_passes ?? 100;
  if (st.passes >= maxPasses) {
    log.warn("overload retry: max passes reached", { ...logBase, passes: st.passes });
    return routeIndex + 1;
  }
  const baseMs = (cfg.base_delay_seconds ?? 2) * 1000;
  const capMs = (cfg.max_delay_seconds ?? 15) * 1000;
  const expMs = Math.min(capMs, baseMs * 2 ** Math.min(20, st.passes - 1));
  const backoffMs = Math.round(expMs / 2 + random() * (expMs / 2));
  const recoveryMs = recoveryMsFor(routeConfig);
  const waitForRecoveryMs = recoveryMs > 0 ? recoveryMs + COOLDOWN_WAKE_MARGIN_MS : 0;
  const delayMs = Math.max(backoffMs, waitForRecoveryMs);
  const elapsedMs = Date.now() - st.startMs;
  if (!Number.isFinite(delayMs) || elapsedMs + delayMs + budget.minAttemptMs > budget.budgetMs) {
    if (Number.isFinite(delayMs)) hint.noteMs(delayMs);
    log.warn("overload retry budget exhausted", {
      ...logBase,
      passes: st.passes,
      elapsedMs,
      delayMs: Number.isFinite(delayMs) ? delayMs : null,
      recoveryMs: Number.isFinite(recoveryMs) ? recoveryMs : null,
      budgetMs: budget.budgetMs,
    });
    return routeIndex + 1;
  }
  const last = pass[pass.length - 1];
  log.warn(
    waitForRecoveryMs > backoffMs
      ? "all keys cooling down; waiting for the soonest recovery"
      : "transient upstream failure; retrying same route after backoff",
    {
      ...logBase,
      pass: st.passes,
      delayMs,
      elapsedMs,
      budgetMs: budget.budgetMs,
      lastStatus: last?.["status_code"],
    },
  );
  emit({
    type: "route.retry_scheduled",
    at: nowIso(),
    provider: routeConfig.provider,
    model: routeConfig.model,
    pass: st.passes,
    delayMs,
    elapsedMs,
  });
  try {
    await sleep(delayMs, signal);
  } catch {
    throw abortError();
  }
  return routeIndex;
}

function streamProtocolOf(
  protocol: "openai" | "anthropic" | "responses" | "decisions",
): "openai" | "anthropic" | "responses" {
  return protocol === "decisions" ? "openai" : protocol;
}

function decisionsUpstreamErrorOf(err: unknown): DecisionsUpstreamError | undefined {
  if (err instanceof DecisionsUpstreamError) return err;
  if (err instanceof RouteExecutionError && err.originalError instanceof DecisionsUpstreamError) {
    return err.originalError;
  }
  return undefined;
}

export class FallbackRouter {
  /** Decisions requests: raw upstream HTTP error of the latest failed attempt. */
  private lastDecisionsUpstreamError:
    { status: number; body: string; contentType?: string } | undefined;
  private visited = new Set<string>();
  private modelConfigCache = new Map<string, ModelRoutingConfig>();
  private readonly random: () => number;
  private readonly principal: Principal | undefined;
  private readonly clientHeaders: Record<string, string> | undefined;

  constructor(options: FallbackRouterOptions = {}) {
    if (options.sharedConfig)
      this.modelConfigCache.set(options.sharedConfig.logical_name, options.sharedConfig);
    this.random = options.random ?? Math.random;
    this.principal = options.principal;
    this.clientHeaders = options.clientHeaders;
  }

  private getModelConfig(name: string): ModelRoutingConfig {
    const cached = this.modelConfigCache.get(name);
    if (cached !== undefined) return cached;
    const cfg = modelConfigLoader.loadConfig(name);
    this.modelConfigCache.set(name, cfg);
    return cfg;
  }

  collectRouteConfigs(logicalModel: string, principal = this.principal): RouteTuple[] {
    this.visited.clear();
    return this.collectRouteConfigsRecursive(logicalModel, false, principal);
  }

  private collectRouteConfigsRecursive(
    logicalModel: string,
    isFallback: boolean,
    principal: Principal | undefined,
  ): RouteTuple[] {
    if (!canUseLogicalModel(principal, logicalModel)) return [];
    if (this.visited.has(logicalModel)) return [];
    this.visited.add(logicalModel);

    let config: ModelRoutingConfig;
    try {
      config = this.getModelConfig(logicalModel);
    } catch (err) {
      const logPayload = {
        logicalModel,
        err: String(err),
      };
      if (isFallback) {
        log.debug("skipping missing fallback config", logPayload);
      } else {
        log.warn("failed to load config", logPayload);
      }
      this.visited.delete(logicalModel);
      return [];
    }

    const out: RouteTuple[] = [];
    for (const routeConfig of config.model_routings) {
      if (!canUseRouteConfig(principal, logicalModel, routeConfig)) continue;
      if (isProviderDisabled(routeConfig.provider)) continue;
      out.push({ routeConfig, isFallback, sourceModel: logicalModel });
    }
    for (const fallback of config.fallback_model_routings) {
      out.push(...this.collectRouteConfigsRecursive(fallback, true, principal));
    }
    this.visited.delete(logicalModel);
    return out;
  }

  private declaredContextWindow(
    routeConfig: RouteConfig,
    modelConfig: ModelRoutingConfig,
  ): number | undefined {
    return (
      routeConfig.context_window ??
      modelConfig.context_window ??
      getProviderConfigContextWindow(routeConfig.provider, routeConfig.model)
    );
  }

  private skipReasonForRoute(
    tuple: RouteTuple,
    analysis: RoutingRequestAnalysis,
  ): RouteSkip | undefined {
    // Image-bearing requests never go to routes declared text-only
    // (`capabilities.multimodal: false`, e.g. NVIDIA z-ai/glm-5.3).
    if (analysis.hasMultimodalContent && tuple.routeConfig.capabilities?.multimodal === false) {
      return { ...tuple, reason: "multimodal_unsupported" };
    }
    return undefined;
  }

  private emitRouteSkipped(skip: RouteSkip): void {
    const { routeConfig } = skip;
    log.info("skipping incompatible route", {
      provider: routeConfig.provider,
      model: routeConfig.model,
      reason: skip.reason,
      sourceLogicalModel: skip.sourceModel,
    });
    emit({
      type: "route.skipped",
      at: nowIso(),
      provider: routeConfig.provider,
      model: routeConfig.model,
      reason: skip.reason,
      sourceLogicalModel: skip.sourceModel,
      isFallback: skip.isFallback,
    });
  }

  private eligibleRouteTuples<T extends RouteTuple>(
    routeTuples: T[],
    analysis: RoutingRequestAnalysis,
    options: { emitSkips: boolean } = { emitSkips: true },
  ): { eligible: T[]; skipped: RouteSkip[] } {
    const eligible: T[] = [];
    const skipped: RouteSkip[] = [];
    for (const tuple of routeTuples) {
      const skip = this.skipReasonForRoute(tuple, analysis);
      if (skip !== undefined) {
        skipped.push(skip);
        if (options.emitSkips) this.emitRouteSkipped(skip);
        continue;
      }
      eligible.push(tuple);
    }
    return { eligible, skipped };
  }

  /**
   * Explain how the context-window filter will route this request without
   * executing anything. Used to expose the decision in response headers.
   */
  planContextRouting(
    logicalModel: string,
    requestData: Record<string, unknown>,
    principal: Principal | undefined = this.principal,
  ): ContextRoutingPlan {
    const analysis = analyzeRequestForRouting(requestData);
    let tuples: RouteTuple[] = [];
    try {
      tuples = this.collectRouteConfigs(logicalModel, principal);
    } catch {
      tuples = [];
    }
    const { eligible, skipped } = this.eligibleRouteTuples(tuples, analysis, { emitSkips: false });
    const first = eligible[0];
    return {
      multimodalSkipped: skipped.map((sk) => ({
        provider: sk.routeConfig.provider,
        model: sk.routeConfig.model,
        sourceModel: sk.sourceModel,
      })),
      plannedRoute:
        first === undefined
          ? undefined
          : {
              provider: first.routeConfig.provider,
              model: first.routeConfig.model,
              sourceModel: first.sourceModel,
              contextWindow: this.declaredContextWindow(
                first.routeConfig,
                this.getModelConfig(first.sourceModel),
              ),
            },
    };
  }

  /** Clear client error when nothing can take the request (400 when only text-only routes remain for an image request). */
  private noEligibleRoutesError(
    logicalModel: string,
    skipped: RouteSkip[],
    hedged: boolean,
  ): RoutingError {
    if (skipped.length > 0 && skipped.every((sk) => sk.reason === "multimodal_unsupported")) {
      const tried = skipped
        .map((sk) => `${sk.routeConfig.provider}/${sk.routeConfig.model}`)
        .join(", ");
      const message =
        `Model '${logicalModel}' cannot accept image input: every configured route is text-only ` +
        `(${tried}). Remove the image content or use a vision-capable model.`;
      return new RoutingError(
        logicalModel,
        [],
        [
          {
            error: message,
            error_type: "invalid_request_error",
            status_code: 400,
            error_code: "image_input_unsupported",
          },
        ],
        message,
      );
    }
    const skippedErrors = this.skippedRouteErrors(skipped);
    return new RoutingError(
      logicalModel,
      [],
      skippedErrors.length > 0
        ? skippedErrors
        : [
            {
              error: hedged ? "No hedged routes available" : "No routes available",
              error_type: "NoRoutesError",
            },
          ],
      skippedErrors.length > 0
        ? `No eligible ${hedged ? "hedged " : ""}routes available for logical model '${logicalModel}'`
        : `No ${hedged ? "hedged " : ""}routes available for logical model '${logicalModel}'`,
    );
  }

  private skippedRouteErrors(skipped: RouteSkip[]): Array<Record<string, unknown>> {
    return skipped.map((skip) => ({
      provider: skip.routeConfig.provider,
      model: skip.routeConfig.model,
      error: skip.reason,
      error_type: "RouteEligibilityError",
    }));
  }

  private poolScopeFor(args: CallWithFallbackArgs): PoolScope {
    const headers = args.clientHeaders ?? args.extraHeaders;
    return {
      principal: args.principal ?? this.principal,
      sessionKey: deriveSessionKey(headers, args.requestData),
      clientUserAgent: clientUserAgentOf(args),
    };
  }

  private createTrackerForRoute(
    routeConfig: RouteConfig,
    modelConfig: ModelRoutingConfig,
    maxKeyCycles: number | undefined,
    pool: PoolScope,
  ): KeyCycleTracker {
    let providerCooldown: number | undefined;
    try {
      const providerCfg = providerConfigLoader.loadProvider(routeConfig.provider);
      providerCooldown = providerCfg.rate_limiting.cooldown_seconds;
    } catch {
      providerCooldown = undefined;
    }

    const routeCooldown = routeConfig.cooldown_seconds ?? modelConfig.default_cooldown_seconds;

    const options: ConstructorParameters<typeof KeyCycleTracker>[0] = {
      provider: routeConfig.provider,
      model: routeConfig.model,
      principal: pool.principal,
      pool,
    };
    if (maxKeyCycles !== undefined) options.maxCycles = maxKeyCycles;
    if (providerCooldown !== undefined) options.providerCooldownSeconds = providerCooldown;
    if (routeCooldown !== undefined) options.routeCooldownSeconds = routeCooldown;
    const cap = routeConcurrencyCap(routeConfig);
    if (cap !== undefined) options.maxConcurrentPerKey = cap;
    return new KeyCycleTracker(options);
  }

  /**
   * Hold an in-flight slot on the chosen key for the lifetime of the attempt
   * (`using` releases it exactly once on every exit path, including a stream
   * consumer that stops early). The synthetic public key is not tracked.
   */
  private acquireKeySlot(
    tracker: KeyCycleTracker,
    resolved: { apiKey: string; envVar: string },
  ): KeySlot | undefined {
    if (usesPublicAuth(resolved.apiKey)) return undefined;
    return tracker.acquireSlot(resolved.apiKey);
  }

  /**
   * Every usable key of the route is at its concurrency cap: wait (bounded)
   * for a slot to free instead of failing or cooling keys down. Returns true
   * when the caller should try to pick a key again; false when the wait is
   * over (a transient 429 record with Retry-After is then recorded) or the
   * route is not blocked by concurrency at all.
   */
  private async waitForKeySlot(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    overload: OverloadRetryState,
    signal: AbortSignal | undefined,
    attemptNumber: number,
    errors: Array<Record<string, unknown>>,
  ): Promise<boolean> {
    if (!tracker.blockedByConcurrency) return false;
    const now = Date.now();
    let deadline = KEY_SLOT_WAIT_DEADLINES.get(tracker);
    if (deadline === undefined) {
      deadline = now + keySlotWaitBudgetMs(routeConfig, overload, now);
      KEY_SLOT_WAIT_DEADLINES.set(tracker, deadline);
      log.info("all keys at concurrency cap; waiting for a free slot", {
        request_id: currentRequestId() ?? null,
        provider: routeConfig.provider,
        model: routeConfig.model,
        maxConcurrentPerKey: tracker.maxConcurrentPerKey,
        totalKeys: tracker.totalKeys,
        waitMs: Math.max(0, deadline - now),
      });
    }
    if (signal?.aborted === true) throw keySlotAbortError(signal);
    const remaining = deadline - now;
    if (remaining > 0) {
      await keyConcurrency.waitForRelease(
        routeConfig.provider,
        Math.min(remaining, KEY_SLOT_WAIT_POLL_MS),
        signal,
      );
      // Re-read after the await (TS narrowing does not see the async change).
      if (signal !== undefined && (signal as AbortSignal).aborted) throw keySlotAbortError(signal);
      return true;
    }
    const message =
      `All ${tracker.totalKeys} API key(s) for provider '${routeConfig.provider}' are at their ` +
      `concurrency limit (${tracker.maxConcurrentPerKey} in-flight request(s) per key); ` +
      `no slot freed in time. Retry shortly.`;
    log.warn("key slot wait timed out", {
      request_id: currentRequestId() ?? null,
      provider: routeConfig.provider,
      model: routeConfig.model,
      maxConcurrentPerKey: tracker.maxConcurrentPerKey,
    });
    errors.push(
      markTransient({
        attempt: attemptNumber,
        provider: routeConfig.provider,
        model: routeConfig.model,
        error: message,
        error_type: "KeyConcurrencyLimitError",
        status_code: 429,
        error_code: "key_concurrency_limit",
        retry_after_seconds: KEY_SLOT_RETRY_AFTER_SECONDS,
      }),
    );
    return false;
  }

  /**
   * An upstream 429 on a key the proxy already has at (or one below) its
   * configured cap, or one whose body names a concurrency limit, is load,
   * not a broken key: bench the key only briefly so traffic moves to other
   * keys, instead of the full 429 cooldown. Only applies when a cap is set.
   */
  private isConcurrencyLoad429(
    err: unknown,
    errStatus: number | undefined,
    resolved: { apiKey: string; envVar: string },
    tracker: KeyCycleTracker,
  ): boolean {
    if (errStatus !== 429) return false;
    const cap = tracker.maxConcurrentPerKey;
    if (cap === undefined) return false;
    if (isConcurrencyLimitError(err)) return true;
    return tracker.activeRequests(resolved.apiKey) >= Math.max(1, cap - 1);
  }

  private createProxyTrackerForRoute(
    routeConfig: RouteConfig,
    maxProxyCycles: number | undefined,
  ): ProxyCycleTracker | undefined {
    if (!providerHasEgressProxies(routeConfig.provider)) return undefined;

    let defaultCooldown: number | undefined;
    try {
      const providerCfg = providerConfigLoader.loadProvider(routeConfig.provider);
      defaultCooldown = providerCfg.egress_proxies?.cooldown_seconds;
    } catch {
      defaultCooldown = undefined;
    }

    const options: ConstructorParameters<typeof ProxyCycleTracker>[0] = {
      provider: routeConfig.provider,
      model: routeConfig.model,
    };
    if (maxProxyCycles !== undefined) options.maxCycles = maxProxyCycles;
    if (defaultCooldown !== undefined) options.defaultCooldownSeconds = defaultCooldown;
    if (routeConfig.egress_proxy_env !== undefined) {
      options.pinnedEnvVar = routeConfig.egress_proxy_env;
    }
    return new ProxyCycleTracker(options);
  }

  private buildResolvedRoute(
    routeConfig: RouteConfig,
    sourceLogicalModel: string,
    apiKey: string,
    apiKeyEnvVar: string,
    modelConfig: ModelRoutingConfig,
    options: {
      egressProxyUrl?: string;
      egressProxyEnvVar?: string;
      extraHeaders?: Record<string, string>;
      clientHeaders?: Record<string, string>;
      sessionKey?: string;
    } = {},
  ): ResolvedRoute {
    const wireProtocol = routeConfig.wire_protocol ?? getProviderWireProtocol(routeConfig.provider);
    const route: ResolvedRoute = {
      sourceLogicalModel,
      wireProtocol,
      provider: routeConfig.provider,
      model: routeConfig.model,
      baseUrl: routeConfig.base_url,
      apiKey,
      apiKeyEnvVar,
      timeoutSeconds: routeConfig.timeout_seconds ?? modelConfig.timeout_seconds ?? 60,
      cooldownSeconds: routeConfig.cooldown_seconds ?? modelConfig.default_cooldown_seconds ?? 180,
    };
    if (options.egressProxyUrl !== undefined) route.egressProxyUrl = options.egressProxyUrl;
    if (options.egressProxyEnvVar !== undefined) {
      route.egressProxyEnvVar = options.egressProxyEnvVar;
    }
    if (options.extraHeaders !== undefined) route.extraHeaders = options.extraHeaders;
    if (options.clientHeaders !== undefined) route.clientHeaders = options.clientHeaders;
    if (options.sessionKey !== undefined) route.sessionKey = options.sessionKey;
    if (routeConfig.nonstream_timeout_seconds !== undefined) {
      route.nonstreamTimeoutSeconds = routeConfig.nonstream_timeout_seconds;
    }
    if (routeConfig.stream_idle_timeout_seconds !== undefined) {
      route.streamIdleTimeoutSeconds = routeConfig.stream_idle_timeout_seconds;
    }
    if (routeConfig.openai_body_defaults !== undefined) {
      route.openaiBodyDefaults = routeConfig.openai_body_defaults;
    }
    if (routeConfig.openai_body_extensions !== undefined) {
      route.openaiBodyExtensions = routeConfig.openai_body_extensions;
    }
    if (modelConfig.buffer_partial_tool_calls) {
      route.bufferPartialToolCalls = true;
    }
    if (modelConfig.smooth_streaming) {
      route.smoothStreaming = true;
    }
    return route;
  }

  private resolveApiKeyForRoute(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
  ): { apiKey: string; envVar: string } | undefined {
    if (routeConfig.auth_mode === "public") {
      return { apiKey: "public", envVar: "(public)" };
    }
    if (routeConfig.api_key_env !== undefined && routeConfig.api_key_env.length > 0) {
      for (const envVar of routeConfig.api_key_env) {
        const value = process.env[envVar];
        if (value !== undefined && value.length > 0) {
          return { apiKey: value, envVar };
        }
      }
      return undefined;
    }
    const key = tracker.getNextKey();
    if (key === undefined) return undefined;
    return { apiKey: key, envVar: "(auto)" };
  }

  /**
   * Returns a human-readable skip reason when the route cannot be attempted
   * (e.g. every API key or egress proxy is in cooldown), or undefined when it
   * is attemptable. Callers surface the reason so a fully-cooled single route
   * yields an actionable client error instead of an empty "0 routes / 0
   * errors" wrapper (the silent-empty symptom after a Prism usage-limit cools
   * the only key).
   */
  private notifyRouteSelected(
    args: CallWithFallbackArgs,
    route: ResolvedRoute,
    routeConfig: RouteConfig,
    isFallback: boolean,
  ): void {
    const cb = args.onRouteSelected;
    if (cb === undefined) return;
    let contextWindow: number | undefined = routeConfig.context_window;
    if (contextWindow === undefined) {
      try {
        contextWindow = this.getModelConfig(route.sourceLogicalModel).context_window;
      } catch {
        contextWindow = undefined;
      }
    }
    try {
      cb({
        sourceModel: route.sourceLogicalModel,
        provider: route.provider,
        model: route.model,
        isFallback,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
    } catch (err) {
      log.warn("onRouteSelected callback failed", { err: String(err) });
    }
  }

  /** Drop routes whose `require_client_user_agent` does not match the inbound client. */
  private filterClientGatedRoutes<T extends { routeConfig: RouteConfig }>(
    tuples: T[],
    args: Pick<CallWithFallbackArgs, "extraHeaders" | "clientHeaders">,
  ): T[] {
    const ua = clientUserAgentOf(args) ?? "";
    return tuples.filter((t) => {
      const pattern = t.routeConfig.require_client_user_agent;
      if (pattern === undefined) return true;
      let ok = false;
      try {
        ok = new RegExp(pattern, "i").test(ua);
      } catch {
        ok = false;
      }
      if (!ok) {
        log.info("skipping route (client gate)", {
          provider: t.routeConfig.provider,
          model: t.routeConfig.model,
          requires: pattern,
        });
      }
      return ok;
    });
  }

  private routeSkipReason(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    proxyTracker: ProxyCycleTracker | undefined,
  ): string | undefined {
    if (providerRegistry.isDisabledLegacyProvider(routeConfig.provider)) {
      return `Provider '${routeConfig.provider}' uses a legacy subscription/browser transport, which is disabled (MODEL_PROXY_LEGACY_PROVIDERS=off).`;
    }
    if (
      routeConfig.api_key_env === undefined &&
      routeConfig.auth_mode !== "public" &&
      tracker.allKeysInCooldown()
    ) {
      log.info("skipping provider (all keys in cooldown)", {
        ...requestIdField(),
        provider: routeConfig.provider,
        total: tracker.totalKeys,
      });
      return `All ${tracker.totalKeys} API key(s) for provider '${routeConfig.provider}' are in cooldown (recent failure/rate-limit); retry after the cooldown elapses.`;
    }
    if (
      proxyTracker !== undefined &&
      proxyTracker.totalProxies > 0 &&
      proxyTracker.allProxiesInCooldown()
    ) {
      log.info("skipping provider (all egress proxies in cooldown)", {
        ...requestIdField(),
        provider: routeConfig.provider,
        total: proxyTracker.totalProxies,
      });
      return `All ${proxyTracker.totalProxies} egress proxies for provider '${routeConfig.provider}' are in cooldown; retry after the cooldown elapses.`;
    }
    return undefined;
  }

  /** Milliseconds until the route has a usable key and egress proxy again (0 = now). */
  private routeRecoveryMs(
    routeConfig: RouteConfig,
    routeTuples: ReadonlyArray<RouteTuple>,
    maxKeyCycles: number | undefined,
    pool: PoolScope,
  ): number {
    const tuple = routeTuples.find((t) => t.routeConfig === routeConfig);
    let modelConfig: ModelRoutingConfig;
    try {
      modelConfig = this.getModelConfig(tuple?.sourceModel ?? "");
    } catch {
      return 0;
    }
    const tracker = this.createTrackerForRoute(routeConfig, modelConfig, maxKeyCycles, pool);
    const proxyTracker = this.createProxyTrackerForRoute(routeConfig, undefined);
    return this.recoveryMsOf(routeConfig, tracker, proxyTracker);
  }

  private recoveryMsOf(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    proxyTracker: ProxyCycleTracker | undefined,
  ): number {
    const keyWait =
      routeConfig.api_key_env === undefined && routeConfig.auth_mode !== "public"
        ? tracker.msUntilKeyAvailable()
        : 0;
    const proxyWait =
      proxyTracker !== undefined && proxyTracker.totalProxies > 0
        ? proxyTracker.msUntilProxyAvailable()
        : 0;
    return Math.max(keyWait, proxyWait);
  }

  /**
   * Circuit-breaker gate for one pass over a route. Returns false (and records
   * a non-transient 503 with `retry_after_seconds`) when the route's circuit
   * is open or a half-open probe is already in flight: the request moves on
   * to the next route, or fails fast, instead of waiting on a hung upstream.
   */
  private admitRouteOrRecord(
    routeConfig: RouteConfig,
    modelConfig: ModelRoutingConfig,
    breakerOwner: string,
    attemptNumber: number,
    errors: Array<Record<string, unknown>>,
    hint: RetryAfterHint,
  ): boolean {
    const timeoutSeconds = routeConfig.timeout_seconds ?? modelConfig.timeout_seconds ?? 60;
    const admission = admitRoute(routeConfig.provider, routeConfig.model, breakerOwner, {
      probeLeaseSeconds: Math.max(timeoutSeconds, routeConfig.nonstream_timeout_seconds ?? 0) + 30,
    });
    if (admission.admitted) {
      if (admission.probe) {
        log.info("route circuit half-open; this request is the recovery probe", {
          ...requestIdField(),
          provider: routeConfig.provider,
          model: routeConfig.model,
        });
      }
      return true;
    }
    log.warn("route circuit open; failing fast", {
      ...requestIdField(),
      provider: routeConfig.provider,
      model: routeConfig.model,
      retryAfterSeconds: admission.retryAfterSeconds,
    });
    hint.note(admission.retryAfterSeconds);
    errors.push({
      attempt: attemptNumber,
      provider: routeConfig.provider,
      model: routeConfig.model,
      error: admission.reason,
      error_type: "RouteCircuitOpen",
      status_code: 503,
      retry_after_seconds: admission.retryAfterSeconds,
    });
    return false;
  }

  /**
   * Record why a route cannot be attempted right now (every key / proxy
   * cooling down, legacy transport disabled). Returns true when skipped.
   * Cooldown skips are transient and carry the soonest recovery time, so an
   * `overload_retry` route sleeps exactly until a key recovers (when the
   * budget allows) instead of spinning empty passes.
   */
  private recordRouteSkip(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    proxyTracker: ProxyCycleTracker | undefined,
    breakerOwner: string,
    attemptNumber: number,
    errors: Array<Record<string, unknown>>,
    hint: RetryAfterHint,
  ): boolean {
    const skipReason = this.routeSkipReason(routeConfig, tracker, proxyTracker);
    if (skipReason === undefined) return false;
    releaseRouteProbe(routeConfig.provider, routeConfig.model, breakerOwner);
    const record: Record<string, unknown> = {
      attempt: attemptNumber,
      provider: routeConfig.provider,
      model: routeConfig.model,
      error: skipReason,
      error_type: "RouteEligibilityError",
      status_code: 503,
    };
    if (providerRegistry.isDisabledLegacyProvider(routeConfig.provider)) {
      errors.push(record);
      return true;
    }
    const waitMs = this.recoveryMsOf(routeConfig, tracker, proxyTracker);
    if (Number.isFinite(waitMs) && waitMs > 0) {
      record["retry_after_seconds"] = Math.max(1, Math.ceil(waitMs / 1000));
      hint.noteMs(waitMs);
    }
    // Record WHY the only/first route was skipped so a fully-cooled route
    // surfaces an actionable client error instead of "0 routes / 0 errors".
    errors.push(markTransient(record));
    return true;
  }

  /** No retry attempt starts once the route's overload budget is (nearly) used. */
  private recordBudgetExhausted(
    routeConfig: RouteConfig,
    attemptNumber: number,
    errors: Array<Record<string, unknown>>,
    remainingMs: number,
  ): void {
    log.warn("retry budget exhausted; not starting another attempt", {
      ...requestIdField(),
      provider: routeConfig.provider,
      model: routeConfig.model,
      attempt: attemptNumber,
      remainingMs: Math.max(0, Math.round(remainingMs)),
    });
    errors.push({
      attempt: attemptNumber,
      provider: routeConfig.provider,
      model: routeConfig.model,
      error:
        "Retry budget exhausted (overload_retry.max_total_seconds); no further attempts started.",
      error_type: "RetryBudgetExhausted",
      status_code: 503,
    });
  }

  private shouldSkipRoute(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    proxyTracker: ProxyCycleTracker | undefined,
  ): boolean {
    return this.routeSkipReason(routeConfig, tracker, proxyTracker) !== undefined;
  }

  private hedgedConfigFor(logicalModel: string): HedgedRoutingConfig | undefined {
    const config = this.getModelConfig(logicalModel).hedged_routing;
    return config?.enabled === true ? config : undefined;
  }

  private collectHedgedRouteTuples(
    logicalModel: string,
    config: HedgedRoutingConfig,
    principal: Principal | undefined,
  ): HedgedRouteTuple[] {
    const tuples = config.include_fallback_model_routings
      ? this.collectRouteConfigs(logicalModel, principal)
      : this.getModelConfig(logicalModel).model_routings.map((routeConfig) => ({
          routeConfig,
          isFallback: false,
          sourceModel: logicalModel,
        }));
    return tuples.map((tuple, routeIndex) => ({ ...tuple, routeIndex }));
  }

  private resolveHedgedConcurrency(config: HedgedRoutingConfig): number {
    const jitter =
      config.max_parallel_jitter > 0 ? this.randomInt(0, config.max_parallel_jitter) : 0;
    const maxWithJitter = Math.min(30, config.max_parallel + jitter);
    const upper = Math.max(config.min_parallel, maxWithJitter);
    return this.randomInt(config.min_parallel, upper);
  }

  private collectHedgedCandidates({
    logicalModel,
    config,
    maxKeyCycles,
    extraHeaders,
    limit,
    principal,
    analysis,
  }: {
    logicalModel: string;
    config: HedgedRoutingConfig;
    maxKeyCycles: number | undefined;
    extraHeaders: Record<string, string> | undefined;
    limit: number;
    principal: Principal | undefined;
    analysis: RoutingRequestAnalysis;
  }): HedgedCandidateCollection {
    const collectedRouteTuples = this.collectHedgedRouteTuples(logicalModel, config, principal);
    const { eligible: routeTuples, skipped } = this.eligibleRouteTuples(
      collectedRouteTuples,
      analysis,
      { emitSkips: true },
    );
    const candidates: HedgedResolvedCandidate[] = [];
    let attemptNumber = 1;
    const collectionLimit = Math.max(limit * 4, limit + 4);
    const perRouteLimit = Math.max(1, Math.ceil(collectionLimit / Math.max(1, routeTuples.length)));

    for (const { routeConfig, isFallback, sourceModel, routeIndex } of routeTuples) {
      const modelConfig = this.getModelConfig(sourceModel);
      const tracker = this.createTrackerForRoute(routeConfig, modelConfig, maxKeyCycles, {
        principal,
        sessionKey: undefined,
        clientUserAgent: undefined,
      });
      const proxyProbe = this.createProxyTrackerForRoute(routeConfig, 1);
      if (this.shouldSkipRoute(routeConfig, tracker, proxyProbe)) continue;

      const keys = this.resolveHedgedKeys(routeConfig, tracker, perRouteLimit);
      if (keys.length === 0) continue;
      const proxyEntries = this.resolveHedgedProxyEntries(routeConfig, perRouteLimit);
      if (proxyEntries.length === 0) continue;

      let routeCandidateCount = 0;
      for (const resolved of keys) {
        for (const proxyEntry of proxyEntries) {
          const route = this.buildResolvedRoute(
            routeConfig,
            sourceModel,
            resolved.apiKey,
            resolved.envVar,
            modelConfig,
            {
              ...(proxyEntry !== undefined
                ? {
                    egressProxyUrl: proxyEntry.url,
                    egressProxyEnvVar: proxyEntry.envVar,
                  }
                : {}),
              ...(extraHeaders !== undefined ? { extraHeaders } : {}),
            },
          );
          candidates.push({
            route,
            routeConfig,
            resolved,
            tracker,
            proxyTracker:
              proxyEntry !== undefined
                ? this.createProxyTrackerForRoute(routeConfig, 1)
                : undefined,
            attempt: {
              route,
              attemptNumber,
              isFallbackRoute: isFallback,
            },
            routeIndex,
            weight: this.hedgedWeightForRoute(routeIndex, routeTuples.length, config),
          });
          attemptNumber += 1;
          routeCandidateCount += 1;
          if (routeCandidateCount >= perRouteLimit) break;
        }
        if (routeCandidateCount >= perRouteLimit) break;
      }
    }

    return {
      candidates: this.selectHedgedCandidates(candidates, limit),
      skipped,
    };
  }

  private resolveHedgedKeys(
    routeConfig: RouteConfig,
    tracker: KeyCycleTracker,
    limit: number,
  ): Array<{ apiKey: string; envVar: string }> {
    if (routeConfig.auth_mode === "public") {
      return [{ apiKey: "public", envVar: "(public)" }];
    }
    if (routeConfig.api_key_env !== undefined && routeConfig.api_key_env.length > 0) {
      const out: Array<{ apiKey: string; envVar: string }> = [];
      for (const envVar of routeConfig.api_key_env) {
        const value = process.env[envVar];
        if (value !== undefined && value.length > 0) {
          out.push({ apiKey: value, envVar });
        }
        if (out.length >= limit) break;
      }
      return out;
    }

    const out: Array<{ apiKey: string; envVar: string }> = [];
    while (!tracker.exhausted() && out.length < limit) {
      const key = tracker.getNextKey();
      if (key === undefined) break;
      out.push({ apiKey: key, envVar: "(auto)" });
    }
    return out;
  }

  private resolveHedgedProxyEntries(
    routeConfig: RouteConfig,
    limit: number,
  ): Array<{ url: string; envVar: string } | undefined> {
    const tracker = this.createProxyTrackerForRoute(routeConfig, 1);
    if (tracker === undefined || tracker.totalProxies === 0) return [undefined];
    if (tracker.allProxiesInCooldown()) return [];

    const out: Array<{ url: string; envVar: string }> = [];
    const max = Math.max(1, Math.min(limit, tracker.totalProxies));
    while (!tracker.exhausted() && out.length < max) {
      const entry = tracker.getNextProxy();
      if (entry === undefined) break;
      out.push(entry);
    }
    return out;
  }

  private hedgedWeightForRoute(
    routeIndex: number,
    routeCount: number,
    config: HedgedRoutingConfig,
  ): number {
    if (routeIndex === 0) return Math.max(0.01, config.primary_bias);
    const remaining = Math.max(0.01, 1 - config.primary_bias);
    return remaining / Math.max(1, routeCount - 1) / Math.max(1, routeIndex);
  }

  private selectHedgedCandidates(
    candidates: HedgedResolvedCandidate[],
    limit: number,
  ): HedgedResolvedCandidate[] {
    if (candidates.length <= limit) return candidates;
    const selected: HedgedResolvedCandidate[] = [];
    const firstPrimary = candidates.find((candidate) => candidate.routeIndex === 0);
    if (firstPrimary !== undefined) selected.push(firstPrimary);

    const seenRouteIndexes = new Set<number>();
    if (firstPrimary !== undefined) seenRouteIndexes.add(firstPrimary.routeIndex);
    for (const candidate of candidates) {
      if (selected.length >= limit) break;
      if (seenRouteIndexes.has(candidate.routeIndex)) continue;
      seenRouteIndexes.add(candidate.routeIndex);
      selected.push(candidate);
    }

    candidates
      .filter((candidate) => !selected.includes(candidate))
      .map((candidate) => ({
        candidate,
        score: -Math.log(Math.max(Number.MIN_VALUE, this.random())) / candidate.weight,
      }))
      .sort((a, b) => a.score - b.score)
      .slice(0, Math.max(0, limit - selected.length))
      .forEach((entry) => selected.push(entry.candidate));
    return selected;
  }

  private hedgedCandidatePoolLimit(
    logicalModel: string,
    config: HedgedRoutingConfig,
    maxParallel: number,
    principal: Principal | undefined,
    analysis: RoutingRequestAnalysis,
  ): number {
    const collectedRouteTuples = this.collectHedgedRouteTuples(logicalModel, config, principal);
    const routeCount = this.eligibleRouteTuples(collectedRouteTuples, analysis, {
      emitSkips: false,
    }).eligible.length;
    return Math.min(30, Math.max(maxParallel, routeCount));
  }

  private randomInt(min: number, max: number): number {
    const lower = Math.ceil(min);
    const upper = Math.floor(max);
    if (upper <= lower) return lower;
    return lower + Math.floor(this.random() * (upper - lower + 1));
  }

  private hedgedLaunchDelay(index: number, config: HedgedRoutingConfig): number {
    if (index === 0) return 0;
    const jitter = config.stagger_jitter_ms > 0 ? this.randomInt(0, config.stagger_jitter_ms) : 0;
    return index * (config.stagger_ms + jitter);
  }

  private recordHedgeProgress(fields: {
    hedgedRouting?: boolean;
    hedgeCandidateCount?: number;
    hedgeCancelledCount?: number;
    hedgeFailedCount?: number;
  }): void {
    const requestId = currentRequestId();
    if (requestId === undefined) return;
    recordRequestProgress({ requestId, ...fields });
  }

  private emitHedgedAttempt(candidate: HedgedResolvedCandidate): void {
    emit({
      type: "route.attempted",
      at: nowIso(),
      attempt: candidate.attempt.attemptNumber,
      provider: candidate.route.provider,
      model: candidate.route.model,
      wireProtocol: candidate.route.wireProtocol,
      isFallback: candidate.attempt.isFallbackRoute,
      keyHint: keyHintOf(candidate.resolved.apiKey),
      apiKeyEnvVar: candidate.resolved.envVar,
      ...(candidate.route.egressProxyEnvVar !== undefined
        ? { egressProxyEnvVar: candidate.route.egressProxyEnvVar }
        : {}),
      ...(candidate.route.egressProxyUrl !== undefined
        ? { egressProxyHint: proxyHintOf(candidate.route.egressProxyUrl) }
        : {}),
    });
    emit({
      type: "route.hedge.candidate_started",
      at: nowIso(),
      attempt: candidate.attempt.attemptNumber,
      provider: candidate.route.provider,
      model: candidate.route.model,
      routeIndex: candidate.routeIndex,
    });
    recordRouteProgress(candidate.route, candidate.attempt.attemptNumber);
  }

  private async delayedHedgedCallCandidate({
    candidate,
    requestData,
    targetProtocol,
    signal,
    validateResponse,
    controller,
    state,
    delayMs,
  }: {
    candidate: HedgedResolvedCandidate;
    requestData: Record<string, unknown>;
    targetProtocol: "openai" | "anthropic" | "responses" | "decisions";
    signal: AbortSignal | undefined;
    validateResponse: boolean | undefined;
    controller: AbortController;
    state: { settled: boolean };
    delayMs: number;
  }): Promise<HedgedOutcome> {
    if (delayMs > 0) await sleep(delayMs);
    if (state.settled) {
      emitHedgeCancelled(candidate, "not_started");
      return { type: "cancelled", candidate };
    }
    using _keySlot = this.acquireKeySlot(candidate.tracker, candidate.resolved);

    const onClientAbort = () => controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const startedAt = performance.now();
    this.emitHedgedAttempt(candidate);
    log.info("attempting hedged route", {
      attempt: candidate.attempt.attemptNumber,
      provider: candidate.route.provider,
      model: candidate.route.model,
      routeIndex: candidate.routeIndex,
      ...(candidate.route.egressProxyEnvVar !== undefined
        ? { egressProxy: candidate.route.egressProxyEnvVar }
        : {}),
    });

    try {
      const result = await execute({
        route: candidate.route,
        requestData,
        targetProtocol,
        ...(validateResponse !== undefined ? { validateResponse } : {}),
        signal: controller.signal,
      });
      return {
        type: "success",
        candidate,
        result,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      if (state.settled && isAbortLikeError(error)) {
        return { type: "cancelled", candidate };
      }
      return { type: "failed", candidate, error };
    } finally {
      if (signal !== undefined) signal.removeEventListener("abort", onClientAbort);
    }
  }

  private async callWithHedgedRouting(
    args: CallWithFallbackArgs,
    config: HedgedRoutingConfig,
  ): Promise<Record<string, unknown>> {
    const {
      logicalModel,
      requestData,
      targetProtocol,
      maxKeyCycles,
      signal,
      validateResponse,
      extraHeaders,
      principal,
    } = args;
    const maxParallel = this.resolveHedgedConcurrency(config);
    const resolvedPrincipal = principal ?? this.principal;
    const analysis = analyzeRequestForRouting(requestData);
    const collection = this.collectHedgedCandidates({
      logicalModel,
      config,
      maxKeyCycles,
      extraHeaders,
      limit: this.hedgedCandidatePoolLimit(
        logicalModel,
        config,
        maxParallel,
        resolvedPrincipal,
        analysis,
      ),
      principal: resolvedPrincipal,
      analysis,
    });
    const { candidates, skipped } = collection;

    if (candidates.length === 0) {
      throw this.noEligibleRoutesError(logicalModel, skipped, true);
    }

    emit({
      type: "route.hedge.started",
      at: nowIso(),
      candidates: candidates.length,
      maxParallel,
      stream: false,
    });
    this.recordHedgeProgress({
      hedgedRouting: true,
      hedgeCandidateCount: candidates.length,
      hedgeCancelledCount: 0,
      hedgeFailedCount: 0,
    });

    const state = { settled: false };
    const controllers = candidates.map(() => new AbortController());
    const errors: Array<Record<string, unknown>> = [];
    let failedCount = 0;
    let cancelledCount = 0;
    const pending = new Map<number, Promise<{ index: number; outcome: HedgedOutcome }>>();
    let nextCandidateIndex = 0;

    const launchNextCandidate = (delayMs: number): void => {
      if (state.settled || nextCandidateIndex >= candidates.length) return;
      const index = nextCandidateIndex;
      nextCandidateIndex += 1;
      const candidate = candidates[index]!;
      const promise = this.delayedHedgedCallCandidate({
        candidate,
        requestData,
        targetProtocol,
        signal,
        validateResponse,
        controller: controllers[index]!,
        state,
        delayMs,
      }).then((outcome) => ({ index, outcome }));
      pending.set(index, promise);
    };

    const initialCandidates = Math.min(maxParallel, candidates.length);
    for (let index = 0; index < initialCandidates; index += 1) {
      launchNextCandidate(this.hedgedLaunchDelay(index, config));
    }

    while (pending.size > 0) {
      const { index, outcome } = await Promise.race(pending.values());
      pending.delete(index);

      if (outcome.type === "cancelled") {
        cancelledCount += 1;
        this.recordHedgeProgress({ hedgeCancelledCount: cancelledCount });
        launchNextCandidate(0);
        continue;
      }

      if (outcome.type === "success") {
        state.settled = true;
        const cancelled = this.abortHedgedLosers(candidates, controllers, index);
        cancelledCount += cancelled;
        this.recordHedgeProgress({
          hedgeCancelledCount: cancelledCount,
          hedgeFailedCount: failedCount,
        });
        emit({
          type: "route.hedge.candidate_won",
          at: nowIso(),
          attempt: outcome.candidate.attempt.attemptNumber,
          provider: outcome.candidate.route.provider,
          model: outcome.candidate.route.model,
          latencyMs: outcome.latencyMs,
          cancelledCandidates: cancelledCount,
          failedCandidates: failedCount,
        });
        emit({
          type: "route.succeeded",
          at: nowIso(),
          attempt: outcome.candidate.attempt.attemptNumber,
          provider: outcome.candidate.route.provider,
          model: outcome.candidate.route.model,
          latencyMs: outcome.latencyMs,
        });
        this.notifyRouteSelected(
          args,
          outcome.candidate.route,
          outcome.candidate.routeConfig,
          outcome.candidate.attempt.isFallbackRoute,
        );
        return outcome.result;
      }

      failedCount += 1;
      this.recordHedgeProgress({ hedgeFailedCount: failedCount });
      emitHedgeFailed(outcome.candidate, outcome.error);
      const disposition = this.handleAttemptError(
        outcome.error,
        outcome.candidate.route,
        outcome.candidate.resolved,
        outcome.candidate.tracker,
        outcome.candidate.proxyTracker,
        outcome.candidate.attempt.attemptNumber,
        outcome.candidate.attempt.isFallbackRoute,
        errors,
      );
      if (signal?.aborted === true || disposition === "throw") {
        state.settled = true;
        this.abortHedgedLosers(candidates, controllers, index, "client_abort");
        throw outcome.error;
      }
      launchNextCandidate(0);
    }

    const attemptedCandidates = candidates.slice(0, nextCandidateIndex);

    throw new RoutingError(
      logicalModel,
      attemptedCandidates.map((candidate) => candidate.attempt),
      errors,
      this.formatRoutingErrorMessage(
        logicalModel,
        attemptedCandidates.map((candidate) => candidate.attempt),
        errors,
      ),
    );
  }

  private abortHedgedLosers(
    candidates: HedgedResolvedCandidate[],
    controllers: AbortController[],
    winnerIndex: number,
    reason: "winner_selected" | "client_abort" = "winner_selected",
  ): number {
    let cancelled = 0;
    candidates.forEach((candidate, index) => {
      if (index === winnerIndex) return;
      const controller = controllers[index];
      if (controller === undefined || controller.signal.aborted) return;
      controller.abort();
      cancelled += 1;
      emitHedgeCancelled(candidate, reason);
    });
    return cancelled;
  }

  private async runHedgedStreamCandidate({
    streamState,
    requestData,
    targetProtocol,
    signal,
    shared,
    queue,
    delayMs,
    minContentChars,
    ignoreReasoningForWinner,
  }: {
    streamState: HedgedStreamState;
    requestData: Record<string, unknown>;
    targetProtocol: "openai" | "anthropic" | "responses" | "decisions";
    signal: AbortSignal | undefined;
    shared: { winner: HedgedStreamState | undefined; settled: boolean };
    queue: AsyncQueue<HedgedStreamEvent>;
    delayMs: number;
    minContentChars: number;
    ignoreReasoningForWinner: boolean;
  }): Promise<void> {
    if (delayMs > 0) await sleep(delayMs);
    if (shared.settled) {
      emitHedgeCancelled(streamState.candidate, "not_started");
      queue.push({ type: "cancelled", state: streamState });
      return;
    }
    using _keySlot = this.acquireKeySlot(
      streamState.candidate.tracker,
      streamState.candidate.resolved,
    );

    const onClientAbort = () => streamState.controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) streamState.controller.abort();
      else signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const startedAt = performance.now();
    this.emitHedgedAttempt(streamState.candidate);
    log.info("attempting hedged streaming route", {
      attempt: streamState.candidate.attempt.attemptNumber,
      provider: streamState.candidate.route.provider,
      model: streamState.candidate.route.model,
      routeIndex: streamState.candidate.routeIndex,
      ...(streamState.candidate.route.egressProxyEnvVar !== undefined
        ? { egressProxy: streamState.candidate.route.egressProxyEnvVar }
        : {}),
    });

    try {
      for await (const chunk of executeStream({
        route: streamState.candidate.route,
        requestData,
        targetProtocol,
        signal: streamState.controller.signal,
      })) {
        if (shared.winner === streamState) {
          queue.push({ type: "chunk", state: streamState, chunk });
          continue;
        }
        if (shared.winner !== undefined) {
          continue;
        }
        // Pre-winner error frame inside a 200 stream: fail this candidate so
        // the hedge keeps racing / falls back instead of crowning an error.
        const inStreamError = streamErrorFromChunk(chunk, streamState.candidate.route.provider);
        if (inStreamError !== undefined) throw inStreamError;
        streamState.buffer.push(chunk);
        streamState.bufferedBytes += chunk.length;
        if (streamState.bufferedBytes > HEDGE_BUFFER_MAX_BYTES) {
          // Candidate buffered too much without meaningful content; it is not
          // viable as a winner and would otherwise grow memory unboundedly.
          // Push exactly one terminal event ("failed") and stop consuming;
          // the post-loop "done" push and the catch below both check
          // `dropped` so this state is never reported twice.
          streamState.dropped = true;
          streamState.controller.abort();
          queue.push({
            type: "failed",
            state: streamState,
            error: new ProviderAPIError(
              `${streamState.candidate.route.provider} stream buffered ${HEDGE_BUFFER_MAX_BYTES} bytes without meaningful content`,
              502,
              { provider: streamState.candidate.route.provider },
            ),
          });
          break;
        }
        if (
          isMeaningfulStreamChunk(chunk, streamProtocolOf(targetProtocol), minContentChars, {
            ignoreReasoning: ignoreReasoningForWinner,
          })
        ) {
          queue.push({
            type: "ready",
            state: streamState,
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      }
      if (!streamState.dropped) queue.push({ type: "done", state: streamState });
    } catch (error) {
      if (streamState.dropped) {
        // Terminal "failed" event already queued when the buffer cap tripped.
      } else if (shared.settled && isAbortLikeError(error)) {
        queue.push({ type: "cancelled", state: streamState });
      } else {
        queue.push({ type: "failed", state: streamState, error });
      }
    } finally {
      if (signal !== undefined) signal.removeEventListener("abort", onClientAbort);
    }
  }

  private async *streamWithHedgedRouting(
    args: CallWithFallbackArgs,
    config: HedgedRoutingConfig,
  ): AsyncGenerator<string, void, unknown> {
    const {
      logicalModel,
      requestData,
      targetProtocol,
      maxKeyCycles,
      signal,
      extraHeaders,
      principal,
    } = args;
    const maxParallel = this.resolveHedgedConcurrency(config);
    const resolvedPrincipal = principal ?? this.principal;
    const analysis = analyzeRequestForRouting(requestData);
    const collection = this.collectHedgedCandidates({
      logicalModel,
      config,
      maxKeyCycles,
      extraHeaders,
      limit: this.hedgedCandidatePoolLimit(
        logicalModel,
        config,
        maxParallel,
        resolvedPrincipal,
        analysis,
      ),
      principal: resolvedPrincipal,
      analysis,
    });
    const { candidates, skipped } = collection;

    if (candidates.length === 0) {
      throw this.noEligibleRoutesError(logicalModel, skipped, true);
    }

    emit({
      type: "route.hedge.started",
      at: nowIso(),
      candidates: candidates.length,
      maxParallel,
      stream: true,
    });
    this.recordHedgeProgress({
      hedgedRouting: true,
      hedgeCandidateCount: candidates.length,
      hedgeCancelledCount: 0,
      hedgeFailedCount: 0,
    });

    const queue = new AsyncQueue<HedgedStreamEvent>();
    const shared: { winner: HedgedStreamState | undefined; settled: boolean } = {
      winner: undefined,
      settled: false,
    };
    const states: HedgedStreamState[] = candidates.map((candidate) => ({
      candidate,
      controller: new AbortController(),
      buffer: [],
      emittedCount: 0,
      bufferedBytes: 0,
      dropped: false,
    }));
    let finishedStates = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let yieldedToClient = false;
    // For tool-call requests a reasoning-only stream must not win the hedge
    // (the model may never emit tool calls); for plain requests, reasoning
    // deltas are meaningful output and should select the winner.
    const ignoreReasoningForWinner = shouldIgnoreReasoningForStreamWinner(requestData);
    const errors: Array<Record<string, unknown>> = [];
    let nextStateIndex = 0;

    const launchNextStream = (delayMs: number): void => {
      if (shared.settled || nextStateIndex >= states.length) return;
      const streamState = states[nextStateIndex]!;
      nextStateIndex += 1;
      void this.runHedgedStreamCandidate({
        streamState,
        requestData,
        targetProtocol,
        signal,
        shared,
        queue,
        delayMs,
        minContentChars: config.stream_min_content_chars,
        ignoreReasoningForWinner,
      });
    };

    const initialStreams = Math.min(maxParallel, states.length);
    for (let index = 0; index < initialStreams; index += 1) {
      launchNextStream(this.hedgedLaunchDelay(index, config));
    }

    while (finishedStates < states.length) {
      const event = await queue.next();
      if (event.type === "cancelled") {
        finishedStates += 1;
        cancelledCount += 1;
        this.recordHedgeProgress({ hedgeCancelledCount: cancelledCount });
        launchNextStream(0);
        continue;
      }

      if (event.type === "failed") {
        finishedStates += 1;
        failedCount += 1;
        this.recordHedgeProgress({ hedgeFailedCount: failedCount });
        emitHedgeFailed(event.state.candidate, event.error);
        if (shared.winner === event.state && yieldedToClient) {
          throw event.error;
        }
        const disposition = this.handleAttemptError(
          event.error,
          event.state.candidate.route,
          event.state.candidate.resolved,
          event.state.candidate.tracker,
          event.state.candidate.proxyTracker,
          event.state.candidate.attempt.attemptNumber,
          event.state.candidate.attempt.isFallbackRoute,
          errors,
        );
        if (signal?.aborted === true || disposition === "throw") {
          shared.settled = true;
          cancelledCount += this.abortHedgedStreamLosers(states, event.state, "client_abort");
          this.recordHedgeProgress({ hedgeCancelledCount: cancelledCount });
          throw event.error;
        }
        launchNextStream(0);
        continue;
      }

      if (event.type === "ready" && shared.winner === undefined) {
        shared.winner = event.state;
        shared.settled = true;
        cancelledCount += this.abortHedgedStreamLosers(states, event.state);
        this.recordHedgeProgress({
          hedgeCancelledCount: cancelledCount,
          hedgeFailedCount: failedCount,
        });
        emit({
          type: "route.hedge.candidate_won",
          at: nowIso(),
          attempt: event.state.candidate.attempt.attemptNumber,
          provider: event.state.candidate.route.provider,
          model: event.state.candidate.route.model,
          latencyMs: event.latencyMs,
          cancelledCandidates: cancelledCount,
          failedCandidates: failedCount,
        });
        emit({
          type: "route.succeeded",
          at: nowIso(),
          attempt: event.state.candidate.attempt.attemptNumber,
          provider: event.state.candidate.route.provider,
          model: event.state.candidate.route.model,
          latencyMs: event.latencyMs,
        });
        this.notifyRouteSelected(
          args,
          event.state.candidate.route,
          event.state.candidate.routeConfig,
          event.state.candidate.attempt.isFallbackRoute,
        );
        while (event.state.emittedCount < event.state.buffer.length) {
          const chunk = event.state.buffer[event.state.emittedCount]!;
          event.state.emittedCount += 1;
          yieldedToClient = true;
          yield chunk;
        }
        continue;
      }

      if (event.type === "chunk") {
        if (shared.winner !== event.state) continue;
        yieldedToClient = true;
        yield event.chunk;
        continue;
      }

      if (event.type === "done") {
        finishedStates += 1;
        if (shared.winner === event.state) return;
        if (shared.winner === undefined && event.state.buffer.length > 0) {
          // A stream that finished without a meaningful chunk is unusable for
          // winner selection; treat it like an empty response and keep racing.
          const error = new ProviderAPIError(
            `${event.state.candidate.route.provider} stream ended before emitting meaningful content`,
            502,
            { provider: event.state.candidate.route.provider },
          );
          failedCount += 1;
          this.recordHedgeProgress({ hedgeFailedCount: failedCount });
          emitHedgeFailed(event.state.candidate, error);
          const disposition = this.handleAttemptError(
            error,
            event.state.candidate.route,
            event.state.candidate.resolved,
            event.state.candidate.tracker,
            event.state.candidate.proxyTracker,
            event.state.candidate.attempt.attemptNumber,
            event.state.candidate.attempt.isFallbackRoute,
            errors,
          );
          if (signal?.aborted === true || disposition === "throw") {
            shared.settled = true;
            cancelledCount += this.abortHedgedStreamLosers(states, event.state, "client_abort");
            this.recordHedgeProgress({ hedgeCancelledCount: cancelledCount });
            throw error;
          }
        }
        if (shared.winner === undefined) launchNextStream(0);
      }
    }

    const attemptedStates = states.slice(0, nextStateIndex);

    throw new RoutingError(
      logicalModel,
      attemptedStates.map((state) => state.candidate.attempt),
      errors,
      this.formatRoutingErrorMessage(
        logicalModel,
        attemptedStates.map((state) => state.candidate.attempt),
        errors,
      ),
    );
  }

  private abortHedgedStreamLosers(
    states: HedgedStreamState[],
    winner: HedgedStreamState,
    reason: "winner_selected" | "client_abort" = "winner_selected",
  ): number {
    let cancelled = 0;
    for (const state of states) {
      if (state === winner || state.controller.signal.aborted) continue;
      state.controller.abort();
      cancelled += 1;
      emitHedgeCancelled(state.candidate, reason);
    }
    return cancelled;
  }

  /**
   * Open the short-lived route circuit when a route is clearly unusable right
   * now: the upstream says the model is gone (410, or 404 from every key /
   * a route-level 404), or a streaming attempt hit the first-byte timeout.
   * Non-streaming timeouts only count when the route sets an explicit
   * `nonstream_timeout_seconds` (otherwise the timeout may be a long answer).
   */
  private maybeTripRouteBreaker(
    err: unknown,
    route: ResolvedRoute,
    errStatus: number | undefined,
    action: string,
    tracker: KeyCycleTracker,
    errors: Array<Record<string, unknown>>,
    streaming: boolean,
    outputSent = false,
    owner?: string,
    timeoutCapped = false,
  ): void {
    if (errStatus === 410) {
      tripRouteBreaker(
        route.provider,
        route.model,
        "upstream 410 (model gone)",
        ROUTE_BREAKER_GONE_SECONDS,
        Date.now(),
        owner,
      );
      return;
    }
    if (errStatus === 404) {
      const prior = errors.filter(
        (e) =>
          e["provider"] === route.provider &&
          e["model"] === route.model &&
          e["status_code"] === 404,
      ).length;
      if (
        action === "fallback_no_cooldown" ||
        prior + 1 >= Math.max(1, Math.min(tracker.totalKeys, 3))
      ) {
        tripRouteBreaker(
          route.provider,
          route.model,
          "upstream 404 (model not found)",
          ROUTE_BREAKER_GONE_SECONDS,
          Date.now(),
          owner,
        );
      }
      return;
    }
    if (
      isProviderTimeout(err) &&
      (streaming || route.nonstreamTimeoutSeconds !== undefined) &&
      // A stall in the middle of one long generation (output already reached the
      // client) says nothing about whether new requests can start.
      !(streaming && outputSent) &&
      // A retry whose timeout was cut to the remaining request budget did not
      // get the route's real first-token window: no evidence of a hung route.
      !timeoutCapped
    ) {
      tripRouteBreaker(
        route.provider,
        route.model,
        `no response within ${streaming ? route.timeoutSeconds : route.nonstreamTimeoutSeconds}s`,
        ROUTE_BREAKER_TIMEOUT_SECONDS,
        Date.now(),
        owner,
      );
    }
  }

  private handleAttemptError(
    err: unknown,
    route: ResolvedRoute,
    resolved: { apiKey: string; envVar: string },
    tracker: KeyCycleTracker,
    proxyTracker: ProxyCycleTracker | undefined,
    attemptNumber: number,
    _isFallback: boolean,
    errors: Array<Record<string, unknown>>,
    streaming = false,
    stall: AttemptErrorContext = { outputSent: false },
  ): "continue_proxy" | "continue_key" | "continue_route" | "throw" {
    const upstream = decisionsUpstreamErrorOf(err);
    if (upstream !== undefined) {
      this.lastDecisionsUpstreamError = {
        status: upstream.status,
        body: upstream.body ?? "",
        ...(upstream.contentType !== null ? { contentType: upstream.contentType } : {}),
      };
    }
    const actionInfo = resolveErrorAction(route.provider, err);
    const action = actionInfo.action;
    const errStatus = extractStatusCode(err);
    this.maybeTripRouteBreaker(
      err,
      route,
      errStatus,
      action,
      tracker,
      errors,
      streaming,
      stall.outputSent,
      stall.breakerOwner,
      stall.timeoutCapped === true,
    );
    // A half-open probe that failed without re-opening the breaker gives its
    // slot back so the next request can probe (no-op otherwise).
    releaseRouteProbe(route.provider, route.model, stall.breakerOwner);
    const preOutputTimeout = isProviderTimeout(err) && !stall.outputSent;
    if (isProviderTimeout(err)) {
      const phase = timeoutStallPhase(err) ?? (stall.outputSent ? "mid_stream" : "first_token");
      log.warn("upstream stall timeout", {
        stall_phase: phase,
        output_sent: stall.outputSent,
        request_id: currentRequestId(),
        ttft_ms: stall.ttftMs !== undefined ? Math.round(stall.ttftMs) : null,
        provider: route.provider,
        model: route.model,
        attempt: attemptNumber,
        streaming,
        circuit_opened: streaming && !stall.outputSent && stall.timeoutCapped !== true,
        timeout_capped: stall.timeoutCapped === true,
      });
    }
    const errMessage = err instanceof Error ? err.message : String(err);
    const errType = err instanceof Error ? err.name : "Unknown";
    // Preserve the provider's machine-readable code (e.g. Prism
    // `prism_session_expired`) so a single-route failure can surface a
    // specific, actionable client error instead of a generic wrapper.
    const contextOverflow = isContextLengthError(err);
    const errCode = contextOverflow ? "context_length_exceeded" : extractErrorCode(err);
    const errorInfo = {
      attempt: attemptNumber,
      provider: route.provider,
      model: route.model,
      error: errMessage,
      error_type: contextOverflow ? "invalid_request_error" : errType,
      ...(contextOverflow
        ? { status_code: 400 }
        : errStatus !== undefined
          ? { status_code: errStatus }
          : {}),
      ...(errCode !== undefined ? { error_code: errCode } : {}),
      ...(errStatus === 429 ? retryAfterField(err) : {}),
    };
    if (isTransientRouteError(err)) markTransient(errorInfo);
    if (preOutputTimeout) TIMEOUT_ERROR_RECORDS.add(errorInfo);

    // A key that never produced a first token sits out a while so the next
    // attempt (this request's bounded retry, or the next request) uses another
    // key instead of the one that just stalled. Capped retries are exempt.
    if (
      preOutputTimeout &&
      stall.timeoutCapped !== true &&
      TIMEOUT_KEY_COOLDOWN_SECONDS > 0 &&
      !usesPublicAuth(resolved.apiKey) &&
      resolved.envVar === "(auto)"
    ) {
      tracker.markFailed(resolved.apiKey, {
        action: "model_key_failure",
        cooldownSeconds: TIMEOUT_KEY_COOLDOWN_SECONDS,
      });
      emit({
        type: "key.cooldown",
        at: nowIso(),
        provider: route.provider,
        model: route.model,
        action: "model_key_failure",
        cooldownSeconds: TIMEOUT_KEY_COOLDOWN_SECONDS,
      });
    }

    if (action === "fallback_no_cooldown") {
      log.info("route failed (no cooldown)", {
        ...requestIdField(),
        attempt: attemptNumber,
        msg: formatErrorForLog(err, route.provider, route.model, resolved.apiKey),
      });
      emit({
        type: "route.failed",
        at: nowIso(),
        attempt: attemptNumber,
        provider: route.provider,
        model: route.model,
        ...(errStatus !== undefined ? { status: errStatus } : {}),
        errorType: errType,
        message: errMessage,
        willFallback: true,
      });
      errors.push(errorInfo);
      return "continue_route";
    }

    if (
      route.egressProxyUrl !== undefined &&
      proxyTracker !== undefined &&
      (errStatus === 429 || shouldCooldownProxyForError(err))
    ) {
      const cooldown = resolveRetryAfterSeconds(err, route.provider);
      proxyTracker.markFailed(route.egressProxyUrl, {
        ...(cooldown !== undefined ? { cooldownSeconds: cooldown } : {}),
      });
      emit({
        type: "proxy.cooldown",
        at: nowIso(),
        provider: route.provider,
        model: route.model,
        ...(route.egressProxyEnvVar !== undefined
          ? { egressProxyEnvVar: route.egressProxyEnvVar }
          : {}),
        egressProxyHint: proxyHintOf(route.egressProxyUrl),
        ...(cooldown !== undefined ? { cooldownSeconds: cooldown } : {}),
      });
      if (!proxyTracker.exhausted()) return "continue_proxy";
    }

    if (usesPublicAuth(resolved.apiKey) && errStatus === 429) {
      if (proxyTracker !== undefined && !proxyTracker.exhausted()) {
        return "continue_proxy";
      }
    } else if (this.isConcurrencyLoad429(err, errStatus, resolved, tracker)) {
      markTransient(errorInfo);
      log.warn("upstream 429 at key concurrency cap; treating as load", {
        request_id: currentRequestId() ?? null,
        provider: route.provider,
        model: route.model,
        keyHint: keyHintOf(resolved.apiKey),
        activeRequests: tracker.activeRequests(resolved.apiKey),
        maxConcurrentPerKey: tracker.maxConcurrentPerKey,
        cooldownSeconds: KEY_CONCURRENCY_429_COOLDOWN_SECONDS,
      });
      if (KEY_CONCURRENCY_429_COOLDOWN_SECONDS > 0) {
        tracker.markFailed(resolved.apiKey, {
          action: "model_key_failure",
          cooldownSeconds: KEY_CONCURRENCY_429_COOLDOWN_SECONDS,
        });
        emit({
          type: "key.cooldown",
          at: nowIso(),
          provider: route.provider,
          model: route.model,
          action: "concurrency_limit",
          cooldownSeconds: KEY_CONCURRENCY_429_COOLDOWN_SECONDS,
        });
      }
    } else {
      tracker.markFailed(resolved.apiKey, {
        action,
        ...(actionInfo.cooldownSeconds !== undefined
          ? { cooldownSeconds: actionInfo.cooldownSeconds }
          : {}),
      });
      emit({
        type: "key.cooldown",
        at: nowIso(),
        provider: route.provider,
        model: route.model,
        action,
        ...(actionInfo.cooldownSeconds !== undefined
          ? { cooldownSeconds: actionInfo.cooldownSeconds }
          : {}),
      });
    }

    if (isFallbackWorthy(err)) {
      log.warn("route failed (will fallback)", {
        ...requestIdField(),
        attempt: attemptNumber,
        msg: formatErrorForLog(err, route.provider, route.model, resolved.apiKey),
      });
      emit({
        type: "route.failed",
        at: nowIso(),
        attempt: attemptNumber,
        provider: route.provider,
        model: route.model,
        ...(errStatus !== undefined ? { status: errStatus } : {}),
        errorType: errType,
        message: errMessage,
        willFallback: true,
      });
      errors.push(errorInfo);
      // 4xx client errors (except 429) are not fixed by rotating egress
      // proxies — doing so hung OpenCode FreeTierError 403s for ~90s on dead
      // proxies. Only rotate proxies for transport/5xx and rate-limit cases.
      const proxyRotatable = errStatus === undefined || errStatus === 429 || errStatus >= 500;
      if (
        proxyRotatable &&
        proxyTracker !== undefined &&
        proxyTracker.totalProxies > 0 &&
        !proxyTracker.exhausted() &&
        actionInfo.stopKeyRotation !== true
      ) {
        return "continue_proxy";
      }
      if (actionInfo.stopKeyRotation === true) {
        return "continue_route";
      }
      return "continue_key";
    }

    log.error("route failed (non-recoverable)", {
      ...requestIdField(),
      attempt: attemptNumber,
      msg: formatErrorForLog(err, route.provider, route.model, resolved.apiKey),
    });
    emit({
      type: "route.failed",
      at: nowIso(),
      attempt: attemptNumber,
      provider: route.provider,
      model: route.model,
      ...(errStatus !== undefined ? { status: errStatus } : {}),
      errorType: errType,
      message: errMessage,
      willFallback: false,
    });
    return "throw";
  }

  /**
   * When a request carries images but no route of the chosen logical model
   * accepts them, describe the images via a vision-capable model and swap the
   * image parts for their descriptions so the original model can still answer.
   */
  private async withImageDescriptions(args: CallWithFallbackArgs): Promise<CallWithFallbackArgs> {
    if (args.skipImageDescription === true) return args;
    const principal = args.principal ?? this.principal;
    const analysis = analyzeRequestForRouting(args.requestData);
    if (!analysis.hasMultimodalContent) return args;
    const routeTuples = this.collectRouteConfigs(args.logicalModel, principal);
    if (routeTuples.length === 0) return args;
    const { eligible, skipped } = this.eligibleRouteTuples(routeTuples, analysis, {
      emitSkips: false,
    });
    if (eligible.length > 0) return args;
    if (!skipped.some((skip) => skip.reason === "multimodal_unsupported")) return args;
    const visionModel = resolveVisionModel(principal, new Set([args.logicalModel]));
    if (visionModel === undefined) {
      log.info("no vision-capable model available to describe images", {
        logicalModel: args.logicalModel,
      });
      return args;
    }
    try {
      const result = await describeRequestImages({
        requestData: args.requestData,
        visionModel,
        cacheScope: principal?.id ?? "anonymous",
        callModel: async (requestData) =>
          await this.callWithFallback({
            logicalModel: visionModel,
            requestData,
            targetProtocol: "openai",
            signal: args.signal,
            principal,
            validateResponse: false,
            skipImageDescription: true,
          }),
      });
      if (result === undefined) return args;
      log.info("routed image request through vision descriptions", {
        logicalModel: args.logicalModel,
        visionModel,
        imageCount: result.imageCount,
        cacheHits: result.cacheHits,
      });
      emit({
        type: "route.images_described",
        at: nowIso(),
        visionModel,
        imageCount: result.imageCount,
        cacheHits: result.cacheHits,
        sourceLogicalModel: args.logicalModel,
      });
      return { ...args, requestData: result.requestData, skipImageDescription: true };
    } catch (err) {
      log.warn("image description fallback failed", {
        logicalModel: args.logicalModel,
        visionModel,
        error: String(err),
      });
      return args;
    }
  }

  async callWithFallback(args: CallWithFallbackArgs): Promise<Record<string, unknown>> {
    args = await this.withImageDescriptions(args);
    if (args.clientHeaders === undefined && this.clientHeaders !== undefined) {
      args = { ...args, clientHeaders: this.clientHeaders };
    }
    const {
      logicalModel,
      requestData,
      targetProtocol,
      maxKeyCycles,
      signal,
      validateResponse,
      extraHeaders,
      principal,
    } = args;
    const hedgedConfig = this.hedgedConfigFor(logicalModel);
    if (hedgedConfig !== undefined) {
      return this.callWithHedgedRouting(args, hedgedConfig);
    }
    const collectedRouteTuples = this.filterClientGatedRoutes(
      this.collectRouteConfigs(logicalModel, principal ?? this.principal),
      args,
    );
    if (collectedRouteTuples.length === 0) {
      throw new RoutingError(
        logicalModel,
        [],
        [{ error: "No routes available", error_type: "NoRoutesError" }],
        `No routes available for logical model '${logicalModel}'`,
      );
    }
    const analysis = analyzeRequestForRouting(requestData);
    const poolScope = this.poolScopeFor(args);
    const { eligible: routeTuples, skipped } = this.eligibleRouteTuples(
      collectedRouteTuples,
      analysis,
    );
    if (routeTuples.length === 0) {
      throw this.noEligibleRoutesError(logicalModel, skipped, false);
    }

    const allAttempts: Attempt[] = [];
    const errors: Array<Record<string, unknown>> = [];
    let attemptNumber = 1;

    // The circuit breaker is honoured for every route, including the only one:
    // an open circuit fails fast (503 + Retry-After) instead of hammering a
    // hung upstream; a half-open circuit admits a single recovery probe.
    const breakerOwner = randomUUID();
    const retryHint = new RetryAfterHint();
    const recoveryMsFor = (rc: RouteConfig): number =>
      this.routeRecoveryMs(rc, routeTuples, maxKeyCycles, poolScope);
    let overloadState: OverloadRetryState = freshOverloadState(-1);
    let passErrorStart = 0;
    outer: for (
      let routeIndex = 0;
      routeIndex < routeTuples.length;
      routeIndex = await nextRouteIndexAfterPass(
        routeTuples[routeIndex]?.routeConfig,
        routeIndex,
        errors,
        passErrorStart,
        overloadState,
        signal,
        this.random,
        recoveryMsFor,
        retryHint,
      ),
        passErrorStart = errors.length
    ) {
      throwIfAborted(signal);
      const { routeConfig, isFallback, sourceModel } = routeTuples[routeIndex]!;
      if (overloadState.routeIndex !== routeIndex) {
        overloadState = freshOverloadState(routeIndex);
      }
      if (isPaidRoute(routeConfig) && sawContextLengthError(errors)) {
        // A real upstream context-length error never escalates to a paid route.
        errors.push(paidContextExclusion(attemptNumber, routeConfig));
        continue;
      }
      const rlState: RateLimitRetryState = { retries: 0, startMs: Date.now() };
      const modelConfig = this.getModelConfig(sourceModel);
      const tracker = this.createTrackerForRoute(routeConfig, modelConfig, maxKeyCycles, poolScope);
      const routeProxyTracker = this.createProxyTrackerForRoute(routeConfig, undefined);

      if (
        !this.admitRouteOrRecord(
          routeConfig,
          modelConfig,
          breakerOwner,
          attemptNumber,
          errors,
          retryHint,
        )
      ) {
        continue;
      }
      if (
        this.recordRouteSkip(
          routeConfig,
          tracker,
          routeProxyTracker,
          breakerOwner,
          attemptNumber,
          errors,
          retryHint,
        )
      ) {
        continue;
      }

      // Public and explicitly keyed routes resolve independently of the provider pool.
      while (
        routeConfig.auth_mode === "public" ||
        routeConfig.api_key_env?.length ||
        !tracker.exhausted()
      ) {
        const resolved = this.resolveApiKeyForRoute(routeConfig, tracker);
        if (resolved === undefined) {
          if (
            await this.waitForKeySlot(
              routeConfig,
              tracker,
              overloadState,
              signal,
              attemptNumber,
              errors,
            )
          ) {
            continue;
          }
          break;
        }
        using _keySlot = this.acquireKeySlot(tracker, resolved);

        // Fresh tracker per key so every key retries the full proxy pool.
        // Proxy cooldown state is shared globally, so proxies cooled down by
        // a previous key stay skipped.
        const proxyTracker =
          routeProxyTracker !== undefined
            ? this.createProxyTrackerForRoute(routeConfig, undefined)
            : undefined;

        let directAttemptDone = false;
        proxyLoop: while (true) {
          let proxyEntry: { url: string; envVar: string } | undefined;
          if (proxyTracker !== undefined && proxyTracker.totalProxies > 0) {
            proxyEntry = proxyTracker.getNextProxy();
            if (proxyEntry === undefined) break;
          } else {
            if (directAttemptDone) break;
            directAttemptDone = true;
          }

          const route = this.buildResolvedRoute(
            routeConfig,
            sourceModel,
            resolved.apiKey,
            resolved.envVar,
            modelConfig,
            {
              ...(proxyEntry !== undefined
                ? {
                    egressProxyUrl: proxyEntry.url,
                    egressProxyEnvVar: proxyEntry.envVar,
                  }
                : {}),
              ...(extraHeaders !== undefined ? { extraHeaders } : {}),
              ...(args.clientHeaders !== undefined ? { clientHeaders: args.clientHeaders } : {}),
              ...(poolScope.sessionKey !== undefined ? { sessionKey: poolScope.sessionKey } : {}),
            },
          );

          throwIfAborted(signal);
          const attemptBudget = attemptBudgetFor(routeConfig, overloadState);
          if (!attemptBudget.ok) {
            this.recordBudgetExhausted(
              routeConfig,
              attemptNumber,
              errors,
              attemptBudget.remainingMs,
            );
            continue outer;
          }
          const timeoutCapped = capRouteTimeouts(route, attemptBudget.capSeconds);
          overloadState.attempts += 1;
          const errCtx: AttemptErrorContext = { outputSent: false, breakerOwner, timeoutCapped };

          const attempt: Attempt = {
            route,
            attemptNumber,
            isFallbackRoute: isFallback,
          };
          allAttempts.push(attempt);

          log.info("attempting route", {
            ...requestIdField(),
            attempt: attemptNumber,
            timeoutSeconds: route.timeoutSeconds,
            ...(timeoutCapped ? { timeoutCapped: true } : {}),
            provider: route.provider,
            model: route.model,
            isFallback,
            ...(proxyEntry !== undefined ? { egressProxy: proxyEntry.envVar } : {}),
          });
          emit({
            type: "route.attempted",
            at: nowIso(),
            attempt: attemptNumber,
            provider: route.provider,
            model: route.model,
            wireProtocol: route.wireProtocol,
            isFallback,
            keyHint: keyHintOf(resolved.apiKey),
            apiKeyEnvVar: resolved.envVar,
            ...(proxyEntry !== undefined
              ? {
                  egressProxyEnvVar: proxyEntry.envVar,
                  egressProxyHint: proxyHintOf(proxyEntry.url),
                }
              : {}),
          });
          recordRouteProgress(route, attemptNumber);

          const routeStartMs = performance.now();
          try {
            const result = await execute({
              route,
              requestData,
              targetProtocol,
              ...(validateResponse !== undefined ? { validateResponse } : {}),
              ...(signal !== undefined ? { signal } : {}),
            });
            closeRouteBreaker(route.provider, route.model);
            this.notifyRouteSelected(args, route, routeConfig, isFallback);
            log.info("route succeeded", {
              ...requestIdField(),
              attempt: attemptNumber,
              provider: route.provider,
              model: route.model,
            });
            emit({
              type: "route.succeeded",
              at: nowIso(),
              attempt: attemptNumber,
              provider: route.provider,
              model: route.model,
              latencyMs: Math.round(performance.now() - routeStartMs),
            });
            return result;
          } catch (err) {
            if (await waitForRateLimitRetry(routeConfig, err, rlState, signal)) {
              directAttemptDone = false;
              attemptNumber += 1;
              continue proxyLoop;
            }
            if (signal?.aborted === true) {
              releaseRouteProbe(route.provider, route.model, breakerOwner);
              throw err;
            }
            const actionInfo = resolveErrorAction(route.provider, err);
            if (actionInfo.action === "auto_fix_tool_responses") {
              if (targetProtocol === "responses") throw err;
              log.info("attempting auto-fix for missing tool responses", {
                provider: route.provider,
                model: route.model,
              });
              emit({
                type: "autofix.applied",
                at: nowIso(),
                protocol: targetProtocol === "decisions" ? "openai" : targetProtocol,
                provider: route.provider,
                model: route.model,
              });
              const fixed =
                targetProtocol === "anthropic"
                  ? fixMissingToolResultsAnthropic(requestData)
                  : fixMissingToolResponsesOpenAI(requestData);
              const fixStartMs = performance.now();
              try {
                const result = await execute({
                  route,
                  requestData: fixed,
                  targetProtocol,
                  ...(validateResponse !== undefined ? { validateResponse } : {}),
                  ...(signal !== undefined ? { signal } : {}),
                });
                emit({
                  type: "route.succeeded",
                  at: nowIso(),
                  attempt: attemptNumber,
                  provider: route.provider,
                  model: route.model,
                  latencyMs: Math.round(performance.now() - fixStartMs),
                });
                this.notifyRouteSelected(args, route, routeConfig, isFallback);
                return result;
              } catch (retryErr) {
                if (signal?.aborted) throw retryErr;
                const disposition = this.handleAttemptError(
                  retryErr,
                  route,
                  resolved,
                  tracker,
                  proxyTracker,
                  attemptNumber,
                  isFallback,
                  errors,
                  false,
                  errCtx,
                );
                attemptNumber += 1;
                if (disposition === "continue_proxy") continue proxyLoop;
                if (disposition === "continue_key") break proxyLoop;
                if (disposition === "continue_route") continue outer;
                throw retryErr;
              }
            }

            const disposition = this.handleAttemptError(
              err,
              route,
              resolved,
              tracker,
              proxyTracker,
              attemptNumber,
              isFallback,
              errors,
              false,
              errCtx,
            );
            attemptNumber += 1;
            if (disposition === "continue_proxy") continue proxyLoop;
            if (disposition === "continue_key") break proxyLoop;
            if (disposition === "continue_route") continue outer;
            throw err;
          }
        }

        // Public auth uses a single synthetic key; once the proxy pool is exhausted, advance route.
        if (routeConfig.auth_mode === "public") {
          break;
        }

        if (routeConfig.api_key_env !== undefined) break;
      }
    }

    const message = this.formatRoutingErrorMessage(logicalModel, allAttempts, errors);
    log.error("all routes failed", {
      ...requestIdField(),
      logicalModel,
      attempts: allAttempts.length,
      ...(retryHint.seconds !== undefined ? { retryAfterSeconds: retryHint.seconds } : {}),
    });
    const routingError = new RoutingError(logicalModel, allAttempts, errors, message);
    if (retryHint.seconds !== undefined) routingError.retryAfterSeconds = retryHint.seconds;
    if (targetProtocol === "decisions" && this.lastDecisionsUpstreamError !== undefined) {
      routingError.upstreamHttpError = this.lastDecisionsUpstreamError;
    }
    throw routingError;
  }

  async *streamWithFallback(args: CallWithFallbackArgs): AsyncGenerator<string, void, unknown> {
    args = await this.withImageDescriptions(args);
    if (args.clientHeaders === undefined && this.clientHeaders !== undefined) {
      args = { ...args, clientHeaders: this.clientHeaders };
    }
    const {
      logicalModel,
      requestData,
      targetProtocol,
      maxKeyCycles,
      signal,
      extraHeaders,
      principal,
    } = args;
    const hedgedConfig = this.hedgedConfigFor(logicalModel);
    if (hedgedConfig !== undefined) {
      yield* this.streamWithHedgedRouting(args, hedgedConfig);
      return;
    }
    const collectedRouteTuples = this.filterClientGatedRoutes(
      this.collectRouteConfigs(logicalModel, principal ?? this.principal),
      args,
    );
    if (collectedRouteTuples.length === 0) {
      throw new RoutingError(
        logicalModel,
        [],
        [{ error: "No routes available", error_type: "NoRoutesError" }],
        `No routes available for logical model '${logicalModel}'`,
      );
    }
    const analysis = analyzeRequestForRouting(requestData);
    const poolScope = this.poolScopeFor(args);
    const { eligible: routeTuples, skipped } = this.eligibleRouteTuples(
      collectedRouteTuples,
      analysis,
    );
    if (routeTuples.length === 0) {
      throw this.noEligibleRoutesError(logicalModel, skipped, false);
    }

    const allAttempts: Attempt[] = [];
    const errors: Array<Record<string, unknown>> = [];
    let attemptNumber = 1;
    const allowEmptyPassthrough = routeTuples.length === 1;

    // The circuit breaker is honoured for every route, including the only one:
    // an open circuit fails fast (503 + Retry-After) instead of hammering a
    // hung upstream; a half-open circuit admits a single recovery probe.
    const breakerOwner = randomUUID();
    const retryHint = new RetryAfterHint();
    const recoveryMsFor = (rc: RouteConfig): number =>
      this.routeRecoveryMs(rc, routeTuples, maxKeyCycles, poolScope);
    let overloadState: OverloadRetryState = freshOverloadState(-1);
    let passErrorStart = 0;
    outer: for (
      let routeIndex = 0;
      routeIndex < routeTuples.length;
      routeIndex = await nextRouteIndexAfterPass(
        routeTuples[routeIndex]?.routeConfig,
        routeIndex,
        errors,
        passErrorStart,
        overloadState,
        signal,
        this.random,
        recoveryMsFor,
        retryHint,
      ),
        passErrorStart = errors.length
    ) {
      throwIfAborted(signal);
      const { routeConfig, isFallback, sourceModel } = routeTuples[routeIndex]!;
      if (overloadState.routeIndex !== routeIndex) {
        overloadState = freshOverloadState(routeIndex);
      }
      if (isPaidRoute(routeConfig) && sawContextLengthError(errors)) {
        // A real upstream context-length error never escalates to a paid route.
        errors.push(paidContextExclusion(attemptNumber, routeConfig));
        continue;
      }
      const rlState: RateLimitRetryState = { retries: 0, startMs: Date.now() };
      const modelConfig = this.getModelConfig(sourceModel);
      const tracker = this.createTrackerForRoute(routeConfig, modelConfig, maxKeyCycles, poolScope);
      const routeProxyTracker = this.createProxyTrackerForRoute(routeConfig, undefined);

      if (
        !this.admitRouteOrRecord(
          routeConfig,
          modelConfig,
          breakerOwner,
          attemptNumber,
          errors,
          retryHint,
        )
      ) {
        continue;
      }
      if (
        this.recordRouteSkip(
          routeConfig,
          tracker,
          routeProxyTracker,
          breakerOwner,
          attemptNumber,
          errors,
          retryHint,
        )
      ) {
        continue;
      }

      // Public and explicitly keyed routes resolve independently of the provider pool.
      while (
        routeConfig.auth_mode === "public" ||
        routeConfig.api_key_env?.length ||
        !tracker.exhausted()
      ) {
        const resolved = this.resolveApiKeyForRoute(routeConfig, tracker);
        if (resolved === undefined) {
          if (
            await this.waitForKeySlot(
              routeConfig,
              tracker,
              overloadState,
              signal,
              attemptNumber,
              errors,
            )
          ) {
            continue;
          }
          break;
        }
        using _keySlot = this.acquireKeySlot(tracker, resolved);

        // Fresh tracker per key so every key retries the full proxy pool.
        // Proxy cooldown state is shared globally, so proxies cooled down by
        // a previous key stay skipped.
        const proxyTracker =
          routeProxyTracker !== undefined
            ? this.createProxyTrackerForRoute(routeConfig, undefined)
            : undefined;

        let directAttemptDone = false;
        proxyLoop: while (true) {
          let proxyEntry: { url: string; envVar: string } | undefined;
          if (proxyTracker !== undefined && proxyTracker.totalProxies > 0) {
            proxyEntry = proxyTracker.getNextProxy();
            if (proxyEntry === undefined) break;
          } else {
            if (directAttemptDone) break;
            directAttemptDone = true;
          }

          const route = this.buildResolvedRoute(
            routeConfig,
            sourceModel,
            resolved.apiKey,
            resolved.envVar,
            modelConfig,
            {
              ...(proxyEntry !== undefined
                ? {
                    egressProxyUrl: proxyEntry.url,
                    egressProxyEnvVar: proxyEntry.envVar,
                  }
                : {}),
              ...(extraHeaders !== undefined ? { extraHeaders } : {}),
              ...(args.clientHeaders !== undefined ? { clientHeaders: args.clientHeaders } : {}),
              ...(poolScope.sessionKey !== undefined ? { sessionKey: poolScope.sessionKey } : {}),
            },
          );

          throwIfAborted(signal);
          const attemptBudget = attemptBudgetFor(routeConfig, overloadState);
          if (!attemptBudget.ok) {
            this.recordBudgetExhausted(
              routeConfig,
              attemptNumber,
              errors,
              attemptBudget.remainingMs,
            );
            continue outer;
          }
          const timeoutCapped = capRouteTimeouts(route, attemptBudget.capSeconds);
          overloadState.attempts += 1;
          const errCtx: AttemptErrorContext = { outputSent: false, breakerOwner, timeoutCapped };

          const attempt: Attempt = {
            route,
            attemptNumber,
            isFallbackRoute: isFallback,
          };
          allAttempts.push(attempt);

          log.info("attempting streaming route", {
            ...requestIdField(),
            attempt: attemptNumber,
            timeoutSeconds: route.timeoutSeconds,
            ...(timeoutCapped ? { timeoutCapped: true } : {}),
            provider: route.provider,
            model: route.model,
            isFallback,
            ...(proxyEntry !== undefined ? { egressProxy: proxyEntry.envVar } : {}),
          });
          emit({
            type: "route.attempted",
            at: nowIso(),
            attempt: attemptNumber,
            provider: route.provider,
            model: route.model,
            wireProtocol: route.wireProtocol,
            isFallback,
            keyHint: keyHintOf(resolved.apiKey),
            apiKeyEnvVar: resolved.envVar,
            ...(proxyEntry !== undefined
              ? {
                  egressProxyEnvVar: proxyEntry.envVar,
                  egressProxyHint: proxyHintOf(proxyEntry.url),
                }
              : {}),
          });
          recordRouteProgress(route, attemptNumber);

          const streamStartMs = performance.now();
          let rlYielded = false;
          let ttftMs: number | undefined;
          try {
            const stream = executeStream({
              route,
              requestData,
              targetProtocol,
              ...(signal !== undefined ? { signal } : {}),
            });
            for await (const chunk of requireMeaningfulStream(
              stream,
              route,
              requestData,
              streamProtocolOf(targetProtocol),
              { allowEmptyPassthrough },
            )) {
              if (!rlYielded) {
                ttftMs = performance.now() - streamStartMs;
                closeRouteBreaker(route.provider, route.model);
                this.notifyRouteSelected(args, route, routeConfig, isFallback);
              }
              rlYielded = true;
              yield chunk;
            }
            emit({
              type: "route.succeeded",
              at: nowIso(),
              attempt: attemptNumber,
              provider: route.provider,
              model: route.model,
              latencyMs: Math.round(performance.now() - streamStartMs),
            });
            return;
          } catch (err) {
            if (rlYielded) {
              // Output already reached the client: retrying (another key or
              // route) would duplicate it. Book-keep the failure, then end the
              // stream with an error event.
              if (signal?.aborted !== true) {
                this.handleAttemptError(
                  err,
                  route,
                  resolved,
                  tracker,
                  proxyTracker,
                  attemptNumber,
                  isFallback,
                  errors,
                  true,
                  { ...errCtx, outputSent: true, ...(ttftMs !== undefined ? { ttftMs } : {}) },
                );
              }
              throw new MidStreamRouteError(err);
            }
            if (await waitForRateLimitRetry(routeConfig, err, rlState, signal)) {
              directAttemptDone = false;
              attemptNumber += 1;
              continue proxyLoop;
            }
            if (signal?.aborted === true) {
              releaseRouteProbe(route.provider, route.model, breakerOwner);
              throw err;
            }
            const actionInfo = resolveErrorAction(route.provider, err);
            if (actionInfo.action === "auto_fix_tool_responses") {
              if (targetProtocol === "responses") throw err;
              const fixed =
                targetProtocol === "anthropic"
                  ? fixMissingToolResultsAnthropic(requestData)
                  : fixMissingToolResponsesOpenAI(requestData);
              let fixYielded = false;
              try {
                const retryStream = executeStream({
                  route,
                  requestData: fixed,
                  targetProtocol,
                  ...(signal !== undefined ? { signal } : {}),
                });
                for await (const chunk of requireMeaningfulStream(
                  retryStream,
                  route,
                  fixed,
                  streamProtocolOf(targetProtocol),
                  { allowEmptyPassthrough },
                )) {
                  if (!fixYielded) {
                    fixYielded = true;
                    this.notifyRouteSelected(args, route, routeConfig, isFallback);
                  }
                  yield chunk;
                }
                emit({
                  type: "route.succeeded",
                  at: nowIso(),
                  attempt: attemptNumber,
                  provider: route.provider,
                  model: route.model,
                  latencyMs: Math.round(performance.now() - streamStartMs),
                });
                return;
              } catch (retryErr) {
                if (signal?.aborted) throw retryErr;
                const disposition = this.handleAttemptError(
                  retryErr,
                  route,
                  resolved,
                  tracker,
                  proxyTracker,
                  attemptNumber,
                  isFallback,
                  errors,
                  true,
                  { ...errCtx, outputSent: fixYielded },
                );
                if (fixYielded) throw new MidStreamRouteError(retryErr);
                attemptNumber += 1;
                if (disposition === "continue_proxy") continue proxyLoop;
                if (disposition === "continue_key") break proxyLoop;
                if (disposition === "continue_route") continue outer;
                throw retryErr;
              }
            }

            const disposition = this.handleAttemptError(
              err,
              route,
              resolved,
              tracker,
              proxyTracker,
              attemptNumber,
              isFallback,
              errors,
              true,
              { ...errCtx, outputSent: false, ...(ttftMs !== undefined ? { ttftMs } : {}) },
            );
            attemptNumber += 1;
            if (disposition === "continue_proxy") continue proxyLoop;
            if (disposition === "continue_key") break proxyLoop;
            if (disposition === "continue_route") continue outer;
            throw err;
          }
        }

        if (routeConfig.auth_mode === "public") {
          break;
        }

        if (routeConfig.api_key_env !== undefined) break;
      }
    }

    log.error("all routes failed", {
      ...requestIdField(),
      logicalModel,
      attempts: allAttempts.length,
      streaming: true,
      ...(retryHint.seconds !== undefined ? { retryAfterSeconds: retryHint.seconds } : {}),
    });
    const streamRoutingError = new RoutingError(
      logicalModel,
      allAttempts,
      errors,
      this.formatRoutingErrorMessage(logicalModel, allAttempts, errors),
    );
    if (retryHint.seconds !== undefined) streamRoutingError.retryAfterSeconds = retryHint.seconds;
    throw streamRoutingError;
  }

  private formatRoutingErrorMessage(
    logicalModel: string,
    attempts: Attempt[],
    errors: Array<Record<string, unknown>>,
  ): string {
    const parts: string[] = [`All routes failed for logical model '${logicalModel}'`];
    if (attempts.length === 0) {
      parts.push("No routes were available to try.");
      return parts.join("\n");
    }
    parts.push(`Attempted ${attempts.length} route(s):`);
    const byAttempt = new Map<number, Record<string, unknown>>();
    for (const err of errors) {
      const n = err["attempt"];
      if (typeof n === "number") byAttempt.set(n, err);
    }
    // Overload retries can run dozens of attempts; keep the message readable.
    const MAX_LISTED = 12;
    if (attempts.length > MAX_LISTED) {
      parts.push(`  ... ${attempts.length - MAX_LISTED} earlier attempt(s) omitted ...`);
    }
    for (const attempt of attempts.slice(-MAX_LISTED)) {
      const err = byAttempt.get(attempt.attemptNumber) ?? {};
      const msg = typeof err["error"] === "string" ? err["error"] : "Unknown error";
      const type = typeof err["error_type"] === "string" ? err["error_type"] : "Unknown";
      const truncated = msg.length > 80 ? `${msg.slice(0, 80)}...` : msg;
      const marker = attempt.isFallbackRoute ? " [FALLBACK]" : "";
      parts.push(
        `  ${attempt.attemptNumber}. ${attempt.route.provider}/${attempt.route.model} (${attempt.route.wireProtocol})${marker} - FAILED (${type}: ${truncated})`,
      );
    }
    return parts.join("\n");
  }
}

/** `retry_after_seconds` of a 429 route failure (provider error, possibly wrapped in RouteExecutionError). */
function retryAfterField(err: unknown): { retry_after_seconds?: number } {
  let e: unknown = err;
  for (let i = 0; i < 3 && e !== undefined && !(e instanceof ProviderAPIError); i++) {
    e = (e as { originalError?: unknown } | null)?.originalError;
  }
  if (!(e instanceof ProviderAPIError)) return {};
  const ra = e.retryAfterSeconds;
  return typeof ra === "number" && Number.isFinite(ra) && ra > 0
    ? { retry_after_seconds: Math.ceil(ra) }
    : {};
}
