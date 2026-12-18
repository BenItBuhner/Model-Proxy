import { describe, expect, test, beforeEach } from "bun:test";
import {
  closeRouteBreaker,
  resetRouteBreakers,
  routeBreakerOpenReason,
  routeBreakerRetryAfterSeconds,
  tripRouteBreaker,
} from "../src/routing/route-breaker.ts";

describe("route circuit breaker", () => {
  beforeEach(() => resetRouteBreakers());

  test("opens, reports, and expires", () => {
    const t0 = 1_000_000;
    expect(routeBreakerOpenReason("nvidia", "m", t0)).toBeUndefined();
    tripRouteBreaker("nvidia", "m", "timeout", 60, t0);
    expect(routeBreakerOpenReason("nvidia", "m", t0 + 1_000)).toContain("timeout");
    expect(routeBreakerRetryAfterSeconds("nvidia", "m", t0 + 1_000)).toBe(59);
    expect(routeBreakerOpenReason("nvidia", "other", t0 + 1_000)).toBeUndefined();
    expect(routeBreakerOpenReason("nvidia", "m", t0 + 61_000)).toBeUndefined();
  });

  test("success closes early; shorter trip never shortens a longer one", () => {
    const t0 = 5_000_000;
    tripRouteBreaker("p", "m", "gone", 600, t0);
    tripRouteBreaker("p", "m", "timeout", 10, t0);
    expect(routeBreakerOpenReason("p", "m", t0 + 30_000)).toContain("gone");
    closeRouteBreaker("p", "m");
    expect(routeBreakerOpenReason("p", "m", t0 + 30_000)).toBeUndefined();
  });
});
