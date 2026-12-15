import { describe, expect, test } from "bun:test";
import {
  cloudflareDailyAllocationCooldownSeconds,
  groqLimitWindow,
  groqRateLimitCooldownSeconds,
  parseDurationString,
  rateLimitCooldownSeconds,
  secondsUntilNextUtcHour,
  secondsUntilNextUtcMidnight,
} from "../src/providers/rate-limit-reset.ts";
import { classifyResetAware429, resolveErrorAction } from "../src/routing/error-classification.ts";
import { ProviderAPIError } from "../src/providers/errors.ts";
import { resolveErrorAction as resolveAudioErrorAction } from "../src/audio/fallback.ts";
import { AudioProviderUpstreamError } from "../src/audio/base.ts";

const dayBody = JSON.stringify({
  error: {
    message:
      "Rate limit reached for model `whisper-large-v3` in organization `org_01abc` service tier `on_demand` on requests per day (RPD): Limit 2000, Used 2000, Requested 1. Please try again in 14m20.5s.",
    type: "requests",
    code: "rate_limit_exceeded",
  },
});
const dayBodyNoHint = dayBody.replace(" Please try again in 14m20.5s.", "");
const minuteBody = JSON.stringify({
  error: {
    message:
      "Rate limit reached for model `whisper-large-v3-turbo` in organization `org_01abc` on requests per minute (RPM): Limit 20, Used 20, Requested 1.",
    code: "rate_limit_exceeded",
  },
});
const hourBody =
  "Rate limit reached ... on audio seconds per hour (ASH): Limit 7200, Used 7200, Requested 31.";

// 2026-12-02T18:30:00Z
const NOW = Date.UTC(2026, 11, 2, 18, 30, 0);

describe("parseDurationString", () => {
  test("parses Groq duration strings", () => {
    expect(parseDurationString("7.66s")).toBe(8);
    expect(parseDurationString("2m59.56s")).toBe(180);
    expect(parseDurationString("1h2m3s")).toBe(3723);
    expect(parseDurationString("250ms")).toBe(1);
    expect(parseDurationString("30")).toBe(30);
  });
  test("rejects garbage", () => {
    expect(parseDurationString("soon")).toBeUndefined();
    expect(parseDurationString("")).toBeUndefined();
    expect(parseDurationString(undefined)).toBeUndefined();
  });
});

describe("UTC windows", () => {
  test("seconds until next UTC midnight / hour", () => {
    expect(secondsUntilNextUtcMidnight(NOW)).toBe(5.5 * 3600);
    expect(secondsUntilNextUtcMidnight(Date.UTC(2026, 11, 2, 23, 59, 59))).toBe(1);
    expect(secondsUntilNextUtcHour(NOW)).toBe(1800);
  });
});

describe("groqLimitWindow", () => {
  test("detects day, hour, minute", () => {
    expect(groqLimitWindow(dayBody)).toBe("day");
    expect(groqLimitWindow(hourBody)).toBe("hour");
    expect(groqLimitWindow(minuteBody)).toBe("minute");
    expect(groqLimitWindow("tokens per day (TPD)")).toBe("day");
    expect(groqLimitWindow("nothing")).toBeUndefined();
  });
});

describe("groqRateLimitCooldownSeconds", () => {
  test("retry-after header wins", () => {
    expect(
      groqRateLimitCooldownSeconds({ body: dayBody, headers: { retryAfter: "1234" } }, NOW),
    ).toBe(1234);
  });
  test("retry-after HTTP date", () => {
    const at = new Date(NOW + 90_000).toUTCString();
    const got = groqRateLimitCooldownSeconds(
      { body: minuteBody, headers: { retryAfter: at } },
      NOW,
    );
    expect(got).toBeGreaterThanOrEqual(89);
    expect(got).toBeLessThanOrEqual(91);
  });
  test("parsed retryAfterSeconds is used", () => {
    expect(groqRateLimitCooldownSeconds({ body: dayBody, retryAfterSeconds: 777 }, NOW)).toBe(777);
  });
  test("'try again in' from the body when no header", () => {
    expect(groqRateLimitCooldownSeconds({ body: dayBody }, NOW)).toBe(861);
  });
  test("x-ratelimit-reset-requests for a daily limit", () => {
    expect(
      groqRateLimitCooldownSeconds(
        { body: dayBodyNoHint, headers: { resetRequests: "4m30s", resetTokens: "1s" } },
        NOW,
      ),
    ).toBe(270);
  });
  test("x-ratelimit-reset-tokens for a minute limit", () => {
    expect(
      groqRateLimitCooldownSeconds(
        { body: minuteBody, headers: { resetTokens: "12s", resetRequests: "40s" } },
        NOW,
      ),
    ).toBe(12);
  });
  test("daily fallback: until UTC midnight", () => {
    expect(groqRateLimitCooldownSeconds({ body: dayBodyNoHint }, NOW)).toBe(5.5 * 3600);
  });
  test("hourly fallback: until next UTC hour", () => {
    expect(groqRateLimitCooldownSeconds({ body: hourBody }, NOW)).toBe(1800);
  });
  test("per-minute fallback: 60 s", () => {
    expect(groqRateLimitCooldownSeconds({ body: minuteBody }, NOW)).toBe(60);
  });
  test("unrecognised body: undefined (keep configured behaviour)", () => {
    expect(groqRateLimitCooldownSeconds({ body: "slow down" }, NOW)).toBeUndefined();
  });
  test("clamped to a day plus slack", () => {
    expect(
      groqRateLimitCooldownSeconds({ body: dayBody, headers: { retryAfter: "9999999" } }, NOW),
    ).toBe(86_460);
  });
});

