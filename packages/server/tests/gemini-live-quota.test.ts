import { afterEach, describe, expect, test } from "bun:test";

import {
  LIVE_QUOTA_LIMITS,
  commitLiveSlot,
  pacificDay,
  refundLiveSlot,
  reserveLiveSlot,
  setGeminiKeySourceForTests,
  setLiveClockForTests,
  setLiveQuotaForTests,
  type GeminiKeyMaterial,
} from "../src/live/gemini-live-quota.ts";
import {
  registerLiveSession,
  resetLiveSessionsForTests,
  sweepLiveSessions,
} from "../src/live/gemini-live-sessions.ts";

afterEach(() => {
  resetLiveSessionsForTests();
});

const KEYS: GeminiKeyMaterial[] = [
  { envVar: "GEMINI_API_KEY_1", key: "key-one" },
  { envVar: "GEMINI_API_KEY_2", key: "key-two" },
];

function useKeys(which: GeminiKeyMaterial[] = KEYS): void {
  setGeminiKeySourceForTests(() => which);
}

describe("gemini live free-tier quotas", () => {
  test("ships the documented free-tier caps", () => {
    expect(LIVE_QUOTA_LIMITS["gemini-live-1"]).toEqual({ concurrent: 5, rpm: 5, rpd: 20 });
    expect(LIVE_QUOTA_LIMITS["gemini-live-duplex-1"]).toEqual({
      concurrent: 1,
      rpm: 5,
      rpd: 5,
    });
  });

  test("rolls the daily counter at Pacific midnight", () => {
    // July 15 2026 is PDT (UTC-7): 07:00Z is midnight.
    setLiveClockForTests(() => Date.parse("2026-07-15T06:59:00Z"));
    expect(pacificDay()).toBe("2026-07-14");
    setLiveClockForTests(() => Date.parse("2026-07-15T07:01:00Z"));
    expect(pacificDay()).toBe("2026-07-15");
  });

  test("keeps a leased session on the key and moves the next create", () => {
    useKeys();
    setLiveQuotaForTests("gemini-live-1", { concurrent: 1, rpm: 20, rpd: 20 });
    const first = reserveLiveSlot("gemini-live-1");
    expect(first).not.toBe("exhausted");
    if (typeof first === "string") throw new Error(first);
    registerLiveSession({
      id: "sess-1",
      model: "gemini-live-1",
      ownerId: "user-a",
      envVar: first.envVar,
      key: first.key,
    });
    commitLiveSlot(first);

    const second = reserveLiveSlot("gemini-live-1");
    if (typeof second === "string") throw new Error(second);
    expect(second.envVar).not.toBe(first.envVar);
    refundLiveSlot(second);
  });

  test("releases duplex leases after the 60s idle window and keeps live-1 for an hour", () => {
    useKeys();
    const start = Date.parse("2026-07-15T18:00:00Z");
    setLiveClockForTests(() => start);
    setLiveQuotaForTests("gemini-live-duplex-1", { concurrent: 1, rpm: 20, rpd: 20 });
    setLiveQuotaForTests("gemini-live-1", { concurrent: 1, rpm: 20, rpd: 20 });
    registerLiveSession({
      id: "dup",
      model: "gemini-live-duplex-1",
      ownerId: "user-a",
      envVar: "GEMINI_API_KEY_1",
      key: "key-one",
    });
    registerLiveSession({
      id: "live",
      model: "gemini-live-1",
      ownerId: "user-a",
      envVar: "GEMINI_API_KEY_1",
      key: "key-one",
    });

    setLiveClockForTests(() => start + 61_000);
    sweepLiveSessions();
    const duplexAgain = reserveLiveSlot("gemini-live-duplex-1");
    if (typeof duplexAgain === "string") throw new Error(duplexAgain);
    expect(duplexAgain.envVar).toBe("GEMINI_API_KEY_1");
    refundLiveSlot(duplexAgain);

    const liveBlocked = reserveLiveSlot("gemini-live-1");
    expect(liveBlocked).not.toBe("no_keys");
    if (typeof liveBlocked !== "string") {
      expect(liveBlocked.envVar).not.toBe("GEMINI_API_KEY_1");
      refundLiveSlot(liveBlocked);
    }

    setLiveClockForTests(() => start + 60 * 60_000 + 1);
    sweepLiveSessions();
    const liveAgain = reserveLiveSlot("gemini-live-1");
    if (typeof liveAgain === "string") throw new Error(liveAgain);
    expect(liveAgain.envVar).toBe("GEMINI_API_KEY_1");
    refundLiveSlot(liveAgain);
  });

  test("minute cap rotates to the next key inside the same window", () => {
    useKeys();
    setLiveQuotaForTests("gemini-live-1", { concurrent: 10, rpm: 1, rpd: 20 });
    const first = reserveLiveSlot("gemini-live-1");
    if (typeof first === "string") throw new Error(first);
    commitLiveSlot(first);
    const second = reserveLiveSlot("gemini-live-1");
    if (typeof second === "string") throw new Error(second);
    expect(second.envVar).not.toBe(first.envVar);
    commitLiveSlot(second);
    expect(reserveLiveSlot("gemini-live-1")).toBe("exhausted");
  });

  test("daily cap survives the minute window and clears the next Pacific day", () => {
    useKeys(KEYS.slice(0, 1));
    const morning = Date.parse("2026-07-15T18:00:00Z");
    setLiveClockForTests(() => morning);
    setLiveQuotaForTests("gemini-live-1", { concurrent: 10, rpm: 10, rpd: 1 });
    const first = reserveLiveSlot("gemini-live-1");
    if (typeof first === "string") throw new Error(first);
    refundLiveSlot(first);
    // Refund gives the attempt back. Commit it so the day counter sticks,
    // then drop the inflight lease the way a finished create does.
    const spent = reserveLiveSlot("gemini-live-1");
    if (typeof spent === "string") throw new Error(spent);
    commitLiveSlot(spent);

    setLiveClockForTests(() => morning + 61_000);
    expect(reserveLiveSlot("gemini-live-1")).toBe("exhausted");

    setLiveClockForTests(() => Date.parse("2026-07-16T07:30:00Z"));
    const nextDay = reserveLiveSlot("gemini-live-1");
    if (typeof nextDay === "string") throw new Error(nextDay);
    expect(nextDay.envVar).toBe("GEMINI_API_KEY_1");
    refundLiveSlot(nextDay);
  });
});
