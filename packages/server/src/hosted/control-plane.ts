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
 *   are cached negatively so a bad key can't make every request call out.
 * - **Revocation sync** — revocations made on other instances are pulled on
 *   the same timer (`apiKeys:revokedSince`).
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
    revokedCursor: new Date().toISOString(),
    timer: undefined,
    unsubscribe,
    flushing: undefined,
  };
  if (options.timer !== false) {
    state.timer = setInterval(() => void tick(), FLUSH_INTERVAL_MS);
    state.timer.unref?.();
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
  await flushUsage();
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

/** Send queued usage in batches; rows that fail go back to the front of the queue. */
export async function flushUsage(): Promise<void> {
  const current = state;
  if (current === undefined) return;
  if (current.flushing !== undefined) return current.flushing;
  current.flushing = (async () => {
    try {
      while (current.queue.length > 0) {
        const batch = current.queue.splice(0, MAX_BATCH);
        try {
          await current.client.mutation("usage:ingest", {
            secret: current.settings.secret,
            events: batch,
          });
        } catch (err) {
          current.queue.unshift(...batch);
          log.warn("usage flush failed; will retry", {
            queued: current.queue.length,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
      }
      if (current.dropped > 0) {
        log.warn("usage rows dropped while convex was unreachable", { dropped: current.dropped });
        current.dropped = 0;
      }
    } finally {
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
      return false;
    } finally {
      current.inflightLookups.delete(hash);
    }
  })();
  current.inflightLookups.set(hash, lookup);
  return lookup;
}

function rememberMiss(current: State, hash: string): void {
  if (current.negative.size >= MAX_NEGATIVE) {
    const oldest = current.negative.keys().next().value;
    if (oldest !== undefined) current.negative.delete(oldest);
  }
  current.negative.set(hash, Date.now() + NEGATIVE_TTL_MS);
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

/** Pull keys revoked elsewhere since the last sync and revoke them here. */
export async function syncRevocations(): Promise<number> {
  const current = state;
  if (current === undefined) return 0;
  try {
    const revoked = (await current.client.query("apiKeys:revokedSince", {
      secret: current.settings.secret,
      since: current.revokedCursor,
    })) as Array<{ keyId: string; revokedAt: string }>;
    let applied = 0;
    for (const item of revoked) {
      if (revokeReplicatedApiKey(item.keyId)) applied += 1;
      if (item.revokedAt > current.revokedCursor) current.revokedCursor = item.revokedAt;
    }
    return applied;
  } catch (err) {
    log.warn("revocation sync failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}
