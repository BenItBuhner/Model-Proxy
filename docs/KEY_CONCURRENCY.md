# Per-key concurrency

Some upstreams limit concurrent requests per account (for example, 10
concurrent streams per API key). The proxy counts in-flight requests for each
provider key, spreads load across keys, and can enforce a per-key cap so it
does not send a request that will fail with a concurrency 429.

## Configuration

Provider level (`config/providers/<name>.json`):

```json
{
  "concurrency": {
    "max_concurrent_requests_per_key": 10,
    "queue_timeout_seconds": 30
  }
}
```

Route-level override (`config/models/<logical>.json`, inside one
`model_routings[]` entry). It takes precedence over the provider value for that
route:

```json
{ "provider": "subq", "model": "…", "max_concurrent_requests_per_key": 10 }
```

- `max_concurrent_requests_per_key`: a positive integer. If it is omitted or
  `null`, there is no limit and key selection uses plain round-robin.
- `queue_timeout_seconds`: when every usable key is at its cap, a request waits
  up to this many seconds for a slot to free. `0` means it does not wait. The
  default is 30 s. If the route has `overload_retry`, the wait never goes past
  the remaining `max_total_seconds` budget.

## Behaviour

- **Counting.** Every upstream attempt holds a slot on its key until the request
  ends. This covers chat completions, Responses, Anthropic `/v1/messages`,
  Decisions, the Responses WebSocket and hedged candidates, both streaming and
  non-streaming. The slot is released exactly once: on success, at stream end,
  on an upstream error or timeout, on client abort, and when a consumer stops
  reading early. A stuck slot expires after `KEY_CONCURRENCY_LEASE_TTL_SECONDS`
  (default 1800 s) and a warning is logged.
- **Selection with a cap.** Keys that are cooling down or already at the cap are
  skipped. Among the rest, the key with the fewest in-flight requests wins, and
  round-robin order breaks ties. A key at its cap is not marked failed. For
  pooled subscriptions, the scheduler order is kept and the first key with a
  free slot is used.
- **Without a cap.** Key selection is unchanged (round-robin). Requests are still
  counted, so the counts can be observed.
- **All keys at cap.** The request waits for a slot (see
  `queue_timeout_seconds`). It does not cool keys down. If no slot frees in
  time, the route records a transient
  `429 key_concurrency_limit` with `retry_after_seconds: 5`, and the next
  fallback route is tried if there is one. When nothing else can serve the
  request, OpenAI-style endpoints return HTTP 429 with `Retry-After: 5`.
- **Upstream concurrency 429.** When a cap is configured, a 429 from the
  upstream is treated as load in two cases: the key already has at least
  `cap - 1` requests in flight, or the error body names a concurrency limit
  ("concurrent", "simultaneous", …). In that case the key is benched only
  briefly (`KEY_CONCURRENCY_429_COOLDOWN_SECONDS`, default 2 s), the request
  moves to another key, and the error counts as transient for `overload_retry`.
  Every other 429 keeps its configured cooldown.

## Observability

- `GET /v1/admin/key-concurrency` (admin only) returns, for every provider with a
  cap or with requests in flight, the cap and each key's `key_hint` (the last 4
  characters), `active` count and `at_capacity` flag.
- `GET /health/detailed` includes `key_concurrency` with per-provider totals.
- Key selection logs include `activeRequests` and `maxConcurrentPerKey` when a
  cap is set.
