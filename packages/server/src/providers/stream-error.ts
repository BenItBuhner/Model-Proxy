import { ProviderAPIError } from "./errors.ts";

/**
 * Detect upstream error payloads that arrive inside an HTTP 200 SSE stream
 * (e.g. a NIM/OpenRouter 429 or 503 serialized as `data: {"error": ...}`, an
 * SSE `event: error` frame, or Anthropic/Responses `type: "error"` events).
 *
 * The router uses this before any content has reached the client so the
 * existing retry / fallback chain treats the stream as a failed attempt
 * instead of passing an error blob through as a "successful" 200.
 */

const RATE_LIMIT_RE =
  /rate[\s_-]?limit|too[\s_-]?many[\s_-]?requests|\b429\b|quota|resource[\s_-]?exhausted|per[\s_-](?:minute|hour|day)|\btpm\b|\brpm\b/i;
const CONTEXT_LENGTH_RE =
  /context[_ ]length|context window|maximum context|prompt is too long|input (?:is )?too long|too many (?:input )?tokens/i;
const UNAVAILABLE_RE = /overload|unavailable|\b503\b|capacity|try again later/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function httpStatusOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const n = Number(value.trim());
    if (n >= 400 && n <= 599) return n;
  }
  return undefined;
}

/** Best-effort HTTP status for an in-stream error payload (defaults to 502). */
export function streamErrorStatus(payload: unknown, fallbackStatus = 502): number {
  const obj = asRecord(payload);
  const errField = obj?.["error"];
  const err = asRecord(errField);
  for (const candidate of [
    err?.["status"],
    err?.["code"],
    err?.["status_code"],
    err?.["http_status"],
    obj?.["status"],
    obj?.["status_code"],
    obj?.["code"],
  ]) {
    const status = httpStatusOf(candidate);
    if (status !== undefined) return status;
  }
  const text = [
    err?.["type"],
    err?.["code"],
    err?.["status"],
    err?.["message"],
    typeof errField === "string" ? errField : undefined,
    obj?.["message"],
  ]
    .filter((v): v is string => typeof v === "string")
    .join(" ");
  if (RATE_LIMIT_RE.test(text)) return 429;
  if (CONTEXT_LENGTH_RE.test(text)) return 400;
  if (UNAVAILABLE_RE.test(text)) return 503;
  return fallbackStatus;
}

function errorMessageOf(payload: Record<string, unknown>, raw: string): string {
  const err = asRecord(payload["error"]);
  if (typeof err?.["message"] === "string") return err["message"];
  if (typeof payload["error"] === "string") return payload["error"];
  const response = asRecord(payload["response"]);
  const responseErr = asRecord(response?.["error"]);
  if (typeof responseErr?.["message"] === "string") return responseErr["message"];
  if (typeof payload["message"] === "string") return payload["message"];
  return raw.slice(0, 200);
}

/**
 * True when a parsed SSE data payload is an error event rather than content.
 * Only TOP-LEVEL error markers count: Responses lifecycle events carry a
 * nested `response.error: null` that is normal.
 */
export function isStreamErrorPayload(payload: unknown): boolean {
  const obj = asRecord(payload);
  if (obj === undefined) return false;
  const type = obj["type"];
  if (type === "error" || type === "response.failed") return true;
  if (!("error" in obj)) return false;
  const errField = obj["error"];
  if (errField === null || errField === undefined || errField === false) return false;
  // A chunk that still carries real choices is content with an annotation,
  // not a pure error frame.
  const choices = obj["choices"];
  if (Array.isArray(choices) && choices.length > 0) return false;
  return true;
}

/**
 * Inspect one SSE chunk (may contain several frames) and return a
 * fallback-worthy ProviderAPIError when it carries an upstream error.
 */
export function streamErrorFromChunk(
  chunk: string,
  provider: string,
): ProviderAPIError | undefined {
  let eventName: string | undefined;
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") {
      eventName = undefined;
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim().toLowerCase();
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      if (eventName === "error") {
        return new ProviderAPIError(
          `Stream error from ${provider}: ${data.slice(0, 200)}`,
          streamErrorStatus({ message: data }),
          { body: data, provider },
        );
      }
      continue;
    }
    if (eventName === "error" || isStreamErrorPayload(parsed)) {
      const obj = asRecord(parsed) ?? { message: String(parsed) };
      const responseErr = asRecord(asRecord(obj["response"])?.["error"]);
      const statusSource =
        obj["type"] === "response.failed" && responseErr !== undefined
          ? { error: responseErr }
          : obj;
      return new ProviderAPIError(
        `Stream error from ${provider}: ${errorMessageOf(obj, data)}`,
        streamErrorStatus(statusSource),
        { body: data, provider },
      );
    }
  }
  return undefined;
}
