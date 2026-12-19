/**
 * Short-lived per-route circuit breaker.
 *
 * A route (provider + upstream model) that just stalled past its
 * time-to-first-byte budget, or that the upstream reports as gone (404/410),
 * is opened for a few minutes. While open, new requests fail over (or fail
 * fast with a Retry-After hint) instead of paying the same timeout again.
 *
 * States:
 *  - closed:    no entry; every request is admitted.
 *  - open:      `now < until`. Only the request that tripped the breaker (its
 *               `owner` token) is still admitted, so its own bounded timeout
 *               retry can run; everyone else is rejected.
 *  - half-open: `now >= until`. Exactly one request is admitted as a probe
 *               (lease-limited); concurrent requests are rejected until the
 *               probe succeeds (closes the breaker), fails with another
 *               timeout (re-opens it), or releases / outlives its lease.
 *
 * State is process-local; a success on the route closes it.
 */
import { createLogger } from "../observability/logger.ts";

const log = createLogger("routing.breaker");

function envSeconds(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Default open window after a first-byte timeout / stall. */
export const ROUTE_BREAKER_TIMEOUT_SECONDS = envSeconds("MODEL_PROXY_ROUTE_BREAKER_SECONDS", 180);
/** Open window after the upstream says the model is gone (404 / 410). */
export const ROUTE_BREAKER_GONE_SECONDS = envSeconds("MODEL_PROXY_ROUTE_BREAKER_GONE_SECONDS", 600);
/** Upper bound on the Retry-After hint given while a half-open probe is in flight. */
const HALF_OPEN_RETRY_AFTER_MAX_SECONDS = 30;
/** Default probe lease when the caller does not pass one. */
const DEFAULT_PROBE_LEASE_SECONDS = 120;
/** Half-open entries nobody probed for this long are dropped (memory hygiene). */
const HALF_OPEN_IDLE_DROP_MS = 60 * 60 * 1000;

interface ProbeLease {
  owner: string | undefined;
  leaseUntil: number;
}

interface BreakerState {
  until: number;
  reason: string;
  /** Token of the request whose failure opened the breaker. */
  owner: string | undefined;
  probe: ProbeLease | undefined;
}

const routes = new Map<string, BreakerState>();

function keyOf(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

export type RouteAdmission =
  | { admitted: true; probe: boolean }
  | { admitted: false; reason: string; retryAfterSeconds: number };

/**
 * Decide whether a request may attempt this route now.
 *
 * `owner` identifies the calling request (any stable per-request token). The
 * request that opened the breaker stays admitted while it is open; in the
 * half-open window the first caller becomes the probe for `probeLeaseSeconds`.
 */
export function admitRoute(
  provider: string,
  model: string,
  owner: string | undefined,
  options: { probeLeaseSeconds?: number; now?: number } = {},
): RouteAdmission {
  const now = options.now ?? Date.now();
  const key = keyOf(provider, model);
  const state = routes.get(key);
  if (state === undefined) return { admitted: true, probe: false };

  if (now < state.until) {
    if (owner !== undefined && state.owner === owner) return { admitted: true, probe: false };
    const left = Math.max(1, Math.ceil((state.until - now) / 1000));
    return {
      admitted: false,
      retryAfterSeconds: left,
      reason: `Route ${provider}/${model} temporarily unavailable (circuit open ${left}s more): ${state.reason}`,
    };
  }

  // Half-open.
  if (state.probe === undefined && now - state.until > HALF_OPEN_IDLE_DROP_MS) {
    routes.delete(key);
    return { admitted: true, probe: false };
  }
  const probe = state.probe;
  if (probe !== undefined && probe.leaseUntil > now && probe.owner !== owner) {
    const left = Math.max(
      1,
      Math.min(HALF_OPEN_RETRY_AFTER_MAX_SECONDS, Math.ceil((probe.leaseUntil - now) / 1000)),
    );
    return {
      admitted: false,
      retryAfterSeconds: left,
      reason: `Route ${provider}/${model} temporarily unavailable (circuit half-open, recovery probe in flight): ${state.reason}`,
    };
  }
  const leaseSeconds = options.probeLeaseSeconds ?? DEFAULT_PROBE_LEASE_SECONDS;
  state.probe = { owner, leaseUntil: now + Math.max(1, leaseSeconds) * 1000 };
  log.info("route circuit half-open: admitting probe", { provider, model, leaseSeconds });
  return { admitted: true, probe: true };
}

/**
 * Release a half-open probe slot held by `owner` without changing the breaker
 * (the probe ended in a failure that is not evidence of a hung route, or the
 * client went away). The next request becomes the probe.
 */
export function releaseRouteProbe(
  provider: string,
  model: string,
  owner: string | undefined,
): void {
  const state = routes.get(keyOf(provider, model));
  if (state?.probe !== undefined && state.probe.owner === owner) state.probe = undefined;
}

/** Returns a human-readable reason when the route is open (skip it), else undefined. */
export function routeBreakerOpenReason(
  provider: string,
  model: string,
  now: number = Date.now(),
): string | undefined {
  const state = routes.get(keyOf(provider, model));
  if (state === undefined || state.until <= now) return undefined;
  const left = Math.ceil((state.until - now) / 1000);
  return `Route ${provider}/${model} temporarily skipped (circuit open ${left}s more): ${state.reason}`;
}

export function tripRouteBreaker(
  provider: string,
  model: string,
  reason: string,
  seconds: number,
  now: number = Date.now(),
  owner?: string,
): void {
  if (!(seconds > 0)) return;
  const until = now + seconds * 1000;
  const key = keyOf(provider, model);
  const prev = routes.get(key);
  if (prev !== undefined && prev.until >= until) {
    // A longer window is already open (e.g. 404/410). Keep it; a failed
    // probe still gives its slot back.
    prev.probe = undefined;
    return;
  }
  routes.set(key, { until, reason, owner, probe: undefined });
  log.warn("route circuit opened", { provider, model, seconds, reason });
}

export function closeRouteBreaker(provider: string, model: string): void {
  if (routes.delete(keyOf(provider, model))) {
    log.info("route circuit closed", { provider, model });
  }
}

export function resetRouteBreakers(): void {
  routes.clear();
}
