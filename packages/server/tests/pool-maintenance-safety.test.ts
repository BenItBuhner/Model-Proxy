import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  refreshAccountOnce,
  refreshedSince,
  RefreshInProgressElsewhereError,
} from "../src/accounts/account-auth.ts";
import { leaseHolder, releaseLease, tryAcquireLease } from "../src/accounts/lease.ts";
import { recordSnapshot, resetPoolStateForTests, unavailability } from "../src/accounts/pool.ts";
import { isWindowSpent, NO_RESET_RETRY_MS, type QuotaWindow } from "../src/accounts/quota.ts";
import {
  accountFamily,
  MAINTENANCE_LEASE,
  pollAccountUsage,
  runPoolMaintenanceIfLeader,
} from "../src/accounts/usage-poller.ts";
import { createAccount, getAccount, updateAccountTokens } from "../src/storage/account-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-pool-safety-${process.pid}-${Date.now()}`);
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const MIN = 60_000;

beforeEach(() => {
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  resetPoolStateForTests();
});

afterEach(() => {
  resetPoolStateForTests();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

function codexAccount(expiresAt?: string) {
  return createAccount({
    provider: "codex",
    kind: "oauth",
    label: "codex",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    expiresAt,
    metadata: { family: "codex" },
  });
}

describe("usage polling only touches pooled subscription families", () => {
  test("a SuperGrok account is never polled and its token never leaves", async () => {
    const grok = createAccount({
      provider: "supergrok",
      kind: "oauth",
      label: "grok",
      accessToken: "grok-secret-token",
      refreshToken: "grok-refresh",
      metadata: {},
    });
    expect(accountFamily(grok)).toBeUndefined();
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return Response.json({});
    }) as unknown as typeof fetch;
    expect(await pollAccountUsage(grok, fetcher)).toBeUndefined();
    expect(calls).toBe(0);
  });

  test("an unknown provider does not inherit a family it does not have", () => {
    const other = createAccount({
      provider: "some-other",
      kind: "token",
      label: "x",
      accessToken: "t",
      metadata: { family: "grok" },
    });
    expect(accountFamily(other)).toBeUndefined();
  });

  test("codex and claude accounts keep their families", () => {
    expect(accountFamily(codexAccount())).toBe("codex");
    const claude = createAccount({
      provider: "claude-subscription",
      kind: "token",
      label: "c",
      accessToken: "sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxx",
      metadata: { family: "claude" },
    });
    expect(accountFamily(claude)).toBe("claude");
  });
});

describe("process leases", () => {
  test("one holder at a time; handover after expiry; renew and release", () => {
    expect(tryAcquireLease("l", 10 * MIN, "blue", NOW)).toBe(true);
    expect(tryAcquireLease("l", 10 * MIN, "green", NOW + MIN)).toBe(false);
    expect(leaseHolder("l", NOW + MIN)).toBe("blue");
    // The holder renews.
    expect(tryAcquireLease("l", 10 * MIN, "blue", NOW + 5 * MIN)).toBe(true);
    expect(tryAcquireLease("l", 10 * MIN, "green", NOW + 12 * MIN)).toBe(false);
    // Lapsed lease (holder died): the other process takes over.
    expect(tryAcquireLease("l", 10 * MIN, "green", NOW + 16 * MIN)).toBe(true);
    expect(tryAcquireLease("l", 10 * MIN, "blue", NOW + 17 * MIN)).toBe(false);
    // Release by a non-holder is a no-op; by the holder frees it.
    releaseLease("l", "blue");
    expect(leaseHolder("l", NOW + 17 * MIN)).toBe("green");
    releaseLease("l", "green");
    expect(tryAcquireLease("l", 10 * MIN, "blue", NOW + 18 * MIN)).toBe(true);
  });

  test("only the maintenance leader runs a tick", async () => {
    expect(tryAcquireLease(MAINTENANCE_LEASE, 30 * MIN, "other-color", Date.now())).toBe(true);
    expect(await runPoolMaintenanceIfLeader("this-color")).toBe(false);
    releaseLease(MAINTENANCE_LEASE, "other-color");
    expect(await runPoolMaintenanceIfLeader("this-color")).toBe(true);
  });
});

describe("cross-process refresh", () => {
  test("a token rotated by another process is used instead of refreshing again", async () => {
    const stale = codexAccount(new Date(Date.now() - MIN).toISOString());
    // The other color refreshes first and writes the rotated tokens.
    await Bun.sleep(5);
    updateAccountTokens(stale.id, {
      accessToken: "access-new",
      refreshToken: "refresh-new",
      expiresAt: new Date(Date.now() + 60 * MIN).toISOString(),
    });
    const fresh = await refreshAccountOnce(stale);
    expect(fresh.accessToken).toBe("access-new");
    expect(fresh.refreshToken).toBe("refresh-new");
    expect(getAccount(stale.id)?.status).toBe("active");
  });

  test("refreshedSince compares tokens and refresh times", () => {
    const a = codexAccount();
    expect(refreshedSince(a, a)).toBe(false);
    expect(refreshedSince(a, { ...a, refreshToken: "rotated" })).toBe(true);
    expect(refreshedSince(a, { ...a, refreshToken: "rotated", status: "error" })).toBe(false);
  });

  test("while another process holds the refresh lease, nothing is marked broken", async () => {
    const acct = codexAccount(new Date(Date.now() - MIN).toISOString());
    expect(tryAcquireLease(`account-refresh:${acct.id}`, 24 * 60 * MIN, "other-color")).toBe(true);
    const originalNow = Date.now;
    // Jump past the wait deadline after the first poll.
    let calls = 0;
    Date.now = () => originalNow() + (calls++ > 2 ? 60 * MIN : 0);
    try {
      await expect(refreshAccountOnce(acct)).rejects.toBeInstanceOf(
        RefreshInProgressElsewhereError,
      );
    } finally {
      Date.now = originalNow;
    }
    expect(getAccount(acct.id)?.status).toBe("active");
  });
});

describe("spent windows without a reset time", () => {
  const spent: QuotaWindow = {
    id: "5h",
    label: "5-hour",
    scope: undefined,
    usedPercent: 100,
    resetsAtMs: undefined,
    windowMinutes: 300,
    rejected: true,
  };

  test("count as spent only for a bounded retry interval", () => {
    expect(isWindowSpent(spent, NOW, NOW)).toBe(true);
    expect(isWindowSpent(spent, NOW + NO_RESET_RETRY_MS - 1, NOW)).toBe(true);
    expect(isWindowSpent(spent, NOW + NO_RESET_RETRY_MS, NOW)).toBe(false);
    // A known reset still wins.
    expect(isWindowSpent({ ...spent, resetsAtMs: NOW + 120 * MIN }, NOW + 60 * MIN, NOW)).toBe(
      true,
    );
  });

  test("the pool benches the account, then retries it", () => {
    const acct = codexAccount();
    recordSnapshot(acct.id, {
      windows: [spent],
      plan: undefined,
      limitReached: true,
      observedAtMs: NOW,
      source: "headers",
    });
    const benched = unavailability(acct.id, undefined, NOW + MIN);
    expect(benched?.until).toBe(NOW + NO_RESET_RETRY_MS);
    expect(unavailability(acct.id, undefined, NOW + NO_RESET_RETRY_MS + 1)).toBeUndefined();
  });
});
