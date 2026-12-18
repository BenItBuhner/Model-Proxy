# Routing reliability: breaker, retry budget, cooldown waits

How `FallbackRouter` (`packages/server/src/routing/fallback.ts`) behaves when an
upstream hangs or throttles. Written after the 2026-12-18 NVIDIA NIM incident
(`kimi-k3.1-pro`, a single route with 3 keys): first tokens stopped arriving
and requests hung for 15–19 minutes before returning 503.

## Route circuit breaker (`routing/route-breaker.ts`)

- A pre-output first-token / no-response timeout opens the route's circuit
  for `MODEL_PROXY_ROUTE_BREAKER_SECONDS` (default 180 s). Upstream 404 / 410
  open it for `MODEL_PROXY_ROUTE_BREAKER_GONE_SECONDS` (default 600 s).
- **The breaker is honoured for every route, including the only route of a
  model.** While it is open, other requests fail fast: they record a 503
  `RouteCircuitOpen` error with `retry_after_seconds`, fall through to the
  next route if there is one, and otherwise return `503` with a
  `Retry-After` header.
- The request that opened the circuit keeps its own bounded timeout retry
  (see `max_timeout_retries` below).
- **Half-open:** once the window ends, exactly one request is admitted as a
  recovery probe. The probe holds a lease of the route timeout + 30 s.
  Concurrent requests fail fast with `Retry-After` of 30 s or less.
  - Probe gets its first token or succeeds: the circuit closes.
  - Probe times out: the circuit re-opens.
  - Probe fails any other way (for example 503 or 429): the slot is released
    and the next request probes.

## `overload_retry` (per route)

| field                                                   | default                                 | meaning                                                                                                                                                           |
| ------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_total_seconds`                                     | 300                                     | Hard retry deadline for this route. It is measured from the route's first attempt and includes the time spent in attempts.                                        |
| `max_timeout_retries`                                   | **1** (new)                             | Extra passes allowed after first-token / no-response timeouts within one request. `0` means a timeout is never retried. 429 / 503 / 502 retries are not affected. |
| `min_attempt_seconds`                                   | `min(30, max_total_seconds / 10)` (new) | A retry attempt (next key, next pass, 429 retry) only starts if at least this much budget remains.                                                                |
| `base_delay_seconds`, `max_delay_seconds`, `max_passes` | unchanged                               | Exponential backoff with jitter between passes.                                                                                                                   |

- The **first attempt** on a route always gets the full configured timeout
  (`timeout_seconds` / `nonstream_timeout_seconds`). This keeps slow but
  valid runs alive.
- Every **retry** attempt has its timeouts capped to the remaining budget.
- A retry whose timeout was capped and then hit does not trip the breaker
  and does not cool its key down. It never got the route's real window, so
  the timeout says nothing about the route's health.
- When the client aborts, retries, backoffs and cooldown waits stop
  immediately and an `AbortError` is raised.

## Keys and proxies in cooldown

- A key that missed its first token is cooled down for
  `MODEL_PROXY_TIMEOUT_KEY_COOLDOWN_SECONDS` (default 60 s), so the retry
  uses a different key.
- When every key (or every egress proxy) of a route is cooling down, the
  router no longer spins empty backoff passes. Instead:
  - With `overload_retry`, it sleeps until the soonest key or proxy
    recovers, if that fits within the remaining budget.
  - Otherwise it fails fast with `Retry-After` set to the recovery time.

## Speculative hedging

Unchanged and deliberately **not** enabled for overload retries. Parallel
requests across keys would add load to a provider that is already
overloaded.

## Logs

These routing log lines carry `request_id`:

- attempting (stream and non-stream) and route succeeded
- route failed, upstream stall timeout, `api key failed`
- 429 retry, overload retry, cooldown wait, budget exhausted
- circuit open / half-open probe
- all routes failed

Grep a single request with `jq 'select(.request_id=="<id>")'`.
