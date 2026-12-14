# Subscription pool

Attach your own ChatGPT and Claude subscriptions and let the proxy spread your traffic across them. Google is not supported.

The pool is part of the legacy layer: it is on by default and switched off, with its `/v1/accounts*` endpoints and background upkeep, by `MODEL_PROXY_LEGACY_PROVIDERS=off`. Run with the switch off on anything that serves other people.

## Rules

- **Private.** An account serves only the person who attached it. The deployment owner's admin key counts as the owner. Admins can pause or remove any account but cannot route through someone else's, and no API returns stored tokens.
- **Claude only serves Claude Code.** `claude-subscription` accounts are offered only to requests whose `User-Agent` is Claude Code (`claude-cli/…`). The request is forwarded as Claude Code sent it: headers, system prompt and `metadata`. The proxy does not impersonate Claude Code for other clients. The proxy never runs Anthropic's login flow; you paste the token printed by `claude setup-token`.
- **Codex** accounts sign in with the ChatGPT device-code or browser flow. An admin can also import the server's own `~/.codex/auth.json`. Codex refresh tokens rotate, so every refresh goes through one serialized path.

## Scheduling

For each request the pool orders the caller's active accounts for the provider:

1. the account this conversation is already bound to, while it has headroom (prompt caches are per account);
2. higher `priority` first;
3. accounts whose tightest gating window has less than `POOL_HEADROOM_RESERVE` percent left go last;
4. accounts with no fresh reading go first, so the pool learns their windows;
5. soonest reset of the longest gating window first, so quota that is about to expire gets used;
6. lower use of that window, then least recently used.

The pool skips accounts that are paused, benched, or out of a gating window.

### Plans and windows are discovered, not configured

The proxy has no table of plans, multipliers or windows. Providers change these often: Claude plans differ in whether they have a 5-hour bar, some models get their own weekly bar, and ChatGPT keeps adding Pro tiers. So the pool reads whatever the upstream reports:

- **Windows.** Each `anthropic-ratelimit-unified-<claim>-*` header with a time-shaped claim (`5h`, `7d`, `7d_<model>`), and each key of Claude's `/api/oauth/usage` (`five_hour`, `seven_day`, `seven_day_<model>`, …), is a window. Null keys are windows the plan does not have, so they do not appear. Codex follows `codex-rs`: `x-codex-primary/secondary-*`, any other `x-<limit>-primary-*` family (additional per-model limits, named by `x-<limit>-limit-name`), and `rate_limit` plus `additional_rate_limits[]` from `chatgpt.com/backend-api/wham/usage`.
- **Scope.** A window name's suffix (`fable` in `7d_fable`), or a Codex additional limit's name, is its scope. A scoped window gates only models whose id contains it. Unscoped windows gate every model. A spent per-model bar benches that model on that account, not the whole account.
- **Plan.** The plan is the provider's own id: Codex `plan_type` (`plus`, `prolite`, `pro`, `promax`, …), Claude's `organization.rate_limit_tier` from `/api/oauth/profile`. The UI shows it title-cased (`default_claude_max_5x` → "Max 5x"). When a token cannot read the profile (setup tokens are often inference-only), the plan shows as "not reported" and the windows are learned from response headers.
- **Capacity.** Headroom is compared as percent of each account's own windows, so there are no plan weights to keep up to date.

Both families' usage endpoints are polled every `POOL_USAGE_POLL_SECONDS`, and right after a Claude account is attached. A usage-limit error benches the account until the reset time in the error (plus up to 15 s of jitter). Without a reset time, the bench backs off exponentially from 1 minute to 30 minutes. Ordinary transient 429s keep the normal cooldown handling. Benches and readings are stored in `provider_account_quota` and survive restarts.

A conversation is identified, in order of preference, by:

- a client session header: `x-claude-code-session-id`, `session_id`, `x-session-id`, `x-session-affinity`, `x-opencode-session` or `conversation_id`;
- otherwise `prompt_cache_key`, then `metadata.user_id`, then `conversation_id`;
- otherwise a hash of the system prompt and the first user message.

## Setup

1. Configure a provider of type `codex` and/or `claude-subscription`. Examples ship in `config/providers/`.
2. Add logical models that route to them. Name Claude routes after the ids Claude Code sends:

   ```json
   {
     "logical_name": "claude-opus-5-5",
     "model_routings": [
       {
         "provider": "claude-subscription",
         "model": "claude-opus-5-5",
         "wire_protocol": "anthropic"
       }
     ],
     "fallback_model_routings": []
   }
   ```

3. Attach accounts on the **Subscriptions** page.
4. Point Claude Code at the proxy with your own proxy key:

   ```sh
   export ANTHROPIC_BASE_URL=https://your-proxy
   export ANTHROPIC_AUTH_TOKEN=<your proxy API key>
   ```

## Settings

| Variable                          | Default | Meaning                                           |
| --------------------------------- | ------- | ------------------------------------------------- |
| `POOL_HEADROOM_RESERVE`           | 10      | Minimum % left in the tightest gating window      |
| `POOL_STALE_READING_SECONDS`      | 3600    | Older readings count as unknown                   |
| `POOL_SESSION_AFFINITY_SECONDS`   | 3600    | How long a conversation stays bound to an account |
| `POOL_USAGE_POLL_SECONDS`         | 600     | Usage poll and token-refresh interval             |
| `POOL_TOKEN_REFRESH_LEAD_SECONDS` | 3600    | Refresh Codex logins this long before they expire |

## Known limits

- Hedged routes use Codex accounts without session affinity and never use Claude accounts. Fusion sub-requests do not use pooled accounts.
- The Responses WebSocket route does not forward client headers to the pool yet.
