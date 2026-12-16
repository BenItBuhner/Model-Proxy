import { providerConfigLoader } from "../config/provider-loader.ts";
import { matchEnvKeys } from "../providers/env-matcher.ts";

/**
 * Free-tier caps from the Gemini API rate-limit docs (per key, because this
 * proxy pools independent keys/projects). Paid tiers are higher; these are the
 * conservative ceilings that keep the free pool from colliding.
 *
 * - gemini-live-1: 5 concurrent sessions, 5 RPM, 20 RPD
 * - gemini-live-duplex-1: 1 concurrent session, 5 RPM, 5 RPD
 *
 * RPD resets at midnight Pacific time, matching the Gemini API.
 */
export const LIVE_MODELS = ["gemini-live-1", "gemini-live-duplex-1"] as const;
export type LiveModelId = (typeof LIVE_MODELS)[number];

export interface LiveQuotaLimits {
  concurrent: number;
  rpm: number;
  rpd: number;
}

export const LIVE_QUOTA_LIMITS: Record<LiveModelId, LiveQuotaLimits> = {
  "gemini-live-1": { concurrent: 5, rpm: 5, rpd: 20 },
  "gemini-live-duplex-1": { concurrent: 1, rpm: 5, rpd: 5 },
};

const DEFAULT_KEY_PATTERNS = ["GEMINI_API_KEY", "GEMINI_API_KEY_{INDEX}"];

let keySourceForTests: (() => GeminiKeyMaterial[]) | undefined;

export interface GeminiKeyMaterial {
  envVar: string;
  key: string;
}

export type ExhaustKind = "rpm" | "rpd" | "concurrency";

interface UsageBucket {
  /** Request timestamps inside the rolling minute. */
  requests: number[];
  /** Pacific calendar day (`YYYY-MM-DD`) the daily counter belongs to. */
  day: string;
  dayCount: number;
  /** Creates that have reserved a slot but do not have a session id yet. */
  inflight: number;
  rpmBlockedUntil: number;
  concurrencyBlockedUntil: number;
  /** When set, the key is treated as out of daily quota until the day rolls. */
  rpdBlockedDay: string | undefined;
}

export interface ReservedSlot {
  model: LiveModelId;
  envVar: string;
  key: string;
}

let clock: () => number = () => Date.now();
const usage = new Map<string, UsageBucket>();
const cursor: Record<LiveModelId, number> = {
  "gemini-live-1": 0,
  "gemini-live-duplex-1": 0,
};
const limitOverrides = new Map<LiveModelId, LiveQuotaLimits>();
let activeCount: (model: LiveModelId, envVar: string) => number = () => 0;

export function setLiveClockForTests(fn: (() => number) | undefined): void {
  clock = fn ?? (() => Date.now());
}

export function setLiveQuotaForTests(
  model: LiveModelId,
  limits: LiveQuotaLimits | undefined,
): void {
  if (limits === undefined) limitOverrides.delete(model);
  else limitOverrides.set(model, limits);
}

/** Session store registers this so reservations see real leases. */
export function setLiveActiveCount(fn: (model: LiveModelId, envVar: string) => number): void {
  activeCount = fn;
}

export function liveNow(): number {
  return clock();
}

export function liveQuotaLimits(model: LiveModelId): LiveQuotaLimits {
  return limitOverrides.get(model) ?? LIVE_QUOTA_LIMITS[model];
}

export function isLiveModelId(value: string): value is LiveModelId {
  return value === "gemini-live-1" || value === "gemini-live-duplex-1";
}

/** Accept `gemini-live-1`, `models/gemini-live-1`, and publisher resource names. */
export function normalizeLiveModel(raw: unknown): LiveModelId | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const short =
    trimmed
      .split("/")
      .filter((part) => part.length > 0)
      .pop() ?? trimmed;
  return isLiveModelId(short) ? short : undefined;
}

