/**
 * Convex control plane for the hosted profile.
 *
 * What it does, and why it never slows a request down:
 *
 * - **Usage sink** — finished requests are queued in memory and written to
 *   Convex in batches (`usage:ingest`) on a timer. A Convex outage only
 *   delays rows; the queue is bounded and the oldest rows are dropped first.
 * - **Key directory** — keys minted or revoked here are mirrored to Convex
 *   (`apiKeys:upsert` / `apiKeys:revoke`). A key this instance has never
 *   seen is looked up once (`apiKeys:byHash`), copied into the local
 *   database with its user, and served locally from then on. Unknown hashes
 *   are cached negatively so a bad key can't make every request call out;
 *   a failed lookup (Convex unreachable) is cached briefly for the same
 *   reason.
 * - **Revocation sync** — revocations made on other instances are pulled on
 *   the same timer (`apiKeys:revokedSince`). The first sync after start
 *   reads the whole feed, so keys revoked while this instance was down are
 *   revoked here too before the cursor moves forward.
 *
 * Only metadata crosses the wire: token counts, cost, model, status, and
 * SHA-256 key hashes. Prompts, completions and raw keys never leave.
 */

import type { RequestLogRecord } from "@model-proxy/contracts/api/log-records.ts";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

import { createLogger } from "../observability/logger.ts";
import {
  apiKeyHash,
  createExternalUser,
  createUser,
  findUserByEmail,
  findUserByExternalId,
  getUser,
  importReplicatedApiKey,
  onApiKeyChange,
  revokeReplicatedApiKey,
  type ApiKeyChange,
  type UserRole,
} from "../storage/identity-store.ts";
import { convexSettings, type ConvexSettings } from "./profile.ts";

const log = createLogger("control-plane");

/** The two calls the control plane needs; Convex in production, a fake in tests. */
export interface ControlPlaneClient {
  query(name: string, args: Record<string, unknown>): Promise<unknown>;
  mutation(name: string, args: Record<string, unknown>): Promise<unknown>;
}

function convexClient(settings: ConvexSettings): ControlPlaneClient {
  const client = new ConvexHttpClient(settings.url);
  return {
    query: (name, args) => client.query(makeFunctionReference<"query">(name), args),
    mutation: (name, args) => client.mutation(makeFunctionReference<"mutation">(name), args),
  };
}

