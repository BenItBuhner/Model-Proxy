import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { RequestLogRecord } from "../src/observability/ring-buffer.ts";
import { createUser, type Principal, type StoredUser } from "../src/storage/identity-store.ts";
import {
  activeRequestCountForUser as adminActiveRequestCountForUser,
  recordRequestFinish,
  reserveAndRecordRequestStart,
  resetRequestLogForTests,
} from "../src/server/request-log.ts";
import {
  activeRequestCountForUser,
  commitRequestUsage,
  releaseRequest,
  reserveRequest,
  STALE_RESERVATION_MS,
  resetLimitStoreForTests,
  setUserLimits,
  type UserLimits,
} from "../src/storage/limit-store.ts";
import { closeOperationalDbForTests, getOperationalDb } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "mp-limit-store-"));
let user: StoredUser;
let principal: Principal;

const unlimited: UserLimits = {
  requestsPerMinute: undefined,
  requestsPerDay: undefined,
  tokensPerDay: undefined,
  costUsdPerDay: undefined,
  concurrentRequests: undefined,
};

beforeEach(() => {
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  setStorageRootForTests(root);
  resetLimitStoreForTests();
  user = createUser({ email: "quota@example.com", password: "correct-horse" });
  principal = {
    id: user.id,
    userId: user.id,
    apiKeyId: undefined,
    email: user.email,
    role: "user",
    isOwner: false,
    scopes: ["inference"],
    authMethod: "api-key",
    ownerBypass: false,
    completionLoggingEnabled: false,
  };
});

afterEach(() => {
  resetRequestLogForTests();
  resetLimitStoreForTests();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
});

afterAll(() => {
  rmWithRetry(root, { recursive: true, force: true });
});

