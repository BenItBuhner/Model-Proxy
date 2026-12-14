import { createLogger } from "../observability/logger.ts";
import { envInt } from "../shared/utils.ts";
import {
  loadAccountQuotas,
  saveAccountQuota,
  type ProviderAccount,
} from "../storage/account-store.ts";
import {
  classifyQuotaError,
  governingWindows,
  isWindowSpent,
  longWindow,
  parseClaudeQuotaHeaders,
  parseCodexQuotaHeaders,
  shortWindow,
  type PoolFamily,
  type QuotaExhaustion,
  type QuotaSnapshot,
} from "./quota.ts";

/**
 * Subscription pool scheduling.
 *
 * Ordering, highest first:
 *   1. the account a live session is bound to (prompt caches are per account,
 *      so hopping accounts mid-conversation re-pays every cache write);
 *   2. priority tier (explicit, per account);
 *   3. accounts with no fresh reading (so the pool learns their windows);
 *   4. soonest weekly reset ("soonest-reset-first": quota left when a window
 *      resets is wasted, so drain the window that expires first);
 *   5. lower weekly usage, then least recently used.
 *
 * Accounts that are cooling down, or whose governing window is spent, are
 * skipped entirely. Accounts whose 5-hour headroom falls under the reserve
 * (plan weight × % left < reserve) drop to the back of their tier, so a heavy
 * session does not run one account into the wall while others idle.
 */

const log = createLogger("accounts.pool");

const STALE_READING_MS = envInt("POOL_STALE_READING_SECONDS", 3600) * 1000;
const HEADROOM_RESERVE = envInt("POOL_HEADROOM_RESERVE", 10);
const AFFINITY_TTL_MS = envInt("POOL_SESSION_AFFINITY_SECONDS", 3600) * 1000;
const SNAPSHOT_PERSIST_INTERVAL_MS = 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
/** Spread recovery so every pooled client does not stampede at the reset second. */
const RESET_JITTER_MS = 15_000;

interface AccountState {
  snapshot: QuotaSnapshot | undefined;
  cooldownUntilMs: number | undefined;
  cooldownReason: string | undefined;
  modelCooldowns: Map<string, number>;
  backoffLevel: number;
  lastPersistMs: number;
  lastUsedMs: number;
}

const states = new Map<string, AccountState>();
let hydrated = false;

interface Binding {
  accountId: string;
  expiresAtMs: number;
}
const sessions = new Map<string, Binding>();

function freshState(): AccountState {
  return {
    snapshot: undefined,
    cooldownUntilMs: undefined,
    cooldownReason: undefined,
    modelCooldowns: new Map(),
    backoffLevel: 0,
    lastPersistMs: 0,
    lastUsedMs: 0,
  };
}

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  try {
    for (const row of loadAccountQuotas()) {
      const state = freshState();
      if (row.snapshotJson !== undefined) {
        try {
          state.snapshot = JSON.parse(row.snapshotJson) as QuotaSnapshot;
        } catch {
          // ignore a corrupt snapshot; the next response re-learns it
        }
      }
      if (row.cooldownScope === undefined || row.cooldownScope === "account") {
        state.cooldownUntilMs = row.cooldownUntil;
      }
      state.cooldownReason = row.cooldownReason;
      states.set(row.accountId, state);
    }
  } catch (error) {
    log.warn("could not load persisted pool state", { error: String(error) });
  }
}

function stateOf(accountId: string): AccountState {
  hydrate();
  let state = states.get(accountId);
  if (state === undefined) {
    state = freshState();
    states.set(accountId, state);
  }
  return state;
}

function persist(accountId: string, state: AccountState, force: boolean): void {
  const now = Date.now();
  if (!force && now - state.lastPersistMs < SNAPSHOT_PERSIST_INTERVAL_MS) return;
  state.lastPersistMs = now;
  try {
    saveAccountQuota({
      accountId,
      snapshotJson: state.snapshot !== undefined ? JSON.stringify(state.snapshot) : undefined,
      observedAt: state.snapshot?.observedAtMs,
      cooldownUntil: state.cooldownUntilMs,
      cooldownReason: state.cooldownReason,
      cooldownScope: "account",
    });
  } catch (error) {
    log.warn("could not persist pool state", { accountId, error: String(error) });
  }
}

/**
 * Provider config `type` → pool family, or undefined for non-pooled
 * providers. Like the registry, the well-known names imply their type.
 */
export function poolFamilyOf(
  providerType: string | undefined,
  providerName?: string,
): PoolFamily | undefined {
  const type = providerType ?? providerName;
  if (type === "codex") return "codex";
  if (type === "claude-subscription") return "claude";
  return undefined;
}

// -- Observations ---------------------------------------------------------------

export function observeResponseHeaders(
  accountId: string,
  family: PoolFamily,
  headers: Headers | Record<string, string | undefined>,
  nowMs = Date.now(),
): void {
  const snapshot =
    family === "codex"
      ? parseCodexQuotaHeaders(headers, nowMs)
      : parseClaudeQuotaHeaders(headers, nowMs);
  if (snapshot === undefined) return;
  recordSnapshot(accountId, snapshot);
}

