import { createHash } from "node:crypto";

import type { Principal } from "../storage/identity-store.ts";

/**
 * Per-request context the subscription pool needs to pick an account: who is
 * asking (accounts are private), which conversation this is (cache affinity),
 * and which client sent it (Claude subscriptions only serve Claude Code).
 */
export interface PoolScope {
  principal: Principal | undefined;
  sessionKey: string | undefined;
  clientUserAgent: string | undefined;
}

const SESSION_HEADERS = [
  "x-claude-code-session-id",
  "session_id",
  "x-session-id",
  "x-session-affinity",
  "x-opencode-session",
  "conversation_id",
];

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/**
 * Stable conversation identity, most explicit first: client session headers,
 * `prompt_cache_key`, Claude Code's `metadata.user_id` (which embeds its
 * session id), `conversation_id`, then a hash of the first conversational
 * item so header-less clients still stick to one account.
 */
export function deriveSessionKey(
  headers: Record<string, string> | undefined,
  body: Record<string, unknown>,
): string | undefined {
  const lowered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) lowered[key.toLowerCase()] = value;
  for (const name of SESSION_HEADERS) {
    const value = str(lowered[name]);
    if (value !== undefined) return `h:${hash(value)}`;
  }
  const cacheKey = str(body["prompt_cache_key"]);
  if (cacheKey !== undefined) return `p:${hash(cacheKey)}`;
  const metadata = body["metadata"];
  if (typeof metadata === "object" && metadata !== null) {
    const userId = str((metadata as Record<string, unknown>)["user_id"]);
    if (userId !== undefined) return `m:${hash(userId)}`;
  }
  const conversation = str(body["conversation_id"]);
  if (conversation !== undefined) return `c:${hash(conversation)}`;
  const first = firstItem(body);
  if (first !== undefined) return `f:${hash(first)}`;
  return undefined;
}

function firstItem(body: Record<string, unknown>): string | undefined {
  const system = body["system"] ?? body["instructions"];
  const list = Array.isArray(body["messages"])
    ? body["messages"]
    : Array.isArray(body["input"])
      ? body["input"]
      : undefined;
  const firstUser = list?.find(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as Record<string, unknown>)["role"] === "user",
  );
  if (firstUser === undefined && system === undefined) return undefined;
  try {
    return JSON.stringify([system ?? null, firstUser ?? null]).slice(0, 64_000);
  } catch {
    return undefined;
  }
}

export function isClaudeCodeClient(userAgent: string | undefined): boolean {
  return userAgent !== undefined && /^claude-cli\//i.test(userAgent);
}
