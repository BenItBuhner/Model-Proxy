# API-first architecture

## Product boundary

Model Proxy is an authenticated, operator-hosted router for official provider HTTP APIs. Operators supply API credentials through environment overrides or the encrypted local configuration store. Logical model names map to ordered provider routes and fallbacks.

Supported upstream transports are:

- OpenAI-compatible HTTP APIs, including native Responses endpoints when configured;
- Anthropic APIs;
- Gemini APIs;
- audio transcription through the configured official provider adapters.

OpenAI Chat Completions, OpenAI Responses (HTTP and WebSocket), Codex CLI protocol compatibility, and Anthropic Messages remain supported **client-facing protocols**. Supporting Codex CLI as a client is independent of the legacy `codex` upstream below.

### Legacy transports (kept, switchable)

The consumer-subscription and browser-session transports that existing local deployments rely on are kept as a separate, switchable layer:

- the private [subscription pool](SUBSCRIPTION_POOL.md): ChatGPT/Codex OAuth (`codex`) and Claude `setup-token` (`claude-subscription`) accounts, each usable only by the person who attached it;
- OpenCode Zen (`opencode`), SuperGrok OAuth (`supergrok`), Prism/Astra (`prism-astra`) and Kimi Web (`kimi-web`);
- attached provider accounts (`/v1/accounts*`) and the Prism and Kimi worker bridges.

They are **on by default**, so an existing server keeps working with no change. Set `MODEL_PROXY_LEGACY_PROVIDERS=off` for an official-API-only server: routes to these providers are skipped with an explicit reason, their adapters refuse to build, and the account and worker endpoints are not mounted. The list lives in `LEGACY_PROVIDER_TYPES` (`packages/contracts/src/schemas/provider.ts`) and the switch in `packages/server/src/providers/legacy.ts`.

Hosted or multi-tenant deployments (anything serving people other than the operator) must run with the switch off: these transports use the operator's personal subscriptions and are not meant to be resold or shared. Do not silently route a legacy logical model to a paid official API.

A model with no surviving route must be retired explicitly or migrated through an operator-approved replacement decision. A same-named logical model may be retained with explicit official routes when that compatibility alias is desired.

## Runtime layout

- `packages/contracts` contains shared wire and configuration schemas.
- `packages/server` owns authentication, configuration, routing, quotas, persistence, and provider adapters.
- `apps/web` is a static Next.js administration and self-service UI served by the API process.
- `apps/cli` launches the same server and UI; it is not a separate routing engine.
- `config/` contains packaged examples. Writable configuration belongs under the explicit data directory, and operational state belongs under the storage directory.

Tests must use temporary configuration/storage roots and fake providers. The standard server suite preloads `tests/no-external-network.ts`, which removes inherited credentials and rejects unmocked non-loopback HTTP requests.

## Authentication and authorization

There are two distinct local identity mechanisms:

1. browser sessions for local users and administrators;
2. Model Proxy client API keys for API clients and scoped access.

Authentication alone does not authorize administration. `/v1/admin/*` requires an owner/administrator principal and, for scoped API keys, an administrative or wildcard scope. Existing owner-only operations remain owner-only. `/v1/user/*` provides authenticated self-service access without granting configuration, log, secret, user-management, or storage administration.

Provider credentials are server-side secrets. Browser sessions use HTTP-only cookies; `Secure` is set only for deployments/requests where HTTPS behavior is explicitly safe. Raw browser-local API-key persistence and provider-session token capture are not part of the architecture.

## Configuration safety

Operator environment variables are authoritative over UI-managed values. Malformed JSON must fail closed rather than being interpreted as an empty configuration. Secret and settings writes are atomic and use restrictive permissions. Bundle Apply is valid only for the exact bundle and options most recently previewed; changing sections, conflict policy, or strictness requires a new preview.

A bundle can contain unmasked provider credentials. Treat exports and migration backups as sensitive local files, never as test fixtures, pull-request attachments, logs, or chat output.

## Request accounting

Each incoming request receives a unique internal identity even if callers reuse `X-Request-ID`. Caller identity, when retained, is metadata rather than a persistence key. Reservation/finalization accounting covers HTTP and Responses WebSocket flows without charging a request twice. Request, token, cost, and concurrency limits must fail before upstream dispatch when their configured limits are exhausted.

## Verification

Run the standard gate with the pinned runtime:

```bash
bun install --frozen-lockfile
bun run check
```

Run the isolated browser demo after installing Chromium:

```bash
bunx playwright install chromium
bun run demo:api-first
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use an existing system Chrome. The demo uses isolated loopback port `19876` by default; set `PLAYWRIGHT_API_FIRST_PORT` to a different free port for an explicit parallel local run. It starts a new loopback server with a scrubbed environment, temporary data/storage directories, and a local fake OpenAI-compatible upstream. It exercises login, admin CRUD, an actual routed completion, bundle export/preview/apply, removed-route behavior, and confirmed deletion. It never reuses an existing server or the default production data directory.

CI separately enforces unit/integration checks, builds, the browser workflow, and a Docker health/static-UI/authentication smoke test. Live provider SDK conformance is opt-in and is never required by the offline gate.
