/**
 * Reset-aware cooldowns for provider rate-limit 429s.
 *
 * Groq's free tier is per organization and per model (RPM/RPD, TPM/TPD and,
 * for Whisper, audio seconds per hour/day). A flat 180 s cooldown makes a key
 * whose *daily* quota is gone get retried every few minutes all day, burning a
 * round trip (and latency) on every request. Instead the key sleeps until the
 * reset the provider tells us about:
 *
 *   1. `retry-after` (seconds or HTTP date)
 *   2. "Please try again in 1m23.5s" in the error body
 *   3. `x-ratelimit-reset-requests` / `x-ratelimit-reset-tokens` (Groq duration strings)
 *   4. fallback: next UTC midnight for a daily limit, next UTC hour for an
 *      hourly (audio) limit, 60 s for a per-minute limit.
 *
 * Cloudflare Workers AI's daily free neuron allocation resets at 00:00 UTC, so
 * an exhausted-allocation 429 sleeps until then as well.
 */

export type RateLimitWindow = "minute" | "hour" | "day";

export interface RateLimitHeaders {
  retryAfter?: string;
  resetRequests?: string;
  resetTokens?: string;
}

export interface RateLimitInfo {
  body?: string | undefined;
  headers?: RateLimitHeaders | undefined;
  /** Already-parsed retry-after (seconds), e.g. ProviderAPIError.retryAfterSeconds. */
  retryAfterSeconds?: number | undefined;
}

/** Longest a key is ever benched for: a day plus a minute of slack. */
export const MAX_RATE_LIMIT_COOLDOWN_SECONDS = 86_460;
export const MINUTE_LIMIT_FALLBACK_SECONDS = 60;

/** Parse Groq/Go-style durations: "7.66s", "2m59.56s", "1h2m3s", "250ms". */
export function parseDurationString(raw: string | undefined | null): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = raw.trim();
  if (value.length === 0) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.max(0, Math.ceil(Number(value)));
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let consumed = 0;
  for (const m of value.matchAll(re)) {
    matched = true;
    consumed += m[0].length;
    const n = Number(m[1]);
    const unit = m[2];
    if (unit === "h") total += n * 3600;
    else if (unit === "m") total += n * 60;
    else if (unit === "s") total += n;
    else total += n / 1000;
  }
  if (!matched || consumed !== value.length) return undefined;
  return Math.max(0, Math.ceil(total));
}

/** Seconds from `now` until the next 00:00 UTC (at least 1). */
export function secondsUntilNextUtcMidnight(nowMs: number = Date.now()): number {
  const d = new Date(nowMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

/** Seconds from `now` until the next full UTC hour (at least 60). */
export function secondsUntilNextUtcHour(nowMs: number = Date.now()): number {
  const next = Math.floor(nowMs / 3_600_000) * 3_600_000 + 3_600_000;
  return Math.max(MINUTE_LIMIT_FALLBACK_SECONDS, Math.ceil((next - nowMs) / 1000));
}

/** Which limit window a Groq 429 body names, if any. */
export function groqLimitWindow(body: string | undefined): RateLimitWindow | undefined {
  if (body === undefined) return undefined;
  const b = body.toLowerCase();
  if (/\((rpd|tpd|asd)\)/.test(b) || /(requests|tokens|audio seconds) per day/.test(b))
    return "day";
  if (/\((ash)\)/.test(b) || /(audio seconds|requests|tokens) per hour/.test(b)) return "hour";
  if (/\((rpm|tpm|itpm|otpm)\)/.test(b) || /per minute/.test(b)) return "minute";
  return undefined;
}

function parseRetryAfterValue(raw: string | undefined, nowMs: number): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const n = Number(raw.trim());
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
  return undefined;
}

function parseTryAgainIn(body: string | undefined): number | undefined {
  if (body === undefined) return undefined;
  const m = /try again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i.exec(body);
  return m === null ? undefined : parseDurationString(m[1]);
}

function clamp(seconds: number): number {
  return Math.min(MAX_RATE_LIMIT_COOLDOWN_SECONDS, Math.max(1, Math.ceil(seconds)));
}

/**
 * Cooldown (seconds) for a Groq 429, or undefined when the error is not a
 * recognisable rate limit (the caller then keeps its configured behaviour).
 */
export function groqRateLimitCooldownSeconds(
  info: RateLimitInfo,
  nowMs: number = Date.now(),
): number | undefined {
  const window = groqLimitWindow(info.body);
  const explicit =
    parseRetryAfterValue(info.headers?.retryAfter, nowMs) ??
    (info.retryAfterSeconds !== undefined && Number.isFinite(info.retryAfterSeconds)
      ? Math.max(0, Math.ceil(info.retryAfterSeconds))
      : undefined) ??
    parseTryAgainIn(info.body) ??
    (window === "minute" || window === undefined
      ? (parseDurationString(info.headers?.resetTokens) ??
        parseDurationString(info.headers?.resetRequests))
      : (parseDurationString(info.headers?.resetRequests) ??
        parseDurationString(info.headers?.resetTokens)));
  if (explicit !== undefined && explicit > 0) return clamp(explicit);
  if (window === "day") return clamp(secondsUntilNextUtcMidnight(nowMs));
  if (window === "hour") return clamp(secondsUntilNextUtcHour(nowMs));
  if (window === "minute") return MINUTE_LIMIT_FALLBACK_SECONDS;
  return undefined;
}

/** Cloudflare Workers AI: free daily neuron allocation exhausted (resets 00:00 UTC). */
export function cloudflareDailyAllocationCooldownSeconds(
  body: string | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (body === undefined) return undefined;
  const b = body.toLowerCase();
  if (b.includes("neuron") || b.includes("daily free allocation") || /"code"\s*:\s*3036/.test(b)) {
    return clamp(secondsUntilNextUtcMidnight(nowMs));
  }
  return undefined;
}

/**
 * Reset-aware cooldown for a provider 429. Returns undefined for providers or
 * bodies this module does not understand.
 */
export function rateLimitCooldownSeconds(
  provider: string,
  status: number | undefined,
  info: RateLimitInfo,
  nowMs: number = Date.now(),
): number | undefined {
  if (status !== 429) return undefined;
  if (provider === "groq") return groqRateLimitCooldownSeconds(info, nowMs);
  if (provider === "cloudflare") return cloudflareDailyAllocationCooldownSeconds(info.body, nowMs);
  return undefined;
}

/** Pull the rate-limit headers this module reads from a fetch Response. */
export function rateLimitHeadersFromResponse(response: Response): RateLimitHeaders {
  const out: RateLimitHeaders = {};
  const ra = response.headers.get("retry-after");
  if (ra !== null) out.retryAfter = ra;
  const rr = response.headers.get("x-ratelimit-reset-requests");
  if (rr !== null) out.resetRequests = rr;
  const rt = response.headers.get("x-ratelimit-reset-tokens");
  if (rt !== null) out.resetTokens = rt;
  return out;
}
