/**
 * Short-lived per-route circuit breaker.
 *
 * A route (provider + upstream model) that just stalled past its
 * time-to-first-byte budget, or that the upstream reports as gone (404/410),
 * is skipped for a few minutes so follow-up requests fail over immediately
 * instead of paying the same timeout again. State is process-local and
 * self-expiring; a success on the route closes it early.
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

interface OpenState {
  until: number;
  reason: string;
}

const openRoutes = new Map<string, OpenState>();

function keyOf(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

function openState(provider: string, model: string, now: number): OpenState | undefined {
  const key = keyOf(provider, model);
  const state = openRoutes.get(key);
  if (state === undefined) return undefined;
  if (state.until <= now) {
    openRoutes.delete(key);
    return undefined;
  }
  return state;
}

/** Seconds until the open circuit expires, or undefined when the route is closed. */
export function routeBreakerRetryAfterSeconds(
  provider: string,
  model: string,
  now: number = Date.now(),
): number | undefined {
  const state = openState(provider, model, now);
  if (state === undefined) return undefined;
  return Math.max(1, Math.ceil((state.until - now) / 1000));
}

/** Returns a human-readable reason when the route is open (skip it), else undefined. */
export function routeBreakerOpenReason(
  provider: string,
  model: string,
  now: number = Date.now(),
): string | undefined {
  const state = openState(provider, model, now);
  if (state === undefined) return undefined;
  const left = Math.ceil((state.until - now) / 1000);
  return `Route ${provider}/${model} temporarily skipped (circuit open ${left}s more): ${state.reason}`;
}

export function tripRouteBreaker(
  provider: string,
  model: string,
  reason: string,
  seconds: number,
  now: number = Date.now(),
): void {
  if (!(seconds > 0)) return;
  const until = now + seconds * 1000;
  const key = keyOf(provider, model);
  const prev = openRoutes.get(key);
  if (prev !== undefined && prev.until >= until) return;
  openRoutes.set(key, { until, reason });
  log.warn("route circuit opened", { provider, model, seconds, reason });
}

export function closeRouteBreaker(provider: string, model: string): void {
  if (openRoutes.delete(keyOf(provider, model))) {
    log.info("route circuit closed", { provider, model });
  }
}

export function resetRouteBreakers(): void {
  openRoutes.clear();
}
