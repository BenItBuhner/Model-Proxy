import { describe, expect, test } from "bun:test";
import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import { isKimiThrottleError } from "../src/providers/kimi/kimi-web-provider.ts";

describe("kimi throttle -> 429", () => {
  test("recognises the bridge's busy/throttle errors only", () => {
    expect(
      isKimiThrottleError({
        type: "rate_limit_error",
        code: "resource_exhausted",
        message: "Kimi overloaded: Too many people are chatting with Kimi",
      }),
    ).toBe(true);
    expect(isKimiThrottleError({ type: "upstream_error", code: "busy" })).toBe(true);
    expect(isKimiThrottleError({ type: "upstream_error", code: "stall" })).toBe(false);
    expect(isKimiThrottleError({ type: "authentication_error", code: "auth" })).toBe(false);
    expect(isKimiThrottleError(undefined)).toBe(false);
  });

  const err = (errors: Array<Record<string, unknown>>) =>
    new RoutingError("kimi-k3.1-pro-web", [], errors, "All routes failed");

  test("every route throttled -> 429 with the longest retry-after", () => {
    const d = err([
      {
        attempt: 1,
        provider: "kimi-web",
        error: "Too many people",
        status_code: 429,
        error_code: "resource_exhausted",
        retry_after_seconds: 30,
      },
      {
        attempt: 2,
        provider: "kimi-web",
        error: "Too many people",
        status_code: 429,
        error_code: "resource_exhausted",
        retry_after_seconds: 90,
      },
    ]).dominantError();
    expect(d?.status).toBe(429);
    expect(d?.retryAfterSeconds).toBe(90);
    expect(d?.code).toBe("resource_exhausted");
  });

  test("mixed throttle + other failure stays generic", () => {
    expect(
      err([
        {
          attempt: 1,
          provider: "kimi-web",
          error: "Too many people",
          status_code: 429,
          retry_after_seconds: 30,
        },
        { attempt: 2, provider: "other", error: "boom", status_code: 502 },
      ]).dominantError(),
    ).toBeUndefined();
  });

  test("non-throttle single failure has no retry-after", () => {
    const d = err([
      { attempt: 1, provider: "kimi-web", error: "x", status_code: 503 },
    ]).dominantError();
    expect(d?.status).toBe(503);
    expect(d?.retryAfterSeconds).toBeUndefined();
  });
});
