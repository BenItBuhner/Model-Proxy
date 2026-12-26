/**
 * Per-key in-flight request accounting.
 *
 * Every upstream call made with a provider key holds a {@link KeySlot} for as
 * long as the request (or stream) is open. Key selection reads the live counts
 * to balance load and to respect a per-key concurrency cap
 * (`concurrency.max_concurrent_requests_per_key`). State is process-local and
 * in memory only; raw keys never leave this module except as map keys, and
 * snapshots expose 4-character hints only.
 *
 * A slot is released exactly once (idempotent `release()` / `Symbol.dispose`).
 * As a last line of defence against a leaked slot (a stream generator that is
 * abandoned without being closed), every slot expires after
 * `KEY_CONCURRENCY_LEASE_TTL_SECONDS` (default 1800 s).
 */
import { envInt } from "../shared/utils.ts";
import { createLogger } from "../observability/logger.ts";

const log = createLogger("key-concurrency");

/**
 * Short (key, model) bench after an upstream 429 that is concurrency load
 * (key at/near its cap, or a "too many concurrent" body), instead of the full
 * 429 cooldown. 0 disables the bench (the request still moves to another key).
 */
export const KEY_CONCURRENCY_429_COOLDOWN_SECONDS = envInt(
  "KEY_CONCURRENCY_429_COOLDOWN_SECONDS",
  2,
);

const LEASE_TTL_MS = Math.max(1, envInt("KEY_CONCURRENCY_LEASE_TTL_SECONDS", 1800)) * 1000;

export function keyHint(key: string): string {
  return key.length >= 4 ? `...${key.slice(-4)}` : "****";
}

export interface KeySlot extends Disposable {
  readonly provider: string;
  readonly released: boolean;
  release(): void;
}

interface LeaseEntry {
  acquiredAtMs: number;
  expiresAtMs: number;
}

export interface ProviderConcurrencySnapshot {
  provider: string;
  total_active: number;
  keys: Array<{ key_hint: string; active: number }>;
}

class KeyConcurrencyRegistry {
  /** provider -> key -> lease id -> lease */
  private readonly active = new Map<string, Map<string, Map<number, LeaseEntry>>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private nextId = 1;
  private ttlMs = LEASE_TTL_MS;

  private leasesFor(provider: string, key: string, create: boolean) {
    let byKey = this.active.get(provider);
    if (byKey === undefined) {
      if (!create) return undefined;
      byKey = new Map();
      this.active.set(provider, byKey);
    }
    let leases = byKey.get(key);
    if (leases === undefined) {
      if (!create) return undefined;
      leases = new Map();
      byKey.set(key, leases);
    }
    return leases;
  }

  private prune(provider: string, key: string, leases: Map<number, LeaseEntry>, now: number) {
    let expired = 0;
    for (const [id, lease] of leases) {
      if (lease.expiresAtMs <= now) {
        leases.delete(id);
        expired += 1;
      }
    }
    if (expired > 0) {
      log.warn("expired leaked key slot(s)", {
        provider,
        keyHint: keyHint(key),
        expired,
        ttlSeconds: Math.round(this.ttlMs / 1000),
      });
      this.notify(provider);
    }
  }

  /** In-flight requests currently holding a slot on this key. */
  activeCount(provider: string, key: string, now: number = Date.now()): number {
    const leases = this.leasesFor(provider, key, false);
    if (leases === undefined) return 0;
    this.prune(provider, key, leases, now);
    return leases.size;
  }

  /** Keys of `provider` with at least one live slot (raw keys: never log or expose). */
  activeKeys(provider: string): string[] {
    const now = Date.now();
    return [...(this.active.get(provider)?.keys() ?? [])].filter(
      (key) => this.activeCount(provider, key, now) > 0,
    );
  }

  /**
   * Take a slot unconditionally (the caller already chose this key with the
   * cap in mind, or the route does not enforce one).
   */
  acquire(provider: string, key: string): KeySlot {
    const leases = this.leasesFor(provider, key, true)!;
    const id = this.nextId++;
    const now = Date.now();
    leases.set(id, { acquiredAtMs: now, expiresAtMs: now + this.ttlMs });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const current = this.leasesFor(provider, key, false);
      if (current?.delete(id) === true) {
        if (current.size === 0) this.active.get(provider)?.delete(key);
      }
      this.notify(provider);
    };
    return {
      provider,
      get released() {
        return released;
      },
      release,
      [Symbol.dispose]: release,
    };
  }

  /** Take a slot only when the key is below `cap` (undefined = unlimited). */
  tryAcquire(provider: string, key: string, cap: number | undefined): KeySlot | undefined {
    if (cap !== undefined && this.activeCount(provider, key) >= cap) return undefined;
    return this.acquire(provider, key);
  }

  private notify(provider: string): void {
    const set = this.waiters.get(provider);
    if (set === undefined || set.size === 0) return;
    const pending = [...set];
    set.clear();
    for (const wake of pending) wake();
  }

  /**
   * Resolve `true` as soon as any slot of `provider` is released (or a leaked
   * one expires), `false` on timeout or abort. Never rejects.
   */
  waitForRelease(provider: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let set = this.waiters.get(provider);
      if (set === undefined) {
        set = new Set();
        this.waiters.set(provider, set);
      }
      const waiters = set;
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const wake = () => finish(true);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      waiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Live in-flight counts per provider (key hints only). */
  snapshot(): ProviderConcurrencySnapshot[] {
    const out: ProviderConcurrencySnapshot[] = [];
    for (const provider of [...this.active.keys()].sort()) {
      const keys = this.activeKeys(provider).map((key) => ({
        key_hint: keyHint(key),
        active: this.activeCount(provider, key),
      }));
      if (keys.length === 0) continue;
      keys.sort((a, b) => b.active - a.active || a.key_hint.localeCompare(b.key_hint));
      out.push({ provider, total_active: keys.reduce((sum, k) => sum + k.active, 0), keys });
    }
    return out;
  }

  reset(provider?: string): void {
    if (provider !== undefined) {
      this.active.delete(provider);
      this.notify(provider);
      return;
    }
    const providers = [...this.waiters.keys()];
    this.active.clear();
    for (const p of providers) this.notify(p);
  }

  setLeaseTtlMsForTests(ms: number | undefined): void {
    this.ttlMs = ms ?? LEASE_TTL_MS;
  }
}

export const keyConcurrency = new KeyConcurrencyRegistry();

export function resetKeyConcurrency(provider?: string): void {
  keyConcurrency.reset(provider);
}

export function keyConcurrencySnapshot(): ProviderConcurrencySnapshot[] {
  return keyConcurrency.snapshot();
}
