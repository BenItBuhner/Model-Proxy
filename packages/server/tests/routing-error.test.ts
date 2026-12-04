import { describe, expect, test } from "bun:test";
import { RoutingError } from "@model-proxy/contracts/schemas/routing.ts";

const routingError = (errors: Array<Record<string, unknown>>) =>
  new RoutingError("fake-model", [], errors, "All routes failed");

describe("RoutingError dominant failures", () => {
  test("every route throttled -> 429 with the longest retry-after", () => {
    const dominant = routingError([
      {
        attempt: 1,
        provider: "fake-openai",
        error: "busy",
        status_code: 429,
        error_code: "resource_exhausted",
        retry_after_seconds: 30,
      },
      {
        attempt: 2,
        provider: "fake-openai",
        error: "busy",
        status_code: 429,
        error_code: "resource_exhausted",
        retry_after_seconds: 90,
      },
    ]).dominantError();
    expect(dominant?.status).toBe(429);
    expect(dominant?.retryAfterSeconds).toBe(90);
    expect(dominant?.code).toBe("resource_exhausted");
  });

  test("mixed throttle + other failure stays generic", () => {
    expect(
      routingError([
        {
          attempt: 1,
          provider: "fake-openai",
          error: "busy",
          status_code: 429,
          retry_after_seconds: 30,
        },
        { attempt: 2, provider: "other", error: "boom", status_code: 502 },
      ]).dominantError(),
    ).toBeUndefined();
  });

  test("non-throttle single failure has no retry-after", () => {
    const dominant = routingError([
      { attempt: 1, provider: "fake-openai", error: "unavailable", status_code: 503 },
    ]).dominantError();
    expect(dominant?.status).toBe(503);
    expect(dominant?.retryAfterSeconds).toBeUndefined();
  });
});
