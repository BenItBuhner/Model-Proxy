import { envInt as envNumber } from "../shared/utils.ts";
import { createLogger } from "../observability/logger.ts";
import { currentRequestId } from "../observability/request-context.ts";
import { providerConfigLoader } from "../config/provider-loader.ts";
import {
  accountRef,
  listActiveAccounts,
  principalCanUseAccount,
} from "../storage/account-store.ts";
import type { Principal } from "../storage/identity-store.ts";
import { matchEnvKeys, providerNameToEnvToken } from "./env-matcher.ts";
import { orderPool, poolFamilyOf } from "../accounts/pool.ts";
import { isClaudeCodeClient, type PoolScope } from "../accounts/session-key.ts";
import { keyConcurrency, type KeySlot } from "./key-concurrency.ts";

const log = createLogger("api-keys");

const KEY_COOLDOWN_SECONDS = envNumber("KEY_COOLDOWN_SECONDS", 180);
const MAX_KEY_RETRY_CYCLES = envNumber("MAX_KEY_RETRY_CYCLES", 1);

function coerceCooldownSeconds(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === "string") {
    const n = Number.parseInt(value, 10);
    if (Number.isFinite(n)) return Math.max(0, n);
  }
  return KEY_COOLDOWN_SECONDS;
}

interface FailEntry {
  failedAtMs: number;
  cooldownSeconds: number;
}

interface RotationState {
  lastUsedIndex: number;
  failedKeys: Map<string, FailEntry>;
  modelFailedKeys: Map<string, Map<string, FailEntry>>;
  providerFailedUntilMs: number;
}

function newState(): RotationState {
  return {
    lastUsedIndex: -1,
    failedKeys: new Map(),
    modelFailedKeys: new Map(),
    providerFailedUntilMs: 0,
  };
}

const rotationState = new Map<string, RotationState>();

function getState(provider: string): RotationState {
  const existing = rotationState.get(provider);
  if (existing !== undefined) return existing;
  const fresh = newState();
  rotationState.set(provider, fresh);
  return fresh;
}

function getProviderEnvVarPatterns(provider: string): string[] {
  try {
    const cfg = providerConfigLoader.loadProvider(provider);
    return cfg.api_keys.env_var_patterns;
  } catch {
    const upper = providerNameToEnvToken(provider);
    return [`${upper}_API_KEY`, `${upper}_API_KEY_{INDEX}`];
  }
}

/**
 * Pooled-subscription providers draw "keys" from attached accounts instead of
 * env vars, already ordered by the pool scheduler. Returns undefined for
 * ordinary providers.
 */
export function poolKeysFor(
  provider: string,
  model: string | undefined,
  scope: PoolScope | undefined,
): string[] | undefined {
  let family;
  try {
    family = poolFamilyOf(providerConfigLoader.loadProvider(provider).type, provider);
  } catch {
    return undefined;
  }
  if (family === undefined) return undefined;
  // Claude subscriptions only carry Claude Code's own traffic.
  if (family === "claude" && !isClaudeCodeClient(scope?.clientUserAgent)) return [];
  const accounts = listActiveAccounts(provider).filter((account) =>
    principalCanUseAccount(scope?.principal, account),
  );
  return orderPool(accounts, { model, sessionKey: scope?.sessionKey }).map((account) =>
    accountRef(account.id),
  );
}

export function parseProviderKeys(provider: string, principal?: Principal): string[] {
  const patterns = getProviderEnvVarPatterns(provider);
  const matches = matchEnvKeys(patterns, provider, process.env);
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const match of matches) {
    const value = process.env[match.envVar];
    if (value === undefined || value.length === 0) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    keys.push(value);
  }
  if (keys.length === 0) {
    try {
      const cfg = providerConfigLoader.loadProvider(provider);
      const defaultValue = cfg.api_keys.default_value;
      if (typeof defaultValue === "string" && defaultValue.length > 0) {
        keys.push(defaultValue);
      }
    } catch {
      // no provider config
    }
  }
  for (const account of listActiveAccounts(provider)) {
    if (!principalCanUseAccount(principal, account)) continue;
    keys.push(accountRef(account.id));
  }
  return keys;
}

function isKeyInCooldown(entry: FailEntry | undefined, nowMs: number): boolean {
  if (entry === undefined) return false;
  if (KEY_COOLDOWN_SECONDS <= 0) return false;
  const elapsed = nowMs - entry.failedAtMs;
  return elapsed < entry.cooldownSeconds * 1000;
}

