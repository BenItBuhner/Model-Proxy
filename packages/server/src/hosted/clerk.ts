/**
 * Clerk sign-in for the hosted profile.
 *
 * The browser signs in with Clerk's own components, then trades its Clerk
 * session token once for this server's session cookie
 * (`POST /v1/auth/clerk/exchange`). After that every admin request is the
 * same cookie check the local profile uses, so Clerk is never on the
 * request hot path, and inference traffic keeps using `mpu_` API keys.
 */

import { createClerkClient, verifyToken } from "@clerk/backend";

import { createLogger } from "../observability/logger.ts";
import {
  createExternalUser,
  findUserByEmail,
  findUserByExternalId,
  linkExternalIdentity,
  readSignupSettings,
  type StoredUser,
} from "../storage/identity-store.ts";
import { clerkSettings, ownerEmails } from "./profile.ts";

const log = createLogger("clerk");

export interface ClerkIdentity {
  /** Clerk user id (`user_…`). */
  userId: string;
  /**
   * The primary email, set only when the token itself says it is verified
   * (custom session-token claims `email` + `email_verified`). Otherwise the
   * server asks the Backend API, which reports verification status.
   */
  email: string | undefined;
}

type Verifier = (token: string) => Promise<ClerkIdentity | undefined>;
type EmailLookup = (clerkUserId: string) => Promise<string | undefined>;

let verifierOverride: Verifier | undefined;
let emailLookupOverride: EmailLookup | undefined;

export function setClerkForTests(options: { verify?: Verifier; email?: EmailLookup } = {}): void {
  verifierOverride = options.verify;
  emailLookupOverride = options.email;
}

/** Verify a Clerk session token; undefined when it is invalid or expired. */
export async function verifyClerkSessionToken(token: string): Promise<ClerkIdentity | undefined> {
  if (verifierOverride !== undefined) return verifierOverride(token);
  const settings = clerkSettings();
  if (settings === undefined) return undefined;
  let claims: { sub?: unknown; email?: unknown; email_verified?: unknown };
  try {
    claims = await verifyToken(token, {
      ...(settings.jwtKey === undefined ? {} : { jwtKey: settings.jwtKey }),
      ...(settings.secretKey === undefined ? {} : { secretKey: settings.secretKey }),
      ...(settings.authorizedParties === undefined
        ? {}
        : { authorizedParties: settings.authorizedParties }),
    });
  } catch (err) {
    // `token-*` reasons are a bad, expired or foreign token: the caller's
    // problem (401). Anything else (JWKS fetch, misconfiguration) is ours.
    const reason = (err as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.startsWith("token-")) {
      log.info("clerk token rejected", { reason });
      return undefined;
    }
    throw err;
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) return undefined;
  // Custom session-token claims (`"email": "{{user.primary_email_address}}"`,
  // `"email_verified": "{{user.email_verified}}"`) save the Backend API lookup
  // below. An email claim without a positive verification claim is ignored:
  // an unverified address must never claim or link to an account.
  const verified = claims.email_verified === true || claims.email_verified === "true";
  const email =
    verified && typeof claims.email === "string" && claims.email.includes("@")
      ? claims.email
      : undefined;
  return { userId: claims.sub, email };
}

async function lookupEmail(clerkUserId: string): Promise<string | undefined> {
  if (emailLookupOverride !== undefined) return emailLookupOverride(clerkUserId);
  const settings = clerkSettings();
  if (settings?.secretKey === undefined) return undefined;
  const client = createClerkClient({ secretKey: settings.secretKey });
  const user = await client.users.getUser(clerkUserId);
  const primary =
    user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId) ??
    user.emailAddresses[0];
  // Only a verified address may claim (or be linked to) an account.
  if (primary?.verification?.status !== "verified") return undefined;
  return primary.emailAddress;
}

export type ClerkLinkResult =
  | { ok: true; user: StoredUser; created: boolean }
  | { ok: false; status: 403 | 502; code: string; message: string };

/**
 * Map a Clerk identity to the local user row: by Clerk id, then by email (an
 * account that predates Clerk keeps its keys and usage), else a new row when
 * the signup policy admits it.
 */
export async function linkClerkUser(identity: ClerkIdentity): Promise<ClerkLinkResult> {
  const linked = findUserByExternalId(identity.userId);
  if (linked !== undefined) {
    if (linked.status !== "active") {
      return { ok: false, status: 403, code: "user_disabled", message: "This account is disabled" };
    }
    return { ok: true, user: linked, created: false };
  }

  let email = identity.email?.toLowerCase();
  if (email === undefined) {
    try {
      email = (await lookupEmail(identity.userId))?.toLowerCase();
    } catch (err) {
      log.warn("clerk email lookup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ok: false,
        status: 502,
        code: "clerk_unavailable",
        message: "Could not confirm your email with Clerk. Try again shortly.",
      };
    }
  }
  if (email === undefined) {
    return {
      ok: false,
      status: 403,
      code: "email_unverified",
      message: "Your Clerk account has no verified email address",
    };
  }

  const existing = findUserByEmail(email);
  if (existing !== undefined) {
    if (existing.status !== "active") {
      return { ok: false, status: 403, code: "user_disabled", message: "This account is disabled" };
    }
    linkExternalIdentity(existing.id, identity.userId);
    return { ok: true, user: { ...existing, externalId: identity.userId }, created: false };
  }

  // Only an email listed in MODEL_PROXY_OWNER_EMAILS ever becomes owner
  // through Clerk. With no list, nobody is promoted automatically: on a
  // public instance "first sign-in wins" would hand the server to whoever
  // finds it first.
  const listedOwner = ownerEmails().includes(email);
  if (!listedOwner && !readSignupSettings().openSignupEnabled) {
    return {
      ok: false,
      status: 403,
      code: "signup_closed",
      message: "Sign-ups are closed on this proxy. Ask the owner to open them.",
    };
  }
  const user = createExternalUser({
    email,
    externalId: identity.userId,
    role: listedOwner ? "owner" : "user",
  });
  log.info("clerk user linked", { userId: user.id, role: user.role });
  return { ok: true, user, created: true };
}
