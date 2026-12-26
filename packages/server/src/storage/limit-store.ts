import { parsePositiveInt } from "../shared/utils.ts";
import type { RequestLogRecord } from "../observability/ring-buffer.ts";
import type { Principal } from "./identity-store.ts";
import { readSignupSettings } from "./identity-store.ts";
import { getOperationalDb } from "./operational-db.ts";

export interface UserLimits {
  requestsPerMinute: number | undefined;
  requestsPerDay: number | undefined;
  tokensPerDay: number | undefined;
  costUsdPerDay: number | undefined;
  concurrentRequests: number | undefined;
}

export interface LimitDecision {
  allowed: boolean;
  reason?: string;
  limitType?: string;
}

interface LimitRow {
  requests_per_minute: number | null;
  requests_per_day: number | null;
  tokens_per_day: number | null;
  cost_usd_per_day: number | null;
  concurrent_requests: number | null;
}

export function getUserLimits(userId: string): UserLimits {
  const row = getOperationalDb()
    .query("SELECT * FROM user_limits WHERE user_id = $user_id")
    .get({ $user_id: userId }) as LimitRow | null;
  if (row !== null) return limitsFromRow(row);
  return limitsFromObject(readSignupSettings().defaultLimits);
}

export function setUserLimits(userId: string, limits: UserLimits): UserLimits {
  const now = new Date().toISOString();
  getOperationalDb()
    .query(
      `INSERT INTO user_limits (
        user_id, requests_per_minute, requests_per_day, tokens_per_day,
        cost_usd_per_day, concurrent_requests, updated_at
      ) VALUES (
        $user_id, $requests_per_minute, $requests_per_day, $tokens_per_day,
        $cost_usd_per_day, $concurrent_requests, $updated_at
      )
      ON CONFLICT(user_id) DO UPDATE SET
        requests_per_minute = excluded.requests_per_minute,
        requests_per_day = excluded.requests_per_day,
        tokens_per_day = excluded.tokens_per_day,
        cost_usd_per_day = excluded.cost_usd_per_day,
        concurrent_requests = excluded.concurrent_requests,
        updated_at = excluded.updated_at`,
    )
    .run({
      $user_id: userId,
      $requests_per_minute: limits.requestsPerMinute ?? null,
      $requests_per_day: limits.requestsPerDay ?? null,
      $tokens_per_day: limits.tokensPerDay ?? null,
      $cost_usd_per_day: limits.costUsdPerDay ?? null,
      $concurrent_requests: limits.concurrentRequests ?? null,
      $updated_at: now,
    });
  return getUserLimits(userId);
}

// A reservation begins at reserveRequest and ends when request-log finalizes the
// same request. Keyed reservations make duplicate finalization harmless.
// Reservations older than STALE_RESERVATION_MS are pruned so a leaked slot can
// never block a user forever; request-log uses the same threshold for inflight
// records.
export const STALE_RESERVATION_MS =
  parsePositiveInt(process.env.REQUEST_LOG_STALE_RUNNING_MS) ?? 30 * 60 * 1000;

interface Reservation {
  userId: string;
  startedAtEpochMs: number;
}

const activeReservations = new Map<string, Reservation>();
const committedUsage = new Set<string>();
const MAX_COMMITTED_USAGE_IDS = 10_000;

/**
 * Reserve a concurrency slot (and count the request against rate limits) for
 * `requestId`. Owner/bypass principals are tracked for display but never
 * limited. Callers must pair a successful reservation with releaseRequest or
 * request-log finalization.
 */
export function reserveRequest(
  p: Principal | undefined,
  estimatedTokens: number,
  requestId: string,
): LimitDecision {
  if (p === undefined || p.userId === undefined) return { allowed: true };
  const userId = p.userId;
  const key = reservationKey(userId, requestId);
  if (activeReservations.has(key)) return { allowed: true };
  if (p.ownerBypass || p.isOwner) {
    activeReservations.set(key, { userId, startedAtEpochMs: Date.now() });
    return { allowed: true };
  }

  const limits = getUserLimits(userId);
  const now = new Date();
  const minute = bucketStart(now, "minute");
  const day = bucketStart(now, "day");
  const estimated = Number.isFinite(estimatedTokens) ? Math.max(0, estimatedTokens) : 0;
  const db = getOperationalDb();
  // Check-and-increment runs inside one transaction so concurrent requests
  // cannot race past the configured limits.
  const decision = db.transaction((): LimitDecision => {
    if (
      limits.concurrentRequests !== undefined &&
      activeRequestCountForUser(userId) >= limits.concurrentRequests
    ) {
      return {
        allowed: false,
        reason: "Concurrent-request limit exceeded.",
        limitType: "concurrent_requests",
      };
    }
    const minuteCount = getBucketCount(userId, "minute", minute, "request_count");
    if (limits.requestsPerMinute !== undefined && minuteCount >= limits.requestsPerMinute) {
      return {
        allowed: false,
        reason: "Request-per-minute limit exceeded.",
        limitType: "requests_per_minute",
      };
    }
    const dayCount = getBucketCount(userId, "day", day, "request_count");
    if (limits.requestsPerDay !== undefined && dayCount >= limits.requestsPerDay) {
      return {
        allowed: false,
        reason: "Request-per-day limit exceeded.",
        limitType: "requests_per_day",
      };
    }
    const dayTokens = getBucketCount(userId, "day", day, "token_count");
    if (
      limits.tokensPerDay !== undefined &&
      (dayTokens >= limits.tokensPerDay || dayTokens + estimated > limits.tokensPerDay)
    ) {
      return {
        allowed: false,
        reason: "Token-per-day limit exceeded.",
        limitType: "tokens_per_day",
      };
    }
    const dayCost = getBucketCount(userId, "day", day, "cost_usd");
    if (limits.costUsdPerDay !== undefined && dayCost >= limits.costUsdPerDay) {
      return {
        allowed: false,
        reason: "Cost-per-day limit exceeded.",
        limitType: "cost_usd_per_day",
      };
    }
    incrementBucket(userId, "minute", minute, { requests: 1 });
    incrementBucket(userId, "day", day, { requests: 1 });
    return { allowed: true };
  });
  const result = decision();
  if (result.allowed) activeReservations.set(key, { userId, startedAtEpochMs: Date.now() });
  return result;
}

