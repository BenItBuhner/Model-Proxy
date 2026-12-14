import { v } from "convex/values";

import { assertServer, dayOf, mutation, query } from "./lib";

const usageEvent = v.object({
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
});

/** Batch insert from a proxy instance. Re-sent batches are ignored row by row. */
export const ingest = mutation({
  args: { secret: v.string(), events: v.array(usageEvent) },
  handler: async (ctx, { secret, events }) => {
    assertServer(secret);
    let inserted = 0;
    for (const event of events) {
      const seen = await ctx.db
        .query("usage")
        .withIndex("by_request", (q) =>
          q.eq("requestId", event.requestId).eq("instance", event.instance),
        )
        .first();
      if (seen !== null) continue;
      await ctx.db.insert("usage", event);
      inserted += 1;

      const day = dayOf(event.timestamp);
      const userId = event.userId ?? "_anonymous";
      const model = event.resolvedModel ?? event.requestedModel;
      const failed = event.responseStatus !== undefined && event.responseStatus >= 400 ? 1 : 0;
      const rollup = await ctx.db
        .query("usageDaily")
        .withIndex("by_day_user_model", (q) =>
          q.eq("day", day).eq("userId", userId).eq("model", model),
        )
        .first();
      if (rollup === null) {
        await ctx.db.insert("usageDaily", {
          day,
          userId,
          model,
          requests: 1,
          errors: failed,
          promptTokens: event.promptTokens,
          completionTokens: event.completionTokens,
          costUsd: event.costUsd,
        });
      } else {
        await ctx.db.patch(rollup._id, {
          requests: rollup.requests + 1,
          errors: rollup.errors + failed,
          promptTokens: rollup.promptTokens + event.promptTokens,
          completionTokens: rollup.completionTokens + event.completionTokens,
          costUsd: rollup.costUsd + event.costUsd,
        });
      }
    }
    return { inserted };
  },
});

/** Daily totals for one user (or every user when userId is omitted) since a day. */
export const daily = query({
  args: { secret: v.string(), sinceDay: v.string(), userId: v.optional(v.string()) },
  handler: async (ctx, { secret, sinceDay, userId }) => {
    assertServer(secret);
    if (userId !== undefined) {
      return ctx.db
        .query("usageDaily")
        .withIndex("by_user_day", (q) => q.eq("userId", userId).gte("day", sinceDay))
        .collect();
    }
    return ctx.db
      .query("usageDaily")
      .withIndex("by_day_user_model", (q) => q.gte("day", sinceDay))
      .collect();
  },
});