function remainingCooldownMs(entry: FailEntry | undefined, nowMs: number): number {
  if (entry === undefined) return 0;
  return Math.max(0, entry.failedAtMs + entry.cooldownSeconds * 1000 - nowMs);
}

export type ErrorAction =
  | "model_key_failure"
  | "global_key_failure"
  | "provider_cooldown"
  | "fallback_no_cooldown"
  | "auto_fix_tool_responses"
  | "retry"
  | "pass_through";

export interface KeyCycleTrackerOptions {
  provider: string;
  model: string | undefined;
  principal?: Principal;
  maxCycles?: number;
  providerCooldownSeconds?: number;
  routeCooldownSeconds?: number;
  /** Request context for pooled-subscription providers. */
  pool?: PoolScope;
  /**
   * Per-key concurrency cap. When set, selection skips keys already carrying
   * this many in-flight requests and prefers the least-loaded key (round-robin
   * order breaks ties; pooled subscriptions keep scheduler order). Unset keeps
   * plain round-robin.
   */
  maxConcurrentPerKey?: number;
}

function normalizeCap(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const cap = Math.floor(value);
  return cap >= 1 ? cap : undefined;
}

/**
 * Round-robin key selection with scoped cooldowns and cycle limits. For
 * pooled-subscription providers the keys are account references in scheduler
 * order, tried front to back.
 */
export class KeyCycleTracker {
  readonly provider: string;
  readonly model: string | undefined;
  readonly maxCycles: number;
  readonly providerCooldownSeconds: number;
  readonly routeCooldownSeconds: number;
  readonly routeKey: string;

  private currentCycle = 0;
  private keysTriedThisCycle = new Set<string>();
  private keysAttempted = new Set<string>();
  private readonly allKeys: string[];
  private keyIndex: number;
  /** Keys arrive pre-ordered (subscription pool): no shared round-robin cursor. */
  private readonly ordered: boolean;
  readonly maxConcurrentPerKey: number | undefined;
  private concurrencyBlocked = false;

  constructor(options: KeyCycleTrackerOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.maxCycles = options.maxCycles ?? MAX_KEY_RETRY_CYCLES;
    this.providerCooldownSeconds = coerceCooldownSeconds(
      options.providerCooldownSeconds ?? KEY_COOLDOWN_SECONDS,
    );
    this.routeCooldownSeconds = coerceCooldownSeconds(
      options.routeCooldownSeconds ?? this.providerCooldownSeconds,
    );
    this.routeKey =
      options.model !== undefined ? `${options.provider}/${options.model}` : options.provider;
    const pooled = poolKeysFor(options.provider, options.model, options.pool);
    this.ordered = pooled !== undefined;
    this.allKeys = pooled ?? parseProviderKeys(options.provider, options.principal);
    this.keyIndex = this.ordered ? -1 : getState(options.provider).lastUsedIndex;
    this.maxConcurrentPerKey = normalizeCap(options.maxConcurrentPerKey);
  }

  /**
   * True when the last `getNextKey()` found no key only because every
   * otherwise-usable key was at its concurrency cap (load, not failure).
   */
  get blockedByConcurrency(): boolean {
    return this.concurrencyBlocked;
  }

  /** In-flight requests on `key` for this provider. */
  activeRequests(key: string): number {
    return keyConcurrency.activeCount(this.provider, key);
  }

  /** Hold an in-flight slot on `key` until the returned slot is released/disposed. */
  acquireSlot(key: string): KeySlot {
    return keyConcurrency.acquire(this.provider, key);
  }

  get totalKeys(): number {
    return this.allKeys.length;
  }