describe("usage limits", () => {
  test("concurrent requests are reserved and released exactly once", () => {
    setUserLimits(user.id, { ...unlimited, concurrentRequests: 1 });

    expect(reserveRequest(principal, 0, "concurrent-1").allowed).toBe(true);
    const blocked = reserveRequest(principal, 0, "concurrent-2");
    expect(blocked).toMatchObject({ allowed: false, limitType: "concurrent_requests" });

    // Re-reserving the same request is idempotent, not another active request.
    expect(reserveRequest(principal, 0, "concurrent-1").allowed).toBe(true);
    const record = usageRecord("concurrent-1", user.id);
    commitRequestUsage(record);
    commitRequestUsage(record);

    expect(reserveRequest(principal, 0, "concurrent-3").allowed).toBe(true);
  });

  test("stale reservations are pruned so a leaked slot cannot block forever", () => {
    setUserLimits(user.id, { ...unlimited, concurrentRequests: 1 });
    const start = Date.now();
    try {
      setSystemTime(new Date(start));
      expect(reserveRequest(principal, 0, "leaked")).toMatchObject({ allowed: true });
      expect(activeRequestCountForUser(user.id)).toBe(1);
      expect(reserveRequest(principal, 0, "blocked").allowed).toBe(false);

      setSystemTime(new Date(start + STALE_RESERVATION_MS + 1));
      expect(activeRequestCountForUser(user.id)).toBe(0);
      expect(reserveRequest(principal, 0, "after-prune").allowed).toBe(true);
    } finally {
      setSystemTime();
    }
  });

  test("releaseRequest only frees the named reservation", () => {
    setUserLimits(user.id, { ...unlimited, concurrentRequests: 2 });
    expect(reserveRequest(principal, 0, "a").allowed).toBe(true);
    expect(reserveRequest(principal, 0, "b").allowed).toBe(true);
    expect(releaseRequest(user.id, "missing")).toBe(false);
    expect(releaseRequest(user.id, "a")).toBe(true);
    expect(releaseRequest(user.id, "a")).toBe(false);
    expect(activeRequestCountForUser(user.id)).toBe(1);
  });

  test("a failed request-start releases its reservation (no slot leak)", () => {
    setUserLimits(user.id, { ...unlimited, concurrentRequests: 1 });
    const throwingEntry = {
      requestId: "start-throws",
      method: "POST",
      requestedModel: "m",
      isStreaming: false,
      enforceMode: false,
      userId: user.id,
      get endpoint(): string {
        throw new Error("boom");
      },
    };
    expect(() => reserveAndRecordRequestStart(principal, throwingEntry)).toThrow("boom");
    expect(activeRequestCountForUser(user.id)).toBe(0);

    const decision = reserveAndRecordRequestStart(principal, {
      requestId: "start-ok",
      endpoint: "/v1/chat/completions",
      method: "POST",
      requestedModel: "m",
      isStreaming: false,
      enforceMode: false,
      userId: user.id,
    });
    expect(decision.allowed).toBe(true);
    expect(adminActiveRequestCountForUser(user.id)).toBe(1);
    expect(
      reserveAndRecordRequestStart(principal, {
        requestId: "start-blocked",
        endpoint: "/v1/chat/completions",
        method: "POST",
        requestedModel: "m",
        isStreaming: false,
        enforceMode: false,
        userId: user.id,
      }),
    ).toMatchObject({ allowed: false, limitType: "concurrent_requests" });
    recordRequestFinish({ requestId: "start-ok", responseStatus: 200, responseTimeMs: 1 });
    expect(adminActiveRequestCountForUser(user.id)).toBe(0);
  });

  test("an estimate exactly at the token limit is allowed, but no request is allowed at a used-up limit", () => {
    setUserLimits(user.id, { ...unlimited, tokensPerDay: 10 });

    expect(reserveRequest(principal, 11, "token-too-large")).toMatchObject({
      allowed: false,
      limitType: "tokens_per_day",
    });
    expect(reserveRequest(principal, 10, "token-exact").allowed).toBe(true);
    commitRequestUsage(usageRecord("token-exact", user.id, { totalTokens: 10 }));

    expect(reserveRequest(principal, 0, "token-after-limit")).toMatchObject({
      allowed: false,
      limitType: "tokens_per_day",
    });
  });

  test("daily cost is committed and blocks new requests at the configured boundary", () => {
    setUserLimits(user.id, { ...unlimited, costUsdPerDay: 0.5 });

    expect(reserveRequest(principal, 0, "cost-1").allowed).toBe(true);
    commitRequestUsage(usageRecord("cost-1", user.id, { userCostUsd: 0.25 }));
    expect(reserveRequest(principal, 0, "cost-2").allowed).toBe(true);
    commitRequestUsage(usageRecord("cost-2", user.id, { userCostUsd: 0.25 }));

    expect(reserveRequest(principal, 0, "cost-3")).toMatchObject({
      allowed: false,
      limitType: "cost_usd_per_day",
    });
  });

  test("duplicate finalization cannot double-count tokens or cost", () => {
    expect(reserveRequest(principal, 0, "duplicate-commit").allowed).toBe(true);
    const record = usageRecord("duplicate-commit", user.id, {
      totalTokens: 7,
      userCostUsd: 0.125,
    });
    commitRequestUsage(record);
    commitRequestUsage(record);

    const row = getOperationalDb()
      .query(
        `SELECT request_count, token_count, cost_usd FROM usage_buckets
       WHERE user_id = $user_id AND bucket_type = 'day'`,
      )
      .get({ $user_id: user.id }) as {
      request_count: number;
      token_count: number;
      cost_usd: number;
    };
    expect(row.request_count).toBe(1);
    expect(row.token_count).toBe(7);
    expect(row.cost_usd).toBeCloseTo(0.125);
  });
});

function usageRecord(
  requestId: string,
  userId: string,
  usage: { totalTokens?: number; userCostUsd?: number } = {},
): RequestLogRecord {
  const now = new Date().toISOString();
  return {
    requestId,
    timestamp: now,
    completedAt: now,
    userId,
    ownerBypass: false,
    totalTokens: usage.totalTokens,
    userCostUsd: usage.userCostUsd,
  } as RequestLogRecord;
}
