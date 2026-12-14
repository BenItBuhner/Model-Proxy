import type { Context } from "hono";

import type { Principal } from "../../storage/identity-store.ts";
import { envFlag } from "../../shared/utils.ts";

/**
 * Helpers shared by the OpenAI and Anthropic route pipelines (request
 * plumbing that is protocol-agnostic).
 */

/** Forward the opencode/zen affinity headers plus the caller's user agent. */
export function buildUpstreamExtraHeaders(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  const session = c.req.header("x-opencode-session") ?? c.req.header("x-session-affinity");
  if (session !== undefined && session.length > 0) headers["x-opencode-session"] = session;
  const opencodeRequest = c.req.header("x-opencode-request");
  if (opencodeRequest !== undefined && opencodeRequest.length > 0) {
    headers["x-opencode-request"] = opencodeRequest;
  }
  const opencodeClient = c.req.header("x-opencode-client");
  if (opencodeClient !== undefined && opencodeClient.length > 0) {
    headers["x-opencode-client"] = opencodeClient;
  }
  const project = c.req.header("x-opencode-project");
  if (project !== undefined && project.length > 0) headers["x-opencode-project"] = project;
  // kimi-web bridge controls (mode race|balance, account pin, supersede, job id); other upstreams ignore them.
  for (const name of ["x-kimi-mode", "x-kimi-account", "x-kimi-supersede", "x-kimi-job"]) {
    const value = c.req.header(name);
    if (value !== undefined && value.length > 0 && value.length <= 200) headers[name] = value;
  }
  const userAgent = c.req.header("user-agent");
  // Forward official client UAs (opencode/codex/grok-cli). Browser UAs forwarded
  // to CDN-fronted APIs (e.g. Groq) can trip Cloudflare Error 1010 signature bans.
  if (
    userAgent !== undefined &&
    userAgent.length > 0 &&
    /^(opencode\/|codex_cli|grok-cli\/|model-proxy\/)/i.test(userAgent)
  ) {
    headers["User-Agent"] = userAgent;
  }
  return headers;
}

/** Never captured: credentials and hop-by-hop transport headers. */
const UNCAPTURED_CLIENT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "accept-encoding",
  "upgrade",
  "keep-alive",
]);

/**
 * The inbound client's headers with credentials stripped. Only pooled
 * subscription transports read these (to pass a native client's own headers
 * through); ordinary providers keep using buildUpstreamExtraHeaders.
 */
export function captureClientHeaders(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (UNCAPTURED_CLIENT_HEADERS.has(name) || name.startsWith("cf-") || value.length > 4096)
      return;
    headers[name] = value;
  });
  return headers;
}

export function shouldPersistCompletion(modelOverride: boolean | undefined): boolean {
  if (modelOverride !== undefined) return modelOverride;
  return envFlag("PERSIST_COMPLETIONS") === true;
}

/**
 * Owners follow the model-level persistence override; regular users only get
 * completion logging when their account explicitly enables it.
 */
export function completionPersistenceForRequest(
  p: Principal | undefined,
  modelOverride: boolean | undefined,
): boolean | undefined {
  if (p === undefined || p.isOwner) return modelOverride;
  return p.completionLoggingEnabled === true;
}

export function fusionUsageFromTrace(trace: Record<string, unknown> | undefined):
  | {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    }
  | undefined {
  const costs = trace?.["costs"];
  if (!Array.isArray(costs) || costs.length === 0) return undefined;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  for (const entry of costs) {
    if (typeof entry !== "object" || entry === null) continue;
    const cost = entry as Record<string, unknown>;
    promptTokens += typeof cost["promptTokens"] === "number" ? cost["promptTokens"] : 0;
    completionTokens += typeof cost["completionTokens"] === "number" ? cost["completionTokens"] : 0;
    totalTokens += typeof cost["totalTokens"] === "number" ? cost["totalTokens"] : 0;
  }
  if (promptTokens <= 0 && completionTokens <= 0 && totalTokens <= 0) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}