  getNextKey(): string | undefined {
    if (this.allKeys.length === 0) return undefined;
    if (this.currentCycle >= this.maxCycles) return undefined;

    const state = getState(this.provider);
    const now = Date.now();
    this.concurrencyBlocked = false;

    if (state.providerFailedUntilMs > now) {
      log.info("provider in provider-wide cooldown", { provider: this.provider });
      return undefined;
    }

    const numKeys = this.allKeys.length;
    const cap = this.maxConcurrentPerKey;
    let chosen: { index: number; key: string; active: number } | undefined;
    let index = this.keyIndex;
    for (let i = 0; i < numKeys; i++) {
      index = (index + 1) % numKeys;
      const candidate = this.allKeys[index];
      if (candidate === undefined) continue;
      if (this.keysTriedThisCycle.has(candidate)) continue;

      if (!this.keysAttempted.has(candidate) && KEY_COOLDOWN_SECONDS > 0) {
        if (isKeyInCooldown(state.failedKeys.get(candidate), now)) continue;
        if (this.model !== undefined) {
          const scoped = state.modelFailedKeys.get(this.routeKey);
          if (isKeyInCooldown(scoped?.get(candidate), now)) continue;
        }
      }

      if (cap === undefined) {
        chosen = { index, key: candidate, active: 0 };
        break;
      }
      // Concurrency-aware: skip full keys (load, not failure: they stay
      // eligible for a later call), prefer the least-loaded one. The scan
      // starts after the round-robin cursor, so ties keep round-robin order.
      const active = keyConcurrency.activeCount(this.provider, candidate, now);
      if (active >= cap) {
        this.concurrencyBlocked = true;
        continue;
      }
      if (chosen === undefined || (!this.ordered && active < chosen.active)) {
        chosen = { index, key: candidate, active };
      }
      // Pooled subscriptions keep scheduler order; an idle key cannot be beaten.
      if (this.ordered || active === 0) break;
    }

    if (chosen !== undefined) {
      this.concurrencyBlocked = false;
      this.keyIndex = chosen.index;
      this.keysTriedThisCycle.add(chosen.key);
      this.keysAttempted.add(chosen.key);
      if (!this.ordered) state.lastUsedIndex = this.keyIndex;
      const keyHint = chosen.key.length >= 4 ? `...${chosen.key.slice(-4)}` : "****";
      log.info("using api key", {
        provider: this.provider,
        model: this.model,
        keyHint,
        ...(cap !== undefined ? { activeRequests: chosen.active, maxConcurrentPerKey: cap } : {}),
      });
      return chosen.key;
    }

    if (this.concurrencyBlocked) {
      log.info("all usable keys at concurrency cap", {
        provider: this.provider,
        model: this.model,
        maxConcurrentPerKey: cap,
      });
      return undefined;
    }

    if (this.keysTriedThisCycle.size >= this.allKeys.length) {
      this.currentCycle += 1;
      this.keysTriedThisCycle.clear();
      log.debug("key cycle reset", {
        provider: this.provider,
        currentCycle: this.currentCycle,
        maxCycles: this.maxCycles,
      });
      if (this.currentCycle < this.maxCycles) return this.getNextKey();
    }

    return undefined;
  }

  /** A read-only snapshot for routing. Never advances the round-robin cursor. */
  private *healthyKeys() {
    const state = getState(this.provider);
    const now = Date.now();
    if (state.providerFailedUntilMs > now) return;
    const scoped = this.model === undefined ? undefined : state.modelFailedKeys.get(this.routeKey);
    for (const key of this.allKeys) {
      if (
        KEY_COOLDOWN_SECONDS > 0 &&
        (isKeyInCooldown(state.failedKeys.get(key), now) || isKeyInCooldown(scoped?.get(key), now))
      )
        continue;
      yield key;
    }
  }

  allKeysInCooldown(): boolean {
    return this.healthyKeys().next().done === true;
  }

  utilization() {
    let load = 0,
      capacity = 0;
    for (const key of new Set(this.healthyKeys())) {
      load += this.activeRequests(key);
      capacity += this.maxConcurrentPerKey ?? 1;
    }
    return { load, capacity };
  }

  /**
   * Milliseconds until at least one key of this route can be used again
   * (0 when one is usable now). Accounts for provider-wide, key-wide and
   * (model, key) cooldowns. Infinity when the route has no keys at all.
   */
  msUntilKeyAvailable(now: number = Date.now()): number {
    if (this.allKeys.length === 0) return Number.POSITIVE_INFINITY;
    const state = getState(this.provider);
    const providerWait = Math.max(0, state.providerFailedUntilMs - now);
    if (KEY_COOLDOWN_SECONDS <= 0) return providerWait;
    const scoped = this.model !== undefined ? state.modelFailedKeys.get(this.routeKey) : undefined;
    let soonest = Number.POSITIVE_INFINITY;
    for (const key of this.allKeys) {
      const wait = Math.max(
        remainingCooldownMs(state.failedKeys.get(key), now),
        remainingCooldownMs(scoped?.get(key), now),
      );
      if (wait < soonest) soonest = wait;
      if (soonest === 0) break;
    }
    return Math.max(providerWait, soonest);
  }

