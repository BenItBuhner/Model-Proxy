import {
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";

import schema from "./schema";

/**
 * Every function is public in Convex, so each one takes the shared
 * `MODEL_PROXY_CONTROL_SECRET` (set with `convex env set`) and refuses
 * calls without it. Only proxy servers hold the secret; browsers never talk
 * to these functions.
 */
export function assertServer(secret: string): void {
  const expected = process.env.MODEL_PROXY_CONTROL_SECRET;
  if (expected === undefined || expected.length < 24) {
    throw new Error("MODEL_PROXY_CONTROL_SECRET is not configured on this deployment");
  }
  if (!constantTimeEqual(secret, expected)) throw new Error("unauthorized");
}

function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function dayOf(timestamp: string): string {
  return timestamp.slice(0, 10);
}

// Typed builders, the same thing `convex codegen` writes to _generated/server.ts,
// kept here so the package typechecks without a deployment.

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
export const query = queryGeneric as QueryBuilder<DataModel, "public">;
export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
