/**
 * Prism `response_with_tools_*` envelope parsing plus normalization of the
 * payloads a browser worker may hand back for a job.
 */

import { ProviderAPIError } from "../errors.ts";
import type { PrismFunctionCall } from "./client-tools.ts";
import { stringifyToolArguments } from "./client-tools.ts";

export const PRISM_PROVIDER_NAME = "prism-astra";

/** Machine-readable failure codes surfaced in error bodies and logs. */
export type PrismErrorCode =
  | "prism_worker_offline"
  | "prism_worker_lost"
  | "prism_worker_error"
  | "prism_job_timeout"
  | "prism_job_cancelled"
  | "prism_session_expired"
  | "prism_ai_limited"
  /** Prism account-level usage cap ("We've had to limit AI use, temporarily"). */
  | "prism_usage_limited"
  | "sandbox_reconnecting"
  | "prism_bad_envelope"
  | "prism_tool_protocol_violation"
  /** Prism asked for the prompt to be resubmitted (or the headless page recycled mid-turn). */
  | "prism_transient"
  /** Serialized turn exceeded the crixet transport limit (~128 KB); request-class, never retried. */
  | "prism_request_too_large"
  /** Prism rejected the assistant model id (allowlist / unsupported). Never retry or substitute. */
  | "prism_unsupported_model"
  /** Generic Prism backend 400 that is not a known oversized/transient class. */
  | "prism_backend_400"
  | "prism_config";

const TRANSIENT_WORKER_ERROR_RE =
  /submit prompt again|error while processing conversation|target page, context or browser has been closed|execution context was destroyed/i;

/**
 * Provider error carrying an OpenAI-shaped body (`{error:{message,type,code}}`)
 * so the failure reason survives into logs, events, and fallback decisions.
 */
export class PrismError extends ProviderAPIError {
  readonly code: PrismErrorCode;

  constructor(
    message: string,
    status: number,
    code: PrismErrorCode,
    options: { cause?: unknown } = {},
  ) {
    super(message, status, {
      provider: PRISM_PROVIDER_NAME,
      body: JSON.stringify({
        error: { message, type: errorTypeForStatus(status), code },
      }),
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });
    this.name = "PrismError";
    this.code = code;
  }
}

function errorTypeForStatus(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 503) return "service_unavailable";
  if (status === 504) return "gateway_timeout";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `response.output` (or the few nesting variants seen live). */
export function extractOutputItems(envelope: unknown): unknown[] {
  if (!isRecord(envelope)) return [];
  const response = isRecord(envelope["response"]) ? envelope["response"] : envelope;
  for (const key of ["output", "items"]) {
    const value = response[key];
    if (Array.isArray(value)) return value;
  }
  const payload = response["payload"];
  if (isRecord(payload) && Array.isArray(payload["output"])) return payload["output"];
  const inner = response["response"];
  if (isRecord(inner) && Array.isArray(inner["output"])) return inner["output"];
  return [];
}

/** Concatenated assistant text from `message` output items. */
export function extractAssistantText(envelope: unknown): string {
  const parts: string[] = [];
  for (const item of extractOutputItems(envelope)) {
    if (!isRecord(item)) continue;
    const type = item["type"];
    if (type === "message" && (item["role"] === undefined || item["role"] === "assistant")) {
      const content = item["content"];
      if (typeof content === "string") {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!isRecord(part)) continue;
          const partType = part["type"];
          if (
            typeof part["text"] === "string" &&
            (partType === "output_text" || partType === "text" || partType === "input_text")
          ) {
            parts.push(part["text"]);
          }
        }
      }
    } else if ((type === "output_text" || type === "text") && typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
  }
  if (parts.length > 0) return parts.join("");
  if (isRecord(envelope)) {
    const response = isRecord(envelope["response"]) ? envelope["response"] : envelope;
    for (const key of ["output_text", "text"]) {
      if (typeof response[key] === "string") return response[key] as string;
    }
  }
  return "";
}