export function recordSnapshot(accountId: string, snapshot: QuotaSnapshot): void {
  const state = stateOf(accountId);
  const previous = state.snapshot;
  state.snapshot = {
    ...snapshot,
    plan: snapshot.plan ?? previous?.plan,
    // Header observations can carry fewer windows than a poll; keep the
    // per-model windows we already know until they are re-observed.
    windows: mergeWindows(previous, snapshot),
  };
  const recovered =
    !snapshot.limitReached && state.cooldownUntilMs !== undefined && snapshot.source === "poll";
  if (recovered) {
    state.cooldownUntilMs = undefined;
    state.cooldownReason = undefined;
  }
  persist(accountId, state, recovered);
}

function mergeWindows(
  previous: QuotaSnapshot | undefined,
  next: QuotaSnapshot,
): QuotaSnapshot["windows"] {
  if (previous === undefined) return next.windows;
  const ids = new Set(next.windows.map((w) => w.id));
  const kept = previous.windows.filter(
    (w) => !ids.has(w.id) && w.resetsAtMs !== undefined && w.resetsAtMs > next.observedAtMs,
  );
  return [...next.windows, ...kept];
}

/**
 * Inspect an upstream failure. Returns the exhaustion when the account is out
 * of subscription quota (and benches it until reset), otherwise undefined.
 */
export function observeUpstreamError(
  accountId: string,
  family: PoolFamily,
  status: number,
  headers: Headers | Record<string, string | undefined> | undefined,
  bodyText: string | undefined,
  model: string | undefined,
  nowMs = Date.now(),
): QuotaExhaustion | undefined {
  if (headers !== undefined) observeResponseHeaders(accountId, family, headers, nowMs);
  const exhaustion = classifyQuotaError(family, status, headers, bodyText, nowMs);
  if (exhaustion === undefined) return undefined;
  benchAccount(accountId, exhaustion, model, nowMs);
  return exhaustion;
}

export function benchAccount(
  accountId: string,
  exhaustion: QuotaExhaustion,
  model: string | undefined,
  nowMs = Date.now(),
): number {
  const state = stateOf(accountId);
  let until: number;
  if (exhaustion.resetAtMs !== undefined && exhaustion.resetAtMs > nowMs) {
    until = exhaustion.resetAtMs + Math.floor(Math.random() * RESET_JITTER_MS);
    state.backoffLevel = 0;
  } else {
    until = nowMs + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** state.backoffLevel);
    state.backoffLevel = Math.min(state.backoffLevel + 1, 10);
  }
  if (exhaustion.scope === "model" && model !== undefined) {
    // Never shorten an existing bench.
    state.modelCooldowns.set(
      modelKey(model),
      Math.max(until, state.modelCooldowns.get(modelKey(model)) ?? 0),
    );
  } else {
    state.cooldownUntilMs = Math.max(until, state.cooldownUntilMs ?? 0);
    state.cooldownReason = exhaustion.reason;
  }
  log.warn("subscription account benched", {
    accountId,
    reason: exhaustion.reason,
    scope: exhaustion.scope,
    until: new Date(until).toISOString(),
  });
  persist(accountId, state, true);
  return until;
}

export function recordAccountSuccess(accountId: string, nowMs = Date.now()): void {
  const state = stateOf(accountId);
  state.backoffLevel = 0;
  state.lastUsedMs = nowMs;
}

/** Clear a bench by hand (admin "reset quota"). */
export function clearAccountCooldown(accountId: string): void {
  const state = stateOf(accountId);
  state.cooldownUntilMs = undefined;
  state.cooldownReason = undefined;
  state.modelCooldowns.clear();
  state.backoffLevel = 0;
  persist(accountId, state, true);
}

export function forgetAccount(accountId: string): void {
  states.delete(accountId);
  for (const [key, binding] of sessions) {
    if (binding.accountId === accountId) sessions.delete(key);
  }
}

// -- Availability and ordering ----------------------------------------------------

function modelKey(model: string): string {
  return model.toLowerCase();
}

export interface Unavailability {
  until: number | undefined;
  reason: string;
}

export function unavailability(
  accountId: string,
  model: string | undefined,
  nowMs = Date.now(),
): Unavailability | undefined {
  const state = stateOf(accountId);
  if (state.cooldownUntilMs !== undefined && state.cooldownUntilMs > nowMs) {
    return { until: state.cooldownUntilMs, reason: state.cooldownReason ?? "cooling down" };
  }
  if (model !== undefined) {
    const modelUntil = state.modelCooldowns.get(modelKey(model));
    if (modelUntil !== undefined && modelUntil > nowMs) {
      return { until: modelUntil, reason: `${model} limit reached` };
    }
  }
  const snapshot = state.snapshot;
  if (snapshot !== undefined) {
    const spent = governingWindows(snapshot, model).filter((w) => isWindowSpent(w, nowMs));
    if (spent.length > 0) {
      const until = Math.max(...spent.map((w) => w.resetsAtMs ?? 0));
      return {
        until: until > 0 ? until : undefined,
        reason: `${spent.map((w) => w.id).join("+")} window spent`,
      };
    }
  }
  return undefined;
}