describe("rateLimitCooldownSeconds", () => {
  test("only 429s, only known providers", () => {
    expect(rateLimitCooldownSeconds("groq", 500, { body: dayBody }, NOW)).toBeUndefined();
    expect(rateLimitCooldownSeconds("openai", 429, { body: dayBody }, NOW)).toBeUndefined();
    expect(rateLimitCooldownSeconds("groq", 429, { body: minuteBody }, NOW)).toBe(60);
  });
  test("cloudflare daily neuron allocation sleeps until UTC midnight", () => {
    const body = JSON.stringify({
      errors: [
        { code: 3036, message: "you have used up your daily free allocation of 10,000 neurons" },
      ],
    });
    expect(cloudflareDailyAllocationCooldownSeconds(body, NOW)).toBe(5.5 * 3600);
    expect(rateLimitCooldownSeconds("cloudflare", 429, { body }, NOW)).toBe(5.5 * 3600);
    expect(cloudflareDailyAllocationCooldownSeconds("busy", NOW)).toBeUndefined();
  });
});

describe("chat error classification", () => {
  test("groq daily 429 benches the model/key until the reset, not 180 s", () => {
    const err = new ProviderAPIError("groq API error 429", 429, {
      provider: "groq",
      body: dayBodyNoHint,
      retryAfterSeconds: 3000,
    });
    const action = resolveErrorAction("groq", err);
    expect(action.action).toBe("model_key_failure");
    expect(action.cooldownSeconds).toBe(3000);
  });
  test("reads x-ratelimit-reset headers captured on the error", () => {
    const err = new ProviderAPIError("groq API error 429", 429, {
      provider: "groq",
      body: minuteBody,
      rateLimitHeaders: { resetTokens: "7.5s" },
    });
    expect(classifyResetAware429("groq", err, NOW)?.cooldownSeconds).toBe(8);
  });
  test("per-minute fallback is 60 s", () => {
    const err = new ProviderAPIError("groq API error 429", 429, {
      provider: "groq",
      body: minuteBody,
    });
    expect(resolveErrorAction("groq", err).cooldownSeconds).toBe(60);
  });
  test("other providers and statuses are untouched", () => {
    const other = new ProviderAPIError("x 429", 429, { provider: "mistral", body: minuteBody });
    expect(classifyResetAware429("mistral", other, NOW)).toBeUndefined();
    const five = new ProviderAPIError("groq 503", 503, { provider: "groq", body: "down" });
    expect(classifyResetAware429("groq", five, NOW)).toBeUndefined();
  });
});

describe("audio error classification", () => {
  test("groq whisper RPD 429 sleeps until UTC midnight", () => {
    const err = new AudioProviderUpstreamError("groq 429", 429, true, dayBodyNoHint);
    const action = resolveAudioErrorAction("groq", 429, err, NOW);
    expect(action.action).toBe("model_key_failure");
    expect(action.cooldownSeconds).toBe(5.5 * 3600);
  });
  test("uses retry-after header from the upstream response", () => {
    const err = new AudioProviderUpstreamError("groq 429", 429, true, minuteBody, {
      retryAfter: "17",
    });
    expect(resolveAudioErrorAction("groq", 429, err, NOW).cooldownSeconds).toBe(17);
  });
  test("minute 429 falls back to 60 s", () => {
    const err = new AudioProviderUpstreamError("groq 429", 429, true, minuteBody);
    expect(resolveAudioErrorAction("groq", 429, err, NOW).cooldownSeconds).toBe(60);
  });
  test("non-429 behaviour unchanged", () => {
    const err = new AudioProviderUpstreamError("groq 500", 500, true, "boom");
    expect(resolveAudioErrorAction("groq", 500, err, NOW).action).toBe("model_key_failure");
    expect(resolveAudioErrorAction("groq", 400, undefined, NOW).action).toBe("pass_through");
  });
});