function textFromSummaryPart(part: unknown): string | undefined {
  if (typeof part === "string") return part.length > 0 ? part : undefined;
  if (!isRecord(part)) return undefined;
  // Encrypted chain-of-thought is not a client-visible summary.
  const type = part["type"];
  if (type === "encrypted_content" || type === "reasoning_text") return undefined;
  if (typeof part["encrypted_content"] === "string" && typeof part["text"] !== "string")
    return undefined;
  if (typeof part["text"] !== "string" || part["text"].length === 0) return undefined;
  if (type !== undefined && type !== "summary_text" && type !== "summary" && type !== "text")
    return undefined;
  return part["text"];
}

/**
 * Summary strings from Prism `reasoning` output items (`summary_text`, or any
 * equivalent text on the summary). Items that only carry `encrypted_content`
 * are ignored — raw chain-of-thought is not forwarded.
 * When the completed output has no summary, falls back to
 * `codex_live_progress.reasoningSummaries` already present on this envelope.
 * That does not change the poll loop.
 */
export function extractReasoningSummaries(envelope: unknown): string[] {
  const parts: string[] = [];
  const push = (text: string | undefined): void => {
    if (text !== undefined && text.length > 0) parts.push(text);
  };
  for (const item of extractOutputItems(envelope)) {
    if (!isRecord(item) || item["type"] !== "reasoning") continue;
    const summary = item["summary"];
    if (typeof summary === "string") {
      push(summary);
      continue;
    }
    if (Array.isArray(summary)) {
      for (const part of summary) push(textFromSummaryPart(part));
    }
  }
  if (parts.length > 0) return parts;

  if (!isRecord(envelope)) return parts;
  let progress: unknown = envelope["codex_live_progress"];
  if (!isRecord(progress) && isRecord(envelope["response"])) {
    progress = envelope["response"]["codex_live_progress"];
  }
  if (!isRecord(progress)) return parts;
  const raw = progress["reasoningSummaries"] ?? progress["reasoning_summaries"];
  if (!Array.isArray(raw)) return parts;
  for (const entry of raw) {
    if (typeof entry === "string") push(entry);
    else if (isRecord(entry) && typeof entry["text"] === "string") push(entry["text"]);
  }
  return parts;
}

/** Joined reasoning summary for `reasoning` / `reasoning_content`. */
export function extractReasoningSummary(envelope: unknown): string {
  return extractReasoningSummaries(envelope).join("\n\n");
}

/** Native `function_call` output items as `{call_id,name,arguments}`. */
export function extractFunctionCalls(envelope: unknown): PrismFunctionCall[] {
  const calls: PrismFunctionCall[] = [];
  for (const item of extractOutputItems(envelope)) {
    if (!isRecord(item) || item["type"] !== "function_call") continue;
    const callId = item["call_id"] ?? item["id"];
    calls.push({
      call_id: typeof callId === "string" ? callId : "",
      name: typeof item["name"] === "string" ? item["name"] : "",
      arguments:
        typeof item["arguments"] === "string"
          ? item["arguments"]
          : stringifyToolArguments(item["arguments"]),
    });
  }
  return calls;
}

/** Tool calls reported under `codex_live_progress.toolCalls` while pending. */
export function extractProgressToolCalls(envelope: unknown): PrismFunctionCall[] {
  if (!isRecord(envelope)) return [];
  let progress: unknown = envelope["codex_live_progress"];
  if (!isRecord(progress) && isRecord(envelope["response"])) {
    progress = envelope["response"]["codex_live_progress"];
  }
  if (!isRecord(progress)) return [];
  const raw = progress["toolCalls"] ?? progress["tool_calls"];
  if (!Array.isArray(raw)) return [];
  const calls: PrismFunctionCall[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const args = entry["arguments"] ?? entry["arguments_preview"];
    const callId = entry["call_id"] ?? entry["id"];
    calls.push({
      call_id: typeof callId === "string" ? callId : "",
      name: typeof entry["name"] === "string" ? entry["name"] : "",
      arguments: typeof args === "string" ? args : stringifyToolArguments(args),
    });
  }
  return calls;
}

/** Output calls plus any progress-only calls not already present. */
export function extractAllFunctionCalls(envelope: unknown): PrismFunctionCall[] {
  const output = extractFunctionCalls(envelope);
  const seen = new Set(output.map((call) => call.call_id).filter((id) => id.length > 0));
  for (const call of extractProgressToolCalls(envelope)) {
    if (call.call_id.length > 0 && seen.has(call.call_id)) continue;
    output.push(call);
  }
  return output;
}

