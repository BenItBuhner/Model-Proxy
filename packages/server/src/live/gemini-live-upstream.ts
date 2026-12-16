import { substituteEnvVars } from "../shared/utils.ts";
import { providerConfigLoader } from "../config/provider-loader.ts";
import { parseRetryAfterHeader } from "../providers/upstream-fetch.ts";
import { classifyQuotaFailure, type ExhaustKind } from "./gemini-live-quota.ts";

const DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";

export const LIVE_INTERACTIONS_WS_PATH = "/v1beta/interactions/live";
export const BIDI_WS_PATH =
  "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export function geminiApiOrigin(): string {
  const override = process.env.GEMINI_LIVE_UPSTREAM_ORIGIN?.trim();
  if (override !== undefined && override.length > 0) return override.replace(/\/+$/, "");
  try {
    const base = substituteEnvVars(providerConfigLoader.loadProvider("gemini").endpoints.base_url);
    return new URL(base).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

export function geminiWebSocketOrigin(): string {
  const http = new URL(geminiApiOrigin());
  http.protocol = http.protocol === "https:" ? "wss:" : "ws:";
  return http.origin;
}

export function encodeResourceId(id: string): string {
  return id
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export interface UpstreamResult {
  status: number;
  body: string;
  contentType: string | null;
  retryAfterMs: number | undefined;
  quota: ExhaustKind | undefined;
}

export async function geminiJsonRequest(input: {
  method: "POST" | "DELETE";
  path: string;
  apiKey: string;
  body?: string;
  contentType?: string;
  timeoutMs?: number;
}): Promise<UpstreamResult> {
  const headers: Record<string, string> = {
    "x-goog-api-key": input.apiKey,
    Accept: "application/json, application/sdp, text/plain, */*",
  };
  if (input.body !== undefined) {
    headers["Content-Type"] = input.contentType ?? "application/json";
  }
  const response = await fetch(`${geminiApiOrigin()}${input.path}`, {
    method: input.method,
    headers,
    body: input.body,
    signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
  });
  const body = await response.text();
  const retrySeconds = parseRetryAfterHeader(response);
  return {
    status: response.status,
    body,
    contentType: response.headers.get("content-type"),
    retryAfterMs: retrySeconds !== undefined ? retrySeconds * 1000 : undefined,
    quota: classifyQuotaFailure(response.status, body),
  };
}

export function readInteractionId(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const field of ["id", "name", "interaction_id", "interactionId"]) {
      const value = parsed[field];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function readAuthToken(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const field of ["auth_token", "authToken", "token", "name"]) {
      const value = parsed[field];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length === 0) continue;
      if (trimmed.includes("auth_tokens/") || /^[a-f0-9]{16,}$/i.test(trimmed)) return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function forceStoreFalse(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, store: false };
}
