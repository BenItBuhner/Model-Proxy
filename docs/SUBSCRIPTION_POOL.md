# Subscription pool

Attach your own ChatGPT and Claude subscriptions and let the proxy spread your traffic across them. Google is not supported.

The pool is part of the legacy layer: it is on by default and switched off, with its `/v1/accounts*` endpoints and background upkeep, by `MODEL_PROXY_LEGACY_PROVIDERS=off`. Run with the switch off on anything that serves other people.

## Rules

- **Private.** An account serves only the person who attached it. The deployment owner's admin key counts as the owner. Admins can pause or remove any account but cannot route through someone else's, and no API returns stored tokens.
- **Claude only serves Claude Code.** `claude-subscription` accounts are offered only to requests whose `User-Agent` is Claude Code (`claude-cli/…`). The request is forwarded as Claude Code sent it: headers, system prompt and `metadata`. The proxy does not impersonate Claude Code for other clients. The proxy never runs Anthropic's login flow; you paste the token printed by `claude setup-token`.
- **Codex** accounts sign in with the ChatGPT device-code or browser flow. An admin can also import the server's own `~/.codex/auth.json`. Codex refresh tokens rotate, so every refresh goes through one serialized path.

## Scheduling

For each request the pool orders the caller's active accounts for the provider:

1. the account this conversation is already bound to, while its 5-hour headroom lasts (prompt caches are per account);
2. higher `priority` first;
3. accounts whose 5-hour headroom (plan weight × % left) is below `POOL_HEADROOM_RESERVE` go last;
4. accounts with no fresh reading go first, so the pool learns their windows;
5. soonest weekly reset first, so quota that is about to expire gets used;
6. lower weekly use, then least recently used.

The pool skips accounts that are paused, benched, or out of a governing window. Claude's per-model weekly windows (`7d_opus`, `7d_sonnet`) apply only to that model family.

Usage readings come from response headers: `x-codex-primary/secondary-*`, and `anthropic-ratelimit-unified-*` for Claude. For Codex they also come from `GET chatgpt.com/backend-api/wham/usage`, polled every `POOL_USAGE_POLL_SECONDS`. A usage-limit error benches the account until the reset time in the error (plus up to 15 s of jitter). Without a reset time, the bench backs off exponentially from 1 minute to 30 minutes. Ordinary transient 429s keep the normal cooldown handling. Benches and readings are stored in `provider_account_quota` and survive restarts.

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
| `POOL_HEADROOM_RESERVE`           | 10      | Minimum plan weight × % of the 5-hour window left |
| `POOL_STALE_READING_SECONDS`      | 3600    | Older readings count as unknown                   |
| `POOL_SESSION_AFFINITY_SECONDS`   | 3600    | How long a conversation stays bound to an account |
| `POOL_USAGE_POLL_SECONDS`         | 600     | Codex usage poll and token-refresh interval       |
| `POOL_TOKEN_REFRESH_LEAD_SECONDS` | 3600    | Refresh Codex logins this long before they expire |

Plan weights default from the reported plan (Pro or Max 20x = 20, Max = 5, Team = 2, Free = 0.25, otherwise 1). Override them per account.

## Known limits

- Hedged routes use Codex accounts without session affinity and never use Claude accounts. Fusion sub-requests do not use pooled accounts.
- The Responses WebSocket route does not forward client headers to the pool yet.
