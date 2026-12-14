import { v } from "convex/values";

import { assertServer, mutation, query } from "./lib";

const role = v.union(v.literal("owner"), v.literal("admin"), v.literal("user"));

/** Record a key minted on an instance, together with its owner. */
export const upsert = mutation({
  args: {
    secret: v.string(),
    key: v.object({
      id: v.string(),
      keyHash: v.string(),
      keyPrefix: v.string(),
      keyLastFour: v.string(),
      label: v.string(),
      scopes: v.array(v.string()),
      createdAt: v.string(),
    }),
    user: v.object({
      id: v.string(),
      email: v.string(),
      role,
      externalId: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { secret, key, user }) => {
    assertServer(secret);
    const existingUser = await ctx.db
      .query("users")
      .withIndex("by_user_id", (q) => q.eq("userId", user.id))
      .first();
    const userFields = {
      userId: user.id,
      email: user.email,
      role: user.role,
      ...(user.externalId === undefined ? {} : { externalId: user.externalId }),
    };
    if (existingUser === null) await ctx.db.insert("users", userFields);
    else await ctx.db.patch(existingUser._id, userFields);

    const existingKey = await ctx.db
      .query("apiKeys")
      .withIndex("by_key_id", (q) => q.eq("keyId", key.id))
      .first();
    if (existingKey !== null) return { created: false };
    await ctx.db.insert("apiKeys", {
      keyId: key.id,
      keyHash: key.keyHash,
      keyPrefix: key.keyPrefix,
      keyLastFour: key.keyLastFour,
      label: key.label,
      scopes: key.scopes,
      createdAt: key.createdAt,
      status: "active",
      userId: user.id,
    });
    return { created: true };
  },
});

export const revoke = mutation({
  args: { secret: v.string(), keyId: v.string() },
  handler: async (ctx, { secret, keyId }) => {
    assertServer(secret);
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_key_id", (q) => q.eq("keyId", keyId))
      .first();
    if (key === null || key.status === "revoked") return { revoked: false };
    await ctx.db.patch(key._id, { status: "revoked", revokedAt: new Date().toISOString() });
    return { revoked: true };
  },
});

/** Resolve a key hash an instance has not seen; null when unknown. */
export const byHash = query({
  args: { secret: v.string(), keyHash: v.string() },
  handler: async (ctx, { secret, keyHash }) => {
    assertServer(secret);
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_hash", (q) => q.eq("keyHash", keyHash))
      .first();
    if (key === null) return null;
    const user = await ctx.db
      .query("users")
      .withIndex("by_user_id", (q) => q.eq("userId", key.userId))
      .first();
    if (user === null) return null;
    return {
      key: {
        id: key.keyId,
        keyPrefix: key.keyPrefix,
        keyLastFour: key.keyLastFour,
        label: key.label,
        scopes: key.scopes,
        createdAt: key.createdAt,
        status: key.status,
      },
      user: {
        id: user.userId,
        email: user.email,
        role: user.role,
        ...(user.externalId === undefined ? {} : { externalId: user.externalId }),
      },
    };
  },
});

/** Keys revoked at or after `since` (inclusive; re-applying a revocation is harmless). */
export const revokedSince = query({
  args: { secret: v.string(), since: v.string() },
  handler: async (ctx, { secret, since }) => {
    assertServer(secret);
    const rows = await ctx.db
      .query("apiKeys")
      .withIndex("by_revoked_at", (q) => q.gte("revokedAt", since))
      .take(500);
    return rows.map((row) => ({
      keyId: row.keyId,
      revokedAt: row.revokedAt,
    }));
  },
});