/** Release a concurrency reservation. Finalization is idempotent per request. */
export function releaseRequest(userId: string, requestId: string): boolean {
  return activeReservations.delete(reservationKey(userId, requestId));
}

export function commitRequestUsage(record: RequestLogRecord): void {
  if (record.userId === undefined) return;
  const userId = record.userId;
  releaseRequest(userId, record.requestId);
  if (record.ownerBypass === true) return;

  const usageKey = reservationKey(userId, record.requestId);
  if (committedUsage.has(usageKey)) return;
  committedUsage.add(usageKey);
  if (committedUsage.size > MAX_COMMITTED_USAGE_IDS) {
    const oldest = committedUsage.values().next().value;
    if (oldest !== undefined) committedUsage.delete(oldest);
  }

  const totalTokens = record.totalTokens ?? 0;
  const userCostUsd = record.userCostUsd ?? 0;
  if (totalTokens <= 0 && userCostUsd <= 0) return;
  incrementBucket(
    userId,
    "day",
    bucketStart(new Date(record.completedAt ?? record.timestamp), "day"),
    {
      tokens: totalTokens,
      costUsd: userCostUsd,
    },
  );
}

/** Clear process-local reservation/finalization state between isolated tests. */
export function resetLimitStoreForTests(): void {
  activeReservations.clear();
  committedUsage.clear();
}

/**
 * Number of in-flight requests holding a slot for `userId`. Single source of
 * truth for both concurrency enforcement and the admin display; stale
 * reservations are pruned first.
 */
export function activeRequestCountForUser(userId: string): number {
  pruneStaleReservations();
  let count = 0;
  for (const reservation of activeReservations.values()) {
    if (reservation.userId === userId) count += 1;
  }
  return count;
}

function pruneStaleReservations(): void {
  const cutoff = Date.now() - STALE_RESERVATION_MS;
  for (const [key, reservation] of activeReservations) {
    if (reservation.startedAtEpochMs <= cutoff) activeReservations.delete(key);
  }
}

function reservationKey(userId: string, requestId: string): string {
  return `${userId}\0${requestId}`;
}

function incrementBucket(
  userId: string,
  bucketType: "minute" | "day",
  bucket: string,
  values: { requests?: number; tokens?: number; costUsd?: number },
): void {
  const now = new Date().toISOString();
  getOperationalDb()
    .query(
      `INSERT INTO usage_buckets (
        user_id, bucket_type, bucket_start, request_count, token_count, cost_usd, updated_at
      ) VALUES (
        $user_id, $bucket_type, $bucket_start, $request_count, $token_count, $cost_usd, $updated_at
      )
      ON CONFLICT(user_id, bucket_type, bucket_start) DO UPDATE SET
        request_count = request_count + excluded.request_count,
        token_count = token_count + excluded.token_count,
        cost_usd = cost_usd + excluded.cost_usd,
        updated_at = excluded.updated_at`,
    )
    .run({
      $user_id: userId,
      $bucket_type: bucketType,
      $bucket_start: bucket,
      $request_count: values.requests ?? 0,
      $token_count: values.tokens ?? 0,
      $cost_usd: values.costUsd ?? 0,
      $updated_at: now,
    });
}

function getBucketCount(
  userId: string,
  bucketType: "minute" | "day",
  bucket: string,
  column: "request_count" | "token_count" | "cost_usd",
): number {
  const row = getOperationalDb()
    .query(
      `SELECT ${column} AS value FROM usage_buckets WHERE user_id = $user_id AND bucket_type = $bucket_type AND bucket_start = $bucket_start`,
    )
    .get({ $user_id: userId, $bucket_type: bucketType, $bucket_start: bucket }) as {
    value: number;
  } | null;
  return row?.value ?? 0;
}

function bucketStart(date: Date, bucket: "minute" | "day"): string {
  const iso = date.toISOString();
  return bucket === "minute" ? `${iso.slice(0, 16)}:00.000Z` : `${iso.slice(0, 10)}T00:00:00.000Z`;
}

function limitsFromRow(row: LimitRow): UserLimits {
  return {
    requestsPerMinute: row.requests_per_minute ?? undefined,
    requestsPerDay: row.requests_per_day ?? undefined,
    tokensPerDay: row.tokens_per_day ?? undefined,
    costUsdPerDay: row.cost_usd_per_day ?? undefined,
    concurrentRequests: row.concurrent_requests ?? undefined,
  };
}

function limitsFromObject(input: Record<string, unknown>): UserLimits {
  return {
    requestsPerMinute: numberField(input["requests_per_minute"]),
    requestsPerDay: numberField(input["requests_per_day"]),
    tokensPerDay: numberField(input["tokens_per_day"]),
    costUsdPerDay: numberField(input["cost_usd_per_day"]),
    concurrentRequests: numberField(input["concurrent_requests"]),
  };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
