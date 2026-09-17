/**
 * Pure helpers for deriving Prism sandbox credentials.
 *
 * The Prism frontend acquires a sandbox by `POST /api/backend/1/new`
 * (`credentials: include`) and derives the `sandbox_url` / `sandbox_token`
 * that every `response_with_tools_start` turn carries in `metadata`. The
 * headless agent needs to reproduce that derivation exactly so a Model-Proxy
 * turn is indistinguishable from a UI turn.
 *
 * These functions are transcribed verbatim from the live Prism bundle so the
 * behaviour tracks the app:
 *
 *   normalizeSandboxProxyUrl(e):
 *     if (e.startsWith("s/"))  return "/" + e;
 *     if (e.startsWith("/s/")) return e;
 *     try { const u = new URL(e); if (u.pathname.startsWith("/s/")) return u.pathname + u.search; } catch {}
 *     return e;
 *
 *   sandbox.url = ensureTrailingSlash(new URL(normalizeSandboxProxyUrl(s.url), origin).toString())
 *   sandbox.sandboxToken = s.token
 *
 * Everything here is side-effect free and browser-free so it can be unit
 * tested and shared by the server and the headless agent. Never log the
 * returned token.
 */

export const PRISM_DEFAULT_ORIGIN = "https://prism.openai.com";

export interface SandboxCredentials {
  sandbox_url: string;
  sandbox_token: string;
  /** Best-effort extras captured for reconnect diagnostics (never the token). */
  sandbox_id?: string;
  sandbox_session_id?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Verbatim port of the Prism bundle's `normalizeSandboxProxyUrl`. */
export function normalizeSandboxProxyUrl(raw: string): string {
  if (raw.startsWith("s/")) return `/${raw}`;
  if (raw.startsWith("/s/")) return raw;
  try {
    const u = new URL(raw);
    if (u.pathname.startsWith("/s/")) return `${u.pathname}${u.search}`;
  } catch {
    /* not an absolute URL; fall through */
  }
  return raw;
}

/** Append a single trailing slash if missing (Prism `ensureTrailingSlash`). */
export function ensureTrailingSlash(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

/**
 * Resolve a raw sandbox proxy URL into the absolute, trailing-slash form the
 * Prism app stores as `sandbox.url` and forwards as `metadata.sandbox_url`.
 */
export function deriveSandboxUrl(rawUrl: string, origin: string = PRISM_DEFAULT_ORIGIN): string {
  const normalized = normalizeSandboxProxyUrl(rawUrl);
  let absolute = normalized;
  try {
    absolute = new URL(normalized, origin).toString();
  } catch {
    absolute = normalized;
  }
  return ensureTrailingSlash(absolute);
}

/**
 * Extract sandbox credentials from a variety of shapes:
 *   - a raw `/api/backend/1/new` response (`{url, token, sandbox_id, ...}`)
 *   - a `response_with_tools_start` metadata object (`{sandbox_url, sandbox_token}`)
 *   - a nested `{metadata: {...}}` / `{sandbox: {...}}` wrapper
 *
 * Returns `undefined` unless BOTH a url and token are present, so callers never
 * post half-populated credentials. `origin` normalizes relative proxy URLs.
 */
export function extractSandboxCredentials(
  input: unknown,
  origin: string = PRISM_DEFAULT_ORIGIN,
): SandboxCredentials | undefined {
  if (!isRecord(input)) return undefined;

  // Unwrap common nestings.
  const scopes: Record<string, unknown>[] = [input];
  for (const key of ["metadata", "sandbox", "data", "result", "response"]) {
    const nested = input[key];
    if (isRecord(nested)) scopes.push(nested);
  }

  for (const scope of scopes) {
    const token = firstString(scope["token"], scope["sandbox_token"], scope["sandboxToken"]);
    const rawUrl = firstString(scope["url"], scope["sandbox_url"], scope["sandboxUrl"]);
    if (token === undefined || rawUrl === undefined) continue;

    const creds: SandboxCredentials = {
      sandbox_url: deriveSandboxUrl(rawUrl, origin),
      sandbox_token: token,
    };
    const sandboxId = firstString(scope["sandbox_id"], scope["sandboxId"]);
    const sessionId = firstString(
      scope["sandbox_session_id"],
      scope["sandboxSessionId"],
      isRecord(scope["sandboxSession"]) ? scope["sandboxSession"]["id"] : undefined,
    );
    if (sandboxId !== undefined) creds.sandbox_id = sandboxId;
    if (sessionId !== undefined) creds.sandbox_session_id = sessionId;
    return creds;
  }
  return undefined;
}