/** Default capacity weights by reported plan (relative to Plus/Pro = 1). */
export function planWeightOf(
  account: Pick<ProviderAccount, "planWeight" | "plan">,
  snapshotPlan?: string,
): number {
  if (account.planWeight !== undefined && account.planWeight > 0) return account.planWeight;
  const plan = (account.plan ?? snapshotPlan ?? "").toLowerCase();
  if (plan.includes("pro")) return 20;
  if (plan.includes("max") && plan.includes("20")) return 20;
  if (plan.includes("max")) return 5;
  if (plan.includes("team") || plan.includes("business") || plan.includes("enterprise")) return 2;
  if (plan.includes("free")) return 0.25;
  return 1;
}

export interface PoolOrderOptions {
  model: string | undefined;
  sessionKey: string | undefined;
  nowMs?: number;
}

export function orderPool<
  T extends Pick<ProviderAccount, "id" | "priority" | "planWeight" | "plan">,
>(accounts: T[], options: PoolOrderOptions): T[] {
  const nowMs = options.nowMs ?? Date.now();
  const usable = accounts.filter((a) => unavailability(a.id, options.model, nowMs) === undefined);

  const scored = usable.map((account) => {
    const state = stateOf(account.id);
    const snapshot = state.snapshot;
    const fresh = snapshot !== undefined && nowMs - snapshot.observedAtMs <= STALE_READING_MS;
    const short = snapshot !== undefined ? shortWindow(snapshot) : undefined;
    const long = snapshot !== undefined ? longWindow(snapshot) : undefined;
    const weight = planWeightOf(account, snapshot?.plan);
    const headroomOk =
      short === undefined || weight * (100 - short.usedPercent) >= HEADROOM_RESERVE;
    const longReset =
      long?.resetsAtMs !== undefined && long.resetsAtMs > nowMs
        ? long.resetsAtMs
        : Number.POSITIVE_INFINITY;
    return {
      account,
      fresh,
      headroomOk,
      longReset,
      longUsed: long?.usedPercent ?? 0,
      lastUsed: state.lastUsedMs,
    };
  });

  scored.sort((a, b) => {
    if (a.account.priority !== b.account.priority) return b.account.priority - a.account.priority;
    if (a.headroomOk !== b.headroomOk) return a.headroomOk ? -1 : 1;
    if (a.fresh !== b.fresh) return a.fresh ? 1 : -1;
    if (a.longReset !== b.longReset) return a.longReset - b.longReset;
    if (a.longUsed !== b.longUsed) return a.longUsed - b.longUsed;
    return a.lastUsed - b.lastUsed;
  });
  const ordered = scored.map((s) => s.account);

  const bound =
    options.sessionKey !== undefined ? boundAccount(options.sessionKey, nowMs) : undefined;
  if (bound !== undefined) {
    const index = ordered.findIndex((a) => a.id === bound);
    const entry = index >= 0 ? scored.find((s) => s.account.id === bound) : undefined;
    // A bound account keeps its session unless its 5h headroom is gone.
    if (index > 0 && entry?.headroomOk === true) {
      const [hit] = ordered.splice(index, 1);
      ordered.unshift(hit!);
    }
  }
  return ordered;
}

// -- Session affinity -----------------------------------------------------------

function boundAccount(sessionKey: string, nowMs: number): string | undefined {
  const binding = sessions.get(sessionKey);
  if (binding === undefined) return undefined;
  if (binding.expiresAtMs <= nowMs) {
    sessions.delete(sessionKey);
    return undefined;
  }
  return binding.accountId;
}

export function bindSession(
  sessionKey: string | undefined,
  accountId: string,
  nowMs = Date.now(),
): void {
  if (sessionKey === undefined) return;
  sessions.set(sessionKey, { accountId, expiresAtMs: nowMs + AFFINITY_TTL_MS });
  if (sessions.size > 10_000) {
    for (const [key, binding] of sessions) {
      if (binding.expiresAtMs <= nowMs) sessions.delete(key);
    }
  }
}

// -- Views ------------------------------------------------------------------------

export interface AccountPoolView {
  snapshot: QuotaSnapshot | undefined;
  unavailable: Unavailability | undefined;
  planWeight: number;
  boundSessions: number;
}

export function accountPoolView(
  account: Pick<ProviderAccount, "id" | "planWeight" | "plan">,
  nowMs = Date.now(),
): AccountPoolView {
  const state = stateOf(account.id);
  let boundSessions = 0;
  for (const binding of sessions.values()) {
    if (binding.accountId === account.id && binding.expiresAtMs > nowMs) boundSessions += 1;
  }
  return {
    snapshot: state.snapshot,
    unavailable: unavailability(account.id, undefined, nowMs),
    planWeight: planWeightOf(account, state.snapshot?.plan),
    boundSessions,
  };
}

export function resetPoolStateForTests(): void {
  states.clear();
  sessions.clear();
  hydrated = false;
}
