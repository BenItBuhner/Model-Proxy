import type { Context } from "hono";

import { controlPlaneActive, resolveRemoteApiKey } from "../hosted/control-plane.ts";
import type { Principal } from "../storage/identity-store.ts";
import {
  adminKeyPrincipal,
  authenticateApiKey,
  noAuthPrincipal,
} from "../storage/identity-store.ts";
import {
  authenticateRequest,
  hasAdminKey,
  isAuthConfigured,
  verifyApiKeyString,
} from "../server/auth.ts";
import { sessionForAuthToken } from "./gemini-live-sessions.ts";

function bearer(header: string | null | undefined): string | undefined {
  if (header === null || header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token.length > 0 ? token : undefined;
}

function acceptPresented(presented: string | undefined): Principal | undefined {
  if (presented === undefined || presented.length === 0) return undefined;
  const user = authenticateApiKey(presented);
  if (user !== undefined) return user;
  if (isAuthConfigured() && hasAdminKey() && verifyApiKeyString(presented)) {
    return adminKeyPrincipal();
  }
  return undefined;
}

function queryCredential(url: URL): string | undefined {
  const apiKey = url.searchParams.get("api_key") ?? url.searchParams.get("key");
  if (apiKey !== null && apiKey.trim().length > 0) return apiKey.trim();
  return undefined;
}

/**
 * Model-Proxy credentials for Live clients. Gemini SDKs send `x-goog-api-key`
 * or `?key=`; browser sockets cannot set headers and use `?api_key=`.
 * A minted interaction `auth_token` is accepted as that interaction's owner.
 */
export function principalFromLiveRequest(req: Request): Principal | undefined {
  const url = new URL(req.url);
  const presented = [
    bearer(req.headers.get("authorization")),
    headerValue(req, "x-api-key"),
    headerValue(req, "x-goog-api-key"),
    queryCredential(url),
  ];
  for (const candidate of presented) {
    const principal = acceptPresented(candidate);
    if (principal !== undefined) return principal;
  }

  const authToken = url.searchParams.get("auth_token");
  const session = sessionForAuthToken(authToken);
  if (session !== undefined) {
    const principal = tokenPrincipal(session.ownerId);
    principal.scopes = ["inference", `interaction:${session.id}`];
    return principal;
  }

  if (!isAuthConfigured()) return noAuthPrincipal();
  return undefined;
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers.get(name);
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Set when the caller presented an interaction-scoped ephemeral token. */
export function boundInteractionId(principal: Principal | undefined): string | undefined {
  const scope = principal?.scopes.find((item) => item.startsWith("interaction:"));
  if (scope === undefined) return undefined;
  const id = scope.slice("interaction:".length);
  return id.length > 0 ? id : undefined;
}

function tokenPrincipal(ownerId: string): Principal {
  const breakGlass = ownerId === "admin-key-owner" || ownerId === "no-auth-owner";
  return {
    id: ownerId,
    userId: breakGlass ? undefined : ownerId,
    apiKeyId: undefined,
    email: undefined,
    role: breakGlass ? "owner" : "user",
    isOwner: breakGlass,
    scopes: ["inference"],
    authMethod: breakGlass ? (ownerId === "no-auth-owner" ? "no-auth" : "admin-key") : "api-key",
    ownerBypass: breakGlass,
    completionLoggingEnabled: false,
  };
}

export async function authenticateLiveContext(c: Context): Promise<Principal | undefined> {
  const sessionPrincipal = authenticateRequest(c, { allowSession: true });
  if (sessionPrincipal !== undefined && isAuthConfigured()) {
    // Session cookies win. API-key failures fall through so `x-goog-api-key`
    // still works when Authorization is absent. A resolved session is enough.
    if (sessionPrincipal.authMethod === "session") return sessionPrincipal;
  }

  const direct = principalFromLiveRequest(c.req.raw);
  if (direct !== undefined) return direct;

  if (controlPlaneActive()) {
    const url = new URL(c.req.url);
    const presented =
      bearer(c.req.header("authorization")) ??
      c.req.header("x-api-key") ??
      c.req.header("x-goog-api-key") ??
      queryCredential(url);
    if (presented !== undefined && (await resolveRemoteApiKey(presented))) {
      return principalFromLiveRequest(c.req.raw);
    }
  }
  return undefined;
}