/**
 * Inner error reason on a `completed` envelope (`response.status == "error"`,
 * `response.payload.reason`, `response.error.{reason,code}`, error items).
 */
export function innerErrorReason(envelope: unknown): string | undefined {
  if (!isRecord(envelope)) return undefined;
  const response = envelope["response"];
  if (!isRecord(response)) return undefined;
  let reason: unknown = response["error_reason"] ?? response["reason"];
  const error = response["error"];
  if (isRecord(error)) reason = reason ?? error["reason"] ?? error["code"];
  else if (typeof error === "string") reason = reason ?? error;
  const payload = response["payload"];
  if (isRecord(payload)) {
    reason = reason ?? payload["error_reason"] ?? payload["reason"] ?? payload["code"];
  }
  if (typeof reason === "string" && reason.length > 0) return reason;
  if (response["status"] === "error") return "error";
  const output = response["output"];
  if (Array.isArray(output)) {
    for (const item of output) {
      if (isRecord(item) && item["type"] === "error") {
        const code = item["reason"] ?? item["code"];
        return typeof code === "string" ? code : "error";
      }
    }
  }
  return undefined;
}

export function looksReconnecting(value: unknown): boolean {
  try {
    return JSON.stringify(value).includes("sandbox_reconnecting");
  } catch {
    return false;
  }
}

export type InterpretedWorkerResult =
  | { kind: "envelope"; envelope: Record<string, unknown> }
  | { kind: "completion"; completion: Record<string, unknown> };

function errorFromWorker(error: unknown, raw: unknown): PrismError {
  let message = "Prism worker reported an error";
  let code = "";
  let status: number | undefined;
  if (isRecord(error)) {
    if (typeof error["message"] === "string" && error["message"].length > 0)
      message = error["message"];
    const rawCode = error["code"] ?? error["type"];
    if (typeof rawCode === "string") code = rawCode;
    if (typeof error["status"] === "number") status = error["status"];
  } else if (typeof error === "string" && error.length > 0) {
    message = error;
  }
  const haystack = `${code} ${message}`.toLowerCase();
  // Checked FIRST: the upstream text for this case ("…Please submit prompt
  // again… Failed to launch Codex in sandbox") would otherwise match the
  // transient pattern and be resubmitted — doubling every oversized turn.
  if (code === "prism_request_too_large") {
    return new PrismError(
      `Prism rejected the turn as too large for its transport (${message}). ` +
        "Shorten the conversation or lower PRISM_MAX_INPUT_BYTES so the proxy compacts earlier.",
      413,
      "prism_request_too_large",
    );
  }
  if (haystack.includes("sandbox_reconnecting") || looksReconnecting(raw)) {
    return new PrismError(
      "Prism sandbox is reconnecting; open the Prism project tab until it shows Connected, then retry.",
      503,
      "sandbox_reconnecting",
    );
  }
  // Account-level usage cap: the worker classifies an inner 403 with a valid
  // session + synced sandbox as `prism_usage_limited`. Surface it as 429 with
  // an actionable message rather than a misleading "sign in again" 401.
  if (
    code === "prism_usage_limited" ||
    haystack.includes("prism_usage_limited") ||
    haystack.includes("limit ai use")
  ) {
    return new PrismError(
      `Prism temporarily limited AI use on this account (429). Wait for the limit to reset and retry; ${message}`,
      429,
      "prism_usage_limited",
    );
  }
  // Model allowlist / unsupported: must NOT fall through to transient classifier.
  if (
    code === "prism_unsupported_model" ||
    /unsupported assistant model/i.test(message) ||
    /unsupported assistant model/i.test(haystack)
  ) {
    return new PrismError(
      "Prism rejected this model as unsupported (not on the current Prism Codex allowlist). " +
        "No fallback or substitute model was attempted. Keep the logical model configured; retry when OpenAI restores it. " +
        `(detail: ${message})`,
      400,
      "prism_unsupported_model",
    );
  }
  if (code === "prism_backend_400") {
    return new PrismError(
      "Prism rejected the turn with HTTP 400. No alternate model was substituted. " +
        "If this model was recently removed from Prism allowlist, wait for restore or switch clients to an allowlisted model. " +
        `(detail: ${message})`,
      400,
      "prism_backend_400",
    );
  }

  if (
    status === 401 ||
    status === 403 ||
    /\b40[13]\b|unauthori[sz]ed|session expired|prism_session_expired/.test(haystack)
  ) {
    const limited =
      /limit AI use|temporarily/i.test(message) || /limit AI use|temporarily/i.test(haystack);
    const detail =
      message && message !== "Prism worker reported an error" ? ` ${message.slice(0, 400)}` : "";
    return new PrismError(
      limited
        ? "Prism AI use is temporarily limited (OpenAI banner). Wait and retry; UI may still work." +
            detail
        : "Prism Codex rejected the turn (401/403)." +
            detail +
            " If Prism UI works but headless fails, check the limit banner / re-auth.",
      limited ? 429 : 401,
      limited ? "prism_ai_limited" : "prism_session_expired",
    );
  }
  if (
    haystack.includes("deadline") ||
    haystack.includes("timeout") ||
    haystack.includes("timed out")
  ) {
    return new PrismError(`Prism worker gave up on the turn: ${message}`, 504, "prism_job_timeout");
  }
  if (TRANSIENT_WORKER_ERROR_RE.test(message)) {
    return new PrismError(`Prism transient error (retryable): ${message}`, 502, "prism_transient");
  }
  return new PrismError(`Prism worker error: ${message}`, 502, "prism_worker_error");
}