export function pacificDay(nowMs: number = liveNow()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

/** Tests pin the pool so other suites' GEMINI_API_KEY_* env vars cannot leak in. */
export function setGeminiKeySourceForTests(source: (() => GeminiKeyMaterial[]) | undefined): void {
  keySourceForTests = source;
}

export function listGeminiKeys(): GeminiKeyMaterial[] {
  if (keySourceForTests !== undefined) return keySourceForTests();
  let patterns = DEFAULT_KEY_PATTERNS;
  try {
    const configured = providerConfigLoader.loadProvider("gemini").api_keys.env_var_patterns;
    if (configured.length > 0) patterns = configured;
  } catch {
    // Packaged defaults cover GEMINI_API_KEY and GEMINI_API_KEY_1..N.
  }
  const seen = new Set<string>();
  const keys: GeminiKeyMaterial[] = [];
  for (const match of matchEnvKeys(patterns, "gemini", process.env)) {
    const value = process.env[match.envVar];
    if (value === undefined || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    keys.push({ envVar: match.envVar, key: value });
  }
  return keys;
}

function bucketKey(model: LiveModelId, envVar: string): string {
  return `${model}\0${envVar}`;
}

function bucket(model: LiveModelId, envVar: string): UsageBucket {
  const id = bucketKey(model, envVar);
  const today = pacificDay();
  const existing = usage.get(id);
  if (existing === undefined) {
    const fresh: UsageBucket = {
      requests: [],
      day: today,
      dayCount: 0,
      inflight: 0,
      rpmBlockedUntil: 0,
      concurrencyBlockedUntil: 0,
      rpdBlockedDay: undefined,
    };
    usage.set(id, fresh);
    return fresh;
  }
  if (existing.day !== today) {
    existing.day = today;
    existing.dayCount = 0;
    existing.rpdBlockedDay = undefined;
  }
  const cutoff = liveNow() - 60_000;
  if (existing.requests.length > 0 && existing.requests[0]! < cutoff) {
    existing.requests = existing.requests.filter((ts) => ts >= cutoff);
  }
  return existing;
}

function leaseCount(model: LiveModelId, envVar: string, row: UsageBucket): number {
  return activeCount(model, envVar) + row.inflight;
}

function slotFree(model: LiveModelId, envVar: string): boolean {
  const limits = liveQuotaLimits(model);
  const row = bucket(model, envVar);
  const now = liveNow();
  if (now < row.rpmBlockedUntil) return false;
  if (now < row.concurrencyBlockedUntil) return false;
  if (row.rpdBlockedDay === row.day) return false;
  if (row.requests.length >= limits.rpm) return false;
  if (row.dayCount >= limits.rpd) return false;
  if (leaseCount(model, envVar, row) >= limits.concurrent) return false;
  return true;
}

/**
 * Reserve one create against the next key that still has concurrency, RPM, and
 * RPD left. The reservation counts toward RPM/RPD immediately so parallel
 * creates cannot share a last slot.
 */
export function reserveLiveSlot(model: LiveModelId): ReservedSlot | "no_keys" | "exhausted" {
  const keys = listGeminiKeys();
  if (keys.length === 0) return "no_keys";
  const start = cursor[model] % keys.length;
  for (let offset = 0; offset < keys.length; offset++) {
    const index = (start + offset) % keys.length;
    const candidate = keys[index];
    if (candidate === undefined) continue;
    if (!slotFree(model, candidate.envVar)) continue;
    const row = bucket(model, candidate.envVar);
    row.requests.push(liveNow());
    row.dayCount += 1;
    row.inflight += 1;
    cursor[model] = (index + 1) % keys.length;
    return { model, envVar: candidate.envVar, key: candidate.key };
  }
  return "exhausted";
}

function popRequest(row: UsageBucket): void {
  const cutoff = liveNow() - 60_000;
  for (let i = row.requests.length - 1; i >= 0; i--) {
    if (row.requests[i]! >= cutoff) {
      row.requests.splice(i, 1);
      return;
    }
  }
}

/** Upstream rejected the create before it counted, or the client never sent it. */
export function refundLiveSlot(slot: ReservedSlot): void {
  const row = bucket(slot.model, slot.envVar);
  row.inflight = Math.max(0, row.inflight - 1);
  popRequest(row);
  row.dayCount = Math.max(0, row.dayCount - 1);
}

/** The request reached upstream (or is now a real session) so the quota sticks. */
export function commitLiveSlot(slot: ReservedSlot): void {
  const row = bucket(slot.model, slot.envVar);
  row.inflight = Math.max(0, row.inflight - 1);
}

/**
 * Upstream reported quota / concurrency exhaustion. Keep the RPM/RPD count and
 * stop handing the key out until the window (or Retry-After) passes.
 */
export function exhaustLiveSlot(
  slot: ReservedSlot,
  kind: ExhaustKind,
  retryAfterMs?: number,
): void {
  const row = bucket(slot.model, slot.envVar);
  row.inflight = Math.max(0, row.inflight - 1);
  const now = liveNow();
  const retry = retryAfterMs !== undefined && retryAfterMs > 0 ? retryAfterMs : undefined;
  if (kind === "concurrency") {
    row.concurrencyBlockedUntil = now + (retry ?? 30_000);
    return;
  }
  if (kind === "rpd") {
    row.rpdBlockedDay = row.day;
    row.dayCount = Math.max(row.dayCount, liveQuotaLimits(slot.model).rpd);
    return;
  }
  row.rpmBlockedUntil = now + (retry ?? 60_000);
}

export function classifyQuotaFailure(status: number, body: string): ExhaustKind | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const text = body.toLowerCase();
  const quotaish =
    status === 429 ||
    /resource_exhausted|quota|rate_limit|rate limit|too_many_requests|too many requests|concurrent/.test(
      text,
    );
  if (!quotaish) return undefined;
  if (/concurrent|too many sessions|session limit|active sessions|session_limit/.test(text)) {
    return "concurrency";
  }
  if (/per day|daily quota|requests per day|\brpd\b/.test(text)) return "rpd";
  return "rpm";
}

export function classifyQuotaEvent(message: unknown): ExhaustKind | undefined {
  if (message === null || typeof message !== "object") return undefined;
  const text = JSON.stringify(message).toLowerCase();
  if (
    !/resource_exhausted|quota|rate_limit|rate limit|too_many_requests|too many requests|concurrent|"code":429|code": 429/.test(
      text,
    )
  ) {
    return undefined;
  }
  if (/concurrent|too many sessions|session limit|active sessions/.test(text)) return "concurrency";
  if (/per day|daily quota|requests per day|\brpd\b/.test(text)) return "rpd";
  return "rpm";
}

export function resetLiveQuotaForTests(): void {
  usage.clear();
  cursor["gemini-live-1"] = 0;
  cursor["gemini-live-duplex-1"] = 0;
  limitOverrides.clear();
  clock = () => Date.now();
  keySourceForTests = undefined;
}
