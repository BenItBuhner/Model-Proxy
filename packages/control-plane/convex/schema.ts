import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Control-plane tables. Nothing here holds prompt or completion content or a
 * raw API key: usage is counts and cost, keys are SHA-256 hashes.
 */
export default defineSchema({
  /** One row per finished request, idempotent on (requestId, instance). */
  usage: defineTable({
    requestId: v.string(),
    instance: v.string(),
    timestamp: v.string(),
    userId: v.optional(v.string()),
    apiKeyId: v.optional(v.string()),
    endpoint: v.string(),
    requestedModel: v.string(),
    resolvedProvider: v.optional(v.string()),
    resolvedModel: v.optional(v.string()),
    responseStatus: v.optional(v.number()),
    responseTimeMs: v.optional(v.number()),
    promptTokens: v.number(),
    completionTokens: v.number(),
    cacheReadTokens: v.number(),
    cacheCreationTokens: v.number(),
    costUsd: v.number(),
  })
    .index("by_request", ["requestId", "instance"])
    .index("by_user_time", ["userId", "timestamp"]),

  /** Per-day, per-user, per-model totals across every instance. */
  usageDaily: defineTable({
    day: v.string(),
    userId: v.string(),
    model: v.string(),
    requests: v.number(),
    errors: v.number(),
    promptTokens: v.number(),
    completionTokens: v.number(),
    costUsd: v.number(),
  })
    .index("by_day_user_model", ["day", "userId", "model"])
    .index("by_user_day", ["userId", "day"]),

  /** The shared key directory: any instance can authenticate any key. */
  apiKeys: defineTable({
    keyId: v.string(),
    keyHash: v.string(),
    keyPrefix: v.string(),
    keyLastFour: v.string(),
    label: v.string(),
    scopes: v.array(v.string()),
    createdAt: v.string(),
    status: v.union(v.literal("active"), v.literal("revoked")),
    revokedAt: v.optional(v.string()),
    userId: v.string(),
  })
    .index("by_hash", ["keyHash"])
    .index("by_key_id", ["keyId"])
    .index("by_revoked_at", ["revokedAt"]),

  /** Just enough of each user for another instance to recreate the row. */
  users: defineTable({
    userId: v.string(),
    email: v.string(),
    role: v.union(v.literal("owner"), v.literal("admin"), v.literal("user")),
    externalId: v.optional(v.string()),
  }).index("by_user_id", ["userId"]),
});