  markFailed(
    key: string,
    options: {
      action?: ErrorAction;
      cooldownSeconds?: number;
    } = {},
  ): void {
    const action = options.action ?? "model_key_failure";
    const keyHint = key.length >= 4 ? `...${key.slice(-4)}` : "****";
    log.warn("api key failed", {
      request_id: currentRequestId() ?? null,
      provider: this.provider,
      action,
      keyHint,
    });

    const duration =
      options.cooldownSeconds !== undefined
        ? coerceCooldownSeconds(options.cooldownSeconds)
        : action === "model_key_failure"
          ? this.routeCooldownSeconds
          : this.providerCooldownSeconds;

    if (action === "provider_cooldown") {
      markProviderFailed(this.provider, duration);
      return;
    }

    if (action === "global_key_failure") {
      markKeyFailed(this.provider, key, undefined, duration);
      return;
    }

    if (this.model !== undefined) {
      markKeyFailed(this.provider, key, this.routeKey, duration);
    } else {
      markKeyFailed(this.provider, key, undefined, duration);
    }
  }

  exhausted(): boolean {
    if (this.allKeys.length === 0) return true;
    if (this.currentCycle >= this.maxCycles) return true;
    if (
      this.keysTriedThisCycle.size >= this.allKeys.length &&
      this.currentCycle + 1 >= this.maxCycles
    ) {
      return true;
    }
    return false;
  }
}

export function markKeyFailed(
  provider: string,
  key: string,
  scopedRouteKey: string | undefined,
  cooldownSeconds: number,
): void {
  const state = getState(provider);
  const entry: FailEntry = {
    failedAtMs: Date.now(),
    cooldownSeconds: coerceCooldownSeconds(cooldownSeconds),
  };
  if (scopedRouteKey !== undefined) {
    let map = state.modelFailedKeys.get(scopedRouteKey);
    if (map === undefined) {
      map = new Map();
      state.modelFailedKeys.set(scopedRouteKey, map);
    }
    map.set(key, entry);
  } else {
    state.failedKeys.set(key, entry);
  }
}

export function markProviderFailed(provider: string, cooldownSeconds: number): void {
  const state = getState(provider);
  state.providerFailedUntilMs = Date.now() + cooldownSeconds * 1000;
  log.warn("provider-wide cooldown set", {
    provider,
    cooldownSeconds,
  });
}

export function resetKeyState(provider?: string): void {
  if (provider !== undefined) {
    rotationState.set(provider, newState());
  } else {
    rotationState.clear();
  }
}

export function getAvailableKeys(provider: string): string[] {
  return parseProviderKeys(provider);
}

export function getKeyCooldownSeconds(): number {
  return KEY_COOLDOWN_SECONDS;
}

export function getMaxKeyRetryCycles(): number {
  return MAX_KEY_RETRY_CYCLES;
}

export interface KeyConcurrencyStatus {
  provider: string;
  /** Provider-level cap (route-level overrides are not listed); null = unlimited. */
  max_concurrent_requests_per_key: number | null;
  total_active: number;
  keys: Array<{ key_hint: string; active: number; at_capacity: boolean }>;
}

/**
 * In-flight requests per provider key (4-character key hints only) for every
 * provider with a configured per-key cap or with requests in flight.
 */
export function keyConcurrencyStatus(): KeyConcurrencyStatus[] {
  const snapshot = new Map(keyConcurrency.snapshot().map((s) => [s.provider, s]));
  let providers: string[] = [];
  try {
    providers = providerConfigLoader.getAvailableProviders();
  } catch {
    providers = [];
  }
  const names = new Set<string>([...providers, ...snapshot.keys()]);
  const out: KeyConcurrencyStatus[] = [];
  for (const provider of [...names].sort()) {
    let cap: number | null = null;
    try {
      const configured =
        providerConfigLoader.loadProvider(provider).concurrency?.max_concurrent_requests_per_key;
      cap = typeof configured === "number" && configured >= 1 ? configured : null;
    } catch {
      cap = null;
    }
    const live = snapshot.get(provider);
    if (cap === null && (live === undefined || live.total_active === 0)) continue;
    const keys: KeyConcurrencyStatus["keys"] = [];
    const seen = new Set<string>();
    const add = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      const active = keyConcurrency.activeCount(provider, key);
      keys.push({
        key_hint: key.length >= 4 ? `...${key.slice(-4)}` : "****",
        active,
        at_capacity: cap !== null && active >= cap,
      });
    };
    if (cap !== null) {
      for (const key of parseProviderKeys(provider)) add(key);
    }
    for (const entry of keyConcurrency.activeKeys(provider)) add(entry);
    out.push({
      provider,
      max_concurrent_requests_per_key: cap,
      total_active: keys.reduce((sum, k) => sum + k.active, 0),
      keys,
    });
  }
  return out;
}