/**
 * Normalize a worker `complete` payload into either a Prism envelope or an
 * already OpenAI-shaped `chat.completion`; throws `PrismError` for worker
 * errors and unrecognized shapes.
 */
export function interpretWorkerResult(result: unknown): InterpretedWorkerResult {
  if (!isRecord(result)) {
    throw new PrismError("Prism worker returned a non-object result", 502, "prism_bad_envelope");
  }
  if (
    result["ok"] === false ||
    (result["ok"] !== true && (isRecord(result["error"]) || typeof result["error"] === "string"))
  ) {
    throw errorFromWorker(result["error"], result);
  }

  let candidate: Record<string, unknown> = result;
  const status = result["status"];
  const isTopLevelEnvelope =
    (status === "completed" || status === "started" || status === "pending") &&
    isRecord(result["response"]);
  if (!isTopLevelEnvelope) {
    for (const key of ["envelope", "response", "result", "completion", "data"]) {
      const inner = result[key];
      if (
        isRecord(inner) &&
        (inner["object"] === "chat.completion" ||
          "choices" in inner ||
          "response" in inner ||
          "status" in inner ||
          "output" in inner)
      ) {
        candidate = inner;
        break;
      }
    }
  }

  if (
    candidate["object"] === "chat.completion" ||
    (Array.isArray(candidate["choices"]) && candidate["choices"].length > 0)
  ) {
    return { kind: "completion", completion: candidate };
  }

  const candidateStatus = candidate["status"];
  if (
    candidateStatus === "completed" ||
    candidateStatus === "started" ||
    candidateStatus === "pending" ||
    isRecord(candidate["response"]) ||
    Array.isArray(candidate["output"])
  ) {
    let envelope = candidate;
    if (!("response" in envelope) && Array.isArray(envelope["output"])) {
      envelope = { status: "completed", response: candidate };
    }
    const reason = innerErrorReason(envelope);
    if (reason === "sandbox_reconnecting" || looksReconnecting(envelope["response"])) {
      throw new PrismError(
        "Prism sandbox is reconnecting; open the Prism project tab until it shows Connected, then retry.",
        503,
        "sandbox_reconnecting",
      );
    }
    if (reason !== undefined) {
      throw new PrismError(
        `Prism returned an error response: ${reason}`,
        502,
        "prism_bad_envelope",
      );
    }
    return { kind: "envelope", envelope };
  }

  throw new PrismError(
    "Prism worker returned an unrecognized result shape (expected a Prism envelope or chat.completion)",
    502,
    "prism_bad_envelope",
  );
}
