# Design: health-based route ordering per alias + an STT last resort

Status: proposal (no code yet). Scope: `packages/server/src/routing`, `packages/server/src/audio`, `packages/server/src/providers`.

## Problem

Each alias (`config/models/*.json`, `config/audio-models/*.json`) lists its routes in a fixed order. When the first route is degraded (slow first token, 5xx/overloaded, quota 429s), every request still tries it first and pays its timeout before moving on. Cooldowns help after hard failures, but slow-but-alive routes are never demoted, and an alias whose free routes are all exhausted has no deliberate last resort.

## Proposal

1. **Per-(alias, route) health score** kept in memory and fed by the executor's existing outcome classification (`routing/error-classification.ts`):
   - success rate and p50/p90 time-to-first-token over a sliding window (e.g. last 50 attempts or 15 min);
   - recent transient failures (overloaded, queue limit, timeouts, pre-output stream drops) weigh more than old ones (exponential decay);
   - routes in cooldown keep their current behaviour (skipped until the cooldown ends).
2. **Ordering rule:** the configured order stays the default. A route is moved behind its next sibling only when its score falls below a threshold _and_ the sibling is healthy; it moves back when it recovers. Ties keep config order, so a healthy alias behaves exactly as today.
3. **Opt-out per alias:** `"routing": { "order": "config" }` pins the configured order (for aliases that must stay on one route, e.g. single-route models that should retry rather than fall back).
4. **Probing:** a demoted route still gets a small share of traffic (e.g. 1 in 20 requests) so it can recover without a separate prober.
5. **Observability:** expose the score and current order per alias on the admin metrics endpoint; log order changes at info level.

## STT last resort

- New optional route type for audio aliases: `"last_resort": true`. It is only tried after every other route failed or is cooling down.
- Two kinds, both **disabled by default**:
  - self-hosted (an OpenAI-compatible Whisper server on the operator's own hardware), or
  - a paid provider, guarded by `max_requests_per_day` and an explicit `allow_paid: true` flag so it can never be enabled by accident.
- No spend is introduced by this design; enabling a paid route is an operator decision.

## Adapter layout

Provider-specific HTTP/SDK code already lives in `packages/server/src/providers/*` (text) and `packages/server/src/audio/*` (speech); these are the adapter directories. Documented exceptions:

- `packages/server/scripts/responses-openai-sdk-conformance.ts` imports the `openai` SDK as a conformance test client;
- `packages/server/src/accounts/codex-oauth.ts` names its provider's OAuth host.
  A later refactor can move both trees under `src/adapters/<provider>/` without behaviour changes.

## Follow-ups (separate PRs)

- Validated config module (zod) so routing knobs such as thresholds and window sizes are read in one place; today ~78 `process.env` reads are spread over ~38 server files.
- Unit tests: scoring decay, demotion/recovery hysteresis, opt-out, last-resort gating.
