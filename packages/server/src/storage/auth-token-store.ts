import { createHash, randomBytes, randomUUID } from "node:crypto";

import { getOperationalDb } from "./operational-db.ts";

/**
 * Single-use secrets mailed or printed to a person: email verification,
 * password reset, and the first-run owner setup code. Only a SHA-256 of each
 * token is stored; issuing a new token of a purpose retires the user's older
 * ones, so only the latest link works.
 */

export type AuthTokenPurpose = "verify_email" | "reset_password" | "owner_setup";

export const TOKEN_TTL_MS: Record<AuthTokenPurpose, number> = {
  verify_email: 24 * 60 * 60 * 1000,
  reset_password: 60 * 60 * 1000,
  owner_setup: 7 * 24 * 60 * 60 * 1000,
};

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function issueAuthToken(purpose: AuthTokenPurpose, userId: string | undefined): string {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const db = getOperationalDb();
  db.transaction(() => {
    if (userId !== undefined) {
      db.query(
        `UPDATE auth_tokens SET used_at = $now
         WHERE user_id = $user AND purpose = $purpose AND used_at IS NULL`,
      ).run({ $now: now.toISOString(), $user: userId, $purpose: purpose });
    } else {
      db.query(
        `UPDATE auth_tokens SET used_at = $now
         WHERE user_id IS NULL AND purpose = $purpose AND used_at IS NULL`,
      ).run({ $now: now.toISOString(), $purpose: purpose });
    }
    db.query(
      `INSERT INTO auth_tokens (id, token_hash, purpose, user_id, expires_at, created_at)
       VALUES ($id, $hash, $purpose, $user, $expires, $now)`,
    ).run({
      $id: randomUUID(),
      $hash: hash(token),
      $purpose: purpose,
      $user: userId ?? null,
      $expires: new Date(now.getTime() + TOKEN_TTL_MS[purpose]).toISOString(),
      $now: now.toISOString(),
    });
  })();
  return token;
}

interface TokenRow {
  id: string;
  user_id: string | null;
  expires_at: string;
  used_at: string | null;
}

function lookup(purpose: AuthTokenPurpose, token: string): TokenRow | undefined {
  if (token.trim().length === 0) return undefined;
  const row = getOperationalDb()
    .query(
      `SELECT id, user_id, expires_at, used_at FROM auth_tokens
       WHERE token_hash = $hash AND purpose = $purpose`,
    )
    .get({ $hash: hash(token.trim()), $purpose: purpose }) as TokenRow | null;
  if (row === null || row.used_at !== null) return undefined;
  if (Date.parse(row.expires_at) <= Date.now()) return undefined;
  return row;
}

/** Whether a token is currently valid, without spending it. */
export function peekAuthToken(purpose: AuthTokenPurpose, token: string): boolean {
  return lookup(purpose, token) !== undefined;
}

/**
 * Spend a token. Returns the user it was issued for (`null` for user-less
 * tokens such as the owner setup code), or undefined when it is unknown,
 * used or expired.
 */
export function consumeAuthToken(
  purpose: AuthTokenPurpose,
  token: string,
): { userId: string | null } | undefined {
  const row = lookup(purpose, token);
  if (row === undefined) return undefined;
  const result = getOperationalDb()
    .query("UPDATE auth_tokens SET used_at = $now WHERE id = $id AND used_at IS NULL")
    .run({ $now: new Date().toISOString(), $id: row.id });
  if (result.changes !== 1) return undefined;
  return { userId: row.user_id };
}

/** Whether an unexpired, unused token of this purpose exists (any user). */
export function hasLiveAuthToken(purpose: AuthTokenPurpose): boolean {
  const row = getOperationalDb()
    .query(
      `SELECT 1 AS ok FROM auth_tokens
       WHERE purpose = $purpose AND used_at IS NULL AND expires_at > $now LIMIT 1`,
    )
    .get({ $purpose: purpose, $now: new Date().toISOString() });
  return row !== null;
}
