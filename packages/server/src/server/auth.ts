import { timingSafeEqual } from "node:crypto";

import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";

import { controlPlaneActive, resolveRemoteApiKey } from "../hosted/control-plane.ts";
import { createLogger } from "../observability/logger.ts";
import {
  adminKeyPrincipal,
  authenticateApiKey,
  authenticateSessionToken,
  noAuthPrincipal,
  type Principal,
} from "../storage/identity-store.ts";

const log = createLogger("auth");
export const SESSION_COOKIE = "mp_session";

function clientApiKey(): string | undefined {
  const raw = process.env.CLIENT_API_KEY;
  if (raw === undefined || raw.trim() === "") return undefined;
  return raw.trim();
}

/**
 * Auth is on when an admin key exists (older installs) or the server runs
 * with `MODEL_PROXY_AUTH=on` — which `serve` sets by default, so a fresh
 * install is locked to accounts from the first request. Only an explicit
 * `MODEL_PROXY_AUTH=off` (local development) runs without auth.
 */
export function isAuthConfigured(): boolean {
  const mode = process.env.MODEL_PROXY_AUTH?.trim().toLowerCase();
  if (mode === "off") return false;
  return clientApiKey() !== undefined || mode === "on" || mode === "required";
}

/** The optional break-glass admin key (`CLIENT_API_KEY`), for automation. */
export function hasAdminKey(): boolean {
  return clientApiKey() !== undefined;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Timing-safe comparison for an attacker-supplied key against the configured one. */
export function verifyApiKeyString(presented: string): boolean {
  if (!isAuthConfigured()) return true;
  const expected = clientApiKey();
  if (expected === undefined || presented.length === 0) return false;
  return constantTimeEquals(presented, expected);
}

function extractPresented(c: Context): string | undefined {
  const authHeader = c.req.header("authorization") ?? c.req.header("Authorization");
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1] !== undefined && match[1].length > 0) {
      return match[1].trim();
    }
  }
  const xApi = c.req.header("x-api-key") ?? c.req.header("X-API-Key");
  if (xApi !== undefined && xApi.length > 0) return xApi.trim();
  return undefined;
}

export function verifyClientApiKey(c: Context): boolean {
  if (!isAuthConfigured()) {
    // Auth disabled entirely - only for local dev.
    log.warn("auth is DISABLED (no CLIENT_API_KEY and MODEL_PROXY_AUTH is not on)");
    return true;
  }
  const expected = clientApiKey();
  if (expected === undefined) return false;
  const presented = extractPresented(c);
  if (presented === undefined) return false;
  return constantTimeEquals(presented, expected);
}

export function authenticateRequest(
  c: Context,
  options: { allowSession?: boolean } = {},
): Principal | undefined {
  const expected = clientApiKey();
  if (options.allowSession) {
    const sessionPrincipal = authenticateSession(c);
    if (sessionPrincipal !== undefined) return sessionPrincipal;
  }

  const presented = extractPresented(c);
  const userPrincipal = authenticateApiKey(presented);
  if (userPrincipal !== undefined) return userPrincipal;

  if (!isAuthConfigured()) {
    log.warn("auth is DISABLED (no CLIENT_API_KEY and MODEL_PROXY_AUTH is not on)");
    return noAuthPrincipal();
  }
  if (
    expected !== undefined &&
    presented !== undefined &&
    constantTimeEquals(presented, expected)
  ) {
    return adminKeyPrincipal();
  }
  return undefined;
}

function authenticateSession(c: Context): Principal | undefined {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie === undefined) return undefined;
  return authenticateSessionToken(cookie);
}

export function isSessionValid(c: Context): boolean {
  if (!isAuthConfigured()) return true;
  return authenticateSession(c) !== undefined;
}

/** Peer address for throttling; "local" when there is no socket (tests, in-process calls). */
export function clientAddress(c: Context): string {
  try {
    const server = c.env as
      { requestIP?: (req: Request) => { address: string } | null } | undefined;
    return server?.requestIP?.(c.req.raw)?.address ?? "local";
  } catch {
    return "local";
  }
}

export function principal(c: Context): Principal | undefined {
  return c.get("principal");
}

export function requireAuth(options: { allowSession?: boolean } = {}): MiddlewareHandler {
  return async (c, next) => {
    let authenticated = authenticateRequest(c, options);
    if (authenticated === undefined && controlPlaneActive()) {
      // A key minted on another instance: ask the control plane once, then
      // it is served from the local database like any other key.
      const presented = extractPresented(c);
      if (presented !== undefined && (await resolveRemoteApiKey(presented))) {
        authenticated = authenticateRequest(c, options);
      }
    }
    if (authenticated === undefined) {
      return c.json(
        {
          error: {
            message: "Unauthorized: missing or invalid API key",
            type: "authentication_error",
          },
        },
        401,
      );
    }
    c.set("principal", authenticated);
    await next();
    return;
  };
}
