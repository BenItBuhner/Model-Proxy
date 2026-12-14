/**
 * Deployment profile.
 *
 * - **local** (default): accounts, sessions, keys and usage live in the
 *   instance's SQLite database; sign-up is email + password with
 *   verification, and mail goes over SMTP or to the console/outbox.
 * - **hosted**: Clerk owns sign-up and sign-in (email + password,
 *   verification, social, MFA — whatever the Clerk app enables); a Convex
 *   deployment is the shared control plane for usage and the API-key
 *   directory, so several proxy instances behave as one service. The request
 *   hot path still reads only the local database; Convex is consulted on a
 *   key miss and written to in batches.
 *
 * Either half of the hosted profile can be enabled on its own: Clerk without
 * Convex is a single-instance deployment with managed sign-in; Convex without
 * Clerk shares keys and usage between local-auth instances.
 */

function env(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw === undefined || raw === "" ? undefined : raw;
}

export interface ClerkSettings {
  publishableKey: string;
  /** Backend API key: used for the JWKS fetch and user lookups. */
  secretKey: string | undefined;
  /** PEM public key: verify session tokens with no network call. */
  jwtKey: string | undefined;
  /** Origins allowed to have minted the token (the `azp` claim). */
  authorizedParties: string[] | undefined;
}

export interface ConvexSettings {
  url: string;
  /** Shared secret; the Convex functions refuse calls without it. */
  secret: string;
  /** Names this instance in usage rows. */
  instance: string;
}

function list(name: string): string[] | undefined {
  const raw = env(name);
  if (raw === undefined) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function clerkSettings(): ClerkSettings | undefined {
  const publishableKey = env("CLERK_PUBLISHABLE_KEY");
  if (publishableKey === undefined) return undefined;
  const secretKey = env("CLERK_SECRET_KEY");
  const jwtKey = env("CLERK_JWT_KEY");
  if (secretKey === undefined && jwtKey === undefined) {
    throw new Error(
      "CLERK_PUBLISHABLE_KEY is set but neither CLERK_SECRET_KEY nor CLERK_JWT_KEY is: " +
        "the server cannot verify Clerk session tokens",
    );
  }
  return {
    publishableKey,
    secretKey,
    jwtKey: jwtKey?.replace(/\\n/g, "\n"),
    authorizedParties: list("CLERK_AUTHORIZED_PARTIES"),
  };
}

export function convexSettings(): ConvexSettings | undefined {
  const url = env("CONVEX_URL");
  if (url === undefined) return undefined;
  const secret = env("MODEL_PROXY_CONTROL_SECRET");
  if (secret === undefined || secret.length < 24) {
    throw new Error(
      "CONVEX_URL is set but MODEL_PROXY_CONTROL_SECRET is missing or shorter than 24 characters",
    );
  }
  return { url, secret, instance: env("MODEL_PROXY_INSTANCE") ?? "default" };
}

export type AuthProviderName = "local" | "clerk";

export function authProvider(): AuthProviderName {
  return env("CLERK_PUBLISHABLE_KEY") === undefined ? "local" : "clerk";
}

/** Emails that become owners on first sign-in through Clerk. */
export function ownerEmails(): string[] {
  return (list("MODEL_PROXY_OWNER_EMAILS") ?? []).map((email) => email.toLowerCase());
}