export interface UsageEvent {
  requestId: string;
  instance: string;
  timestamp: string;
  userId?: string;
  apiKeyId?: string;
  endpoint: string;
  requestedModel: string;
  resolvedProvider?: string;
  resolvedModel?: string;
  responseStatus?: number;
  responseTimeMs?: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

export interface RemoteApiKey {
  key: {
    id: string;
    keyPrefix: string;
    keyLastFour: string;
    label: string;
    scopes: string[];
    createdAt: string;
    status: "active" | "revoked";
  };
  user: { id: string; email: string; role: UserRole; externalId?: string };
}

const FLUSH_INTERVAL_MS = 5_000;
const MAX_BATCH = 200;
const MAX_QUEUE = 10_000;
const NEGATIVE_TTL_MS = 60_000;
/** A lookup that failed (Convex down) is not retried for this long. */
const ERROR_TTL_MS = 15_000;
/** Time `stopControlPlane` spends flushing before it gives up on the queue. */
const SHUTDOWN_FLUSH_MS = 4_000;
/** Start of the revocation feed: a fresh instance reads all of it once. */
const FEED_START = new Date(0).toISOString();
const MAX_NEGATIVE = 10_000;

interface State {
  settings: ConvexSettings;
  client: ControlPlaneClient;
  queue: UsageEvent[];
  dropped: number;
  negative: Map<string, number>;
  inflightLookups: Map<string, Promise<boolean>>;
  revokedCursor: string;
  timer: ReturnType<typeof setInterval> | undefined;
  unsubscribe: () => void;
  flushing: Promise<void> | undefined;
}

let state: State | undefined;

export function controlPlaneActive(): boolean {
  return state !== undefined;
}

/**
 * Start the control plane when `CONVEX_URL` is configured. `client` and
 * `settings` are injectable for tests; `timer: false` leaves flushing to the
 * caller.
 */
export function startControlPlane(
  options: { client?: ControlPlaneClient; settings?: ConvexSettings; timer?: boolean } = {},
): boolean {
  if (state !== undefined) return true;
  const settings = options.settings ?? convexSettings();
  if (settings === undefined) return false;
  const client = options.client ?? convexClient(settings);
  const unsubscribe = onApiKeyChange((change) => mirrorKeyChange(change));
  state = {
    settings,
    client,
    queue: [],
    dropped: 0,
    negative: new Map(),
    inflightLookups: new Map(),
    revokedCursor: FEED_START,
    timer: undefined,
    unsubscribe,
    flushing: undefined,
  };
  if (options.timer !== false) {
    state.timer = setInterval(() => void tick(), FLUSH_INTERVAL_MS);
    state.timer.unref?.();
    // Catch up on revocations made while this instance was down, now rather
    // than at the first tick.
    void syncRevocations();
  }
  log.info("convex control plane on", { instance: settings.instance });
  return true;
}

/** Flush what is queued, then stop. Safe to call when it never started. */
export async function stopControlPlane(): Promise<void> {
  const current = state;
  if (current === undefined) return;
  if (current.timer !== undefined) clearInterval(current.timer);
  current.unsubscribe();
  await flushUsage({ deadlineMs: Date.now() + SHUTDOWN_FLUSH_MS });
  const lost = current.queue.length + current.dropped;
  if (lost > 0) {
    log.warn("usage rows not delivered to convex before shutdown", { dropped: lost });
  }
  state = undefined;
}

async function tick(): Promise<void> {
  await flushUsage();
  await syncRevocations();
}

// ---------------------------------------------------------------------------
// Usage sink
// ---------------------------------------------------------------------------

export function enqueueUsage(record: RequestLogRecord): void {
  const current = state;
  if (current === undefined) return;
  current.queue.push({
    requestId: record.requestId,
    instance: current.settings.instance,
    timestamp: record.completedAt ?? record.timestamp,
    ...(record.userId === undefined ? {} : { userId: record.userId }),
    ...(record.apiKeyId === undefined ? {} : { apiKeyId: record.apiKeyId }),
    endpoint: record.endpoint,
    requestedModel: record.requestedModel,
    ...(record.resolvedProvider === undefined ? {} : { resolvedProvider: record.resolvedProvider }),
    ...(record.resolvedModel === undefined ? {} : { resolvedModel: record.resolvedModel }),
    ...(record.responseStatus === undefined ? {} : { responseStatus: record.responseStatus }),
    ...(record.responseTimeMs === undefined ? {} : { responseTimeMs: record.responseTimeMs }),
    promptTokens: record.promptTokens ?? 0,
    completionTokens: record.completionTokens ?? 0,
    cacheReadTokens: record.cacheReadTokens ?? 0,
    cacheCreationTokens: record.cacheCreationTokens ?? 0,
    costUsd: record.userCostUsd ?? 0,
  });
  if (current.queue.length > MAX_QUEUE) {
    const excess = current.queue.length - MAX_QUEUE;
    current.queue.splice(0, excess);
    current.dropped += excess;
  }
}

/**
 * Send queued usage in batches; rows that fail go back to the front of the
 * queue. On the timer a failure ends the flush (the next tick retries). With
 * a `deadlineMs` (shutdown) every remaining batch still gets one attempt
 * while time is left, so one failed batch doesn't strand the rest.
 */
export async function flushUsage(options: { deadlineMs?: number } = {}): Promise<void> {
  const current = state;
  if (current === undefined) return;
  if (current.flushing !== undefined) {
    await current.flushing;
    if (options.deadlineMs === undefined || current.queue.length === 0) return;
  }
  const deadline = options.deadlineMs;
  current.flushing = (async () => {
    const failed: UsageEvent[] = [];
    try {
      while (current.queue.length > 0) {
        if (deadline !== undefined && Date.now() >= deadline) break;
        const batch = current.queue.splice(0, MAX_BATCH);
        try {
          await current.client.mutation("usage:ingest", {
            secret: current.settings.secret,
            events: batch,
          });
        } catch (err) {
          log.warn("usage flush failed; will retry", {
            queued: current.queue.length + failed.length + batch.length,
            error: err instanceof Error ? err.message : String(err),
          });
          if (deadline === undefined) {
            current.queue.unshift(...batch);
            return;
          }
          failed.push(...batch);
        }
      }
      if (current.dropped > 0) {
        log.warn("usage rows dropped while convex was unreachable", { dropped: current.dropped });
        current.dropped = 0;
      }
    } finally {
      if (failed.length > 0) current.queue.unshift(...failed);
      current.flushing = undefined;
    }
  })();
  return current.flushing;
}

export function queuedUsageForTests(): UsageEvent[] {
  return state?.queue.slice() ?? [];
}

// ---------------------------------------------------------------------------
// Key directory
// ---------------------------------------------------------------------------

function mirrorKeyChange(change: ApiKeyChange): void {
  const current = state;
  if (current === undefined) return;
  const send = async (): Promise<void> => {
    if (change.type === "revoked") {
      await current.client.mutation("apiKeys:revoke", {
        secret: current.settings.secret,
        keyId: change.id,
      });
      return;
    }
    const user = getUser(change.userId);
    if (user === undefined) return;
    await current.client.mutation("apiKeys:upsert", {
      secret: current.settings.secret,
      key: {
        id: change.id,
        keyHash: change.keyHash,
        keyPrefix: change.keyPrefix,
        keyLastFour: change.keyLastFour,
        label: change.label,
        scopes: change.scopes,
        createdAt: change.createdAt,
      },
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        ...(user.externalId === undefined ? {} : { externalId: user.externalId }),
      },
    });
  };
  void send().catch((err: unknown) => {
    log.warn("api key mirror failed", {
      keyId: change.id,
      change: change.type,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Called when a presented key is unknown locally. Returns true when Convex
 * knows the key and it has been copied into the local database.
 */
export async function resolveRemoteApiKey(presented: string): Promise<boolean> {
  const current = state;
  if (current === undefined) return false;
  const hash = apiKeyHash(presented);
  const blockedUntil = current.negative.get(hash);
  if (blockedUntil !== undefined && blockedUntil > Date.now()) return false;
  const pending = current.inflightLookups.get(hash);
  if (pending !== undefined) return pending;

  const lookup = (async () => {
    try {
      const found = (await current.client.query("apiKeys:byHash", {
        secret: current.settings.secret,
        keyHash: hash,
      })) as RemoteApiKey | null;
      if (found === null || found.key.status !== "active") {
        rememberMiss(current, hash);
        return false;
      }
      const localUserId = ensureReplicatedUser(found.user);
      importReplicatedApiKey({
        id: found.key.id,
        keyHash: hash,
        keyPrefix: found.key.keyPrefix,
        keyLastFour: found.key.keyLastFour,
        userId: localUserId,
        label: found.key.label,
        scopes: found.key.scopes,
        createdAt: found.key.createdAt,
      });
      return true;
    } catch (err) {
      log.warn("api key lookup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      rememberMiss(current, hash, ERROR_TTL_MS);
      return false;
    } finally {
      current.inflightLookups.delete(hash);
    }
  })();
  current.inflightLookups.set(hash, lookup);
  return lookup;
}

function rememberMiss(current: State, hash: string, ttlMs = NEGATIVE_TTL_MS): void {
  if (current.negative.size >= MAX_NEGATIVE) {
    const oldest = current.negative.keys().next().value;
    if (oldest !== undefined) current.negative.delete(oldest);
  }
  current.negative.set(hash, Date.now() + ttlMs);
}

/** Find or create the local row for a user minted on another instance. */
function ensureReplicatedUser(remote: RemoteApiKey["user"]): string {
  if (remote.externalId !== undefined) {
    const linked = findUserByExternalId(remote.externalId);
    if (linked !== undefined) return linked.id;
  }
  const byId = getUser(remote.id);
  if (byId !== undefined) return byId.id;
  const byEmail = findUserByEmail(remote.email);
  if (byEmail !== undefined) return byEmail.id;
  if (remote.externalId !== undefined) {
    return createExternalUser({
      id: remote.id,
      email: remote.email,
      externalId: remote.externalId,
      role: remote.role,
    }).id;
  }
  // Local-auth instances share keys too; the user signs in on the instance
  // that holds their password, so this copy gets an unusable one.
  return createUser({
    id: remote.id,
    email: remote.email,
    password: crypto.randomUUID() + crypto.randomUUID(),
    role: remote.role,
    emailVerified: true,
  }).id;
}

/**
 * Pull keys revoked elsewhere since the last sync and revoke them here. Pages
 * through the feed until it is drained, so the first sync after start (cursor
 * at the beginning of the feed) applies every revocation made while this
 * instance was down. The cursor only advances past rows already applied.
 */
export async function syncRevocations(): Promise<number> {
  const current = state;
  if (current === undefined) return 0;
  let applied = 0;
  try {
    for (;;) {
      const since = current.revokedCursor;
      const revoked = (await current.client.query("apiKeys:revokedSince", {
        secret: current.settings.secret,
        since,
      })) as Array<{ keyId: string; revokedAt: string }>;
      for (const item of revoked) {
        if (revokeReplicatedApiKey(item.keyId)) applied += 1;
        if (item.revokedAt > current.revokedCursor) current.revokedCursor = item.revokedAt;
      }
      // The feed is `revokedAt >= since` and paged on the server, so keep
      // reading while pages move the cursor; a page that doesn't (empty, or
      // only rows already applied) means the feed is drained.
      if (current.revokedCursor === since) break;
    }
    return applied;
  } catch (err) {
    log.warn("revocation sync failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return applied;
  }
}
