# Model-Proxy

OpenAI- and Anthropic-compatible LLM proxy on **Bun** and **TypeScript**. Route logical model names to multiple upstream providers with API-key rotation, cooldowns, format conversion, streaming, optional tool-call enforcement, and a built-in admin UI.

![Model Proxy Banner](assets/github/model-proxy-banner.png)

## Features

- **Logical models** — `config/models/<name>.json` maps a client-facing id to one or more provider routes and fallbacks
- **Multi-provider routing** — OpenAI-compatible and Anthropic wire protocols (Groq, Cerebras, Gemini, OpenRouter, Nahcrof, etc.)
- **API key fallback** — rotate keys and cool down failed keys per provider
- **Format conversion** — OpenAI ↔ Anthropic at the proxy boundary
- **Streaming** — SSE for chat completions
- **[MP Connect](docs/MP_CONNECT.md)** — pair deployments and pool explicitly shared OpenAI chat routes over a bidirectional encrypted connection
- **Context window metadata** — `GET /v1/models` exposes `context_window`, `context_length`, and `limit.context` for harness compaction
- **Audio** — OpenAI-style `/v1/audio/transcriptions`; one logical model `transcribe-1` routes to Groq Whisper models with Gemini 3.5 Transcribe (native API) as fallback
- **Subscription pool** — attach your own ChatGPT (Codex) and Claude subscriptions; requests use the account whose weekly window resets soonest, stay on one account per conversation, and fail over when a 5-hour or weekly limit is hit. See [Subscription pool](docs/SUBSCRIPTION_POOL.md)
- **Admin UI** — Next.js static app served at `/` (models, providers, keys, subscriptions, test bench, bundle import/export)

## API-first boundary

Official provider HTTP APIs with operator-supplied credentials are the primary upstreams. The legacy layer — the private [subscription pool](docs/SUBSCRIPTION_POOL.md) for your own ChatGPT (Codex) and Claude subscriptions, plus OpenCode Zen, SuperGrok OAuth, Prism/Astra and Kimi Web — is kept for existing local setups and is on by default; set `MODEL_PROXY_LEGACY_PROVIDERS=off` for an official-API-only server, and always for anything that serves other people. See [API-first architecture](docs/API_FIRST.md) and the [gated migration runbook](docs/API_FIRST_MIGRATION.md).

## Requirements

- [Bun](https://bun.sh) ≥ 1.4.4 (pinned in `.bun-version` for runtime, CI, and tests; 1.4.4 fixes CVE-2026-111497)
- Docker optional (recommended for production)

## Quick start (Docker)

```bash
cp .env.example .env
# Edit .env: set CLIENT_API_KEY and provider API keys

docker compose build
docker compose up -d

curl -s http://127.0.0.1:9876/health
curl -s -H "Authorization: Bearer $CLIENT_API_KEY" http://127.0.0.1:9876/v1/models
```

Default listen address: `http://127.0.0.1:9876`  
Admin UI: `http://127.0.0.1:9876/` (old `/setup/` links redirect)

## Quick start (local dev)

```bash
bun install

# Terminal 1 — API server (hot reload). On first boot it prints a one-time
# link that creates the owner account — no .env needed.
bun run dev

# Terminal 2 — admin UI (optional; or rely on Docker-built web-static)
cd apps/web && bun run dev
```

With only the API process, open the admin UI after building it once:

```bash
bun run build:web
# Serves from apps/web/out when MODEL_PROXY_WEB_ROOT is unset
```

## Project layout

Bun workspaces monorepo:

| Path                   | Purpose                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `packages/server/`     | Engine: Hono server, routing, providers, config, storage (+ `tests/`)                                                      |
| `packages/contracts/`  | Shared Zod schemas and API wire types (server + web)                                                                       |
| `apps/web/`            | Next.js admin UI (exported to `apps/web/out`, copied as `web-static` in Docker)                                            |
| `config/providers/`    | Provider endpoint + auth JSON (often gitignored locally; samples may ship in repo)                                         |
| `config/models/`       | Per logical model routing JSON (gitignored locally)                                                                        |
| `config/templates/`    | Templates for new provider/model files                                                                                     |
| `config/audio-models/` | Audio transcription routing (`transcribe-1.json`: Groq `openai_audio` primary routes, Gemini `gemini_transcribe` fallback) |

## Configuration

### Data directory (config-first)

All persistent configuration lives in one data directory — default
`~/.model-proxy` (override with `--data-dir` or `MODEL_PROXY_DATA_DIR`):

| Path                                                        | Purpose                                             |
| ----------------------------------------------------------- | --------------------------------------------------- |
| `config/settings.json`                                      | Plain runtime settings (managed from the admin UI)  |
| `config/secrets.json`                                       | API keys and other secrets, sealed with AES-256-GCM |
| `config/providers/` `config/models/` `config/audio-models/` | Routing JSON                                        |
| `storage/`                                                  | SQLite, completions archive, analytics              |

On first boot the server prints a one-time link (`/owner-setup?code=…`). Open
it, pick an email and password, and that account becomes the owner; its first
API key is generated for you. Everyone else signs up with email and password
and confirms their address. See [docs/AUTH.md](docs/AUTH.md). For production, the hosted profile hands sign-in to Clerk and shares keys and usage across instances through Convex: [docs/HOSTED_PROFILE.md](docs/HOSTED_PROFILE.md). Legacy `.env`
files and `config/` directories are migrated into the data dir automatically.

### Environment overrides (optional)

A `.env` file is never required. Any real environment variable (or `.env`
entry) overrides the UI-managed config store — useful for locked-down
deploys. Common overrides: `CLIENT_API_KEY`, `HOST`/`PORT`, `CORS_ORIGINS`,
`LOG_LEVEL`, `KEY_COOLDOWN_SECONDS`, `ENFORCE_TOOL_CALL_*`, provider keys
like `GROQ_API_KEY`. See [.env.example](.env.example) for the full list.

### Logical model example

`config/models/turbo.json`:

```json
{
  "logical_name": "turbo",
  "timeout_seconds": 20,
  "default_cooldown_seconds": 10,
  "context_window": 131072,
  "model_routings": [{ "provider": "cerebras", "model": "zai-glm-4.7" }],
  "fallback_model_routings": []
}
```

Optional `context_window` on the model or on a route overrides discovery when upstream metadata is missing.

## API surface

| Method        | Path                                                                            | Auth                                                     | Notes                                                            |
| ------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------- |
| GET           | `/health`                                                                       | No                                                       | Liveness                                                         |
| GET           | `/health/ready`                                                                 | No                                                       | Readiness for blue/green deploys                                 |
| GET           | `/health/detailed`                                                              | No                                                       | Models/providers counts, readiness, deploy metadata              |
| GET           | `/v1/models`                                                                    | Bearer                                                   | OpenAI list + context metadata                                   |
| POST          | `/v1/chat/completions`                                                          | Bearer                                                   | OpenAI chat                                                      |
| POST          | `/v1/chat/completions/stream`                                                   | Bearer                                                   | Forces `stream: true`                                            |
| POST          | `/v1/responses`                                                                 | Bearer                                                   | OpenAI Responses, native or routed                               |
| WS            | `/v1/responses`                                                                 | Bearer                                                   | Streaming `response.create` events                               |
| GET           | `/v1/responses/:responseId`                                                     | Bearer                                                   | Retrieve a stored response                                       |
| DELETE        | `/v1/responses/:responseId`                                                     | Bearer                                                   | Delete a stored response                                         |
| POST          | `/v1/decisions`                                                                 | Bearer                                                   | OpenRouter Decisions API passthrough (e.g. `raven-1`)            |
| POST          | `/v1/systemone`                                                                 | Bearer                                                   | Alias of `/v1/decisions`                                         |
| POST          | `/v1/messages`                                                                  | Bearer                                                   | Anthropic messages                                               |
| POST          | `/v1/audio/transcriptions`                                                      | Bearer                                                   | Audio STT                                                        |
| POST          | `/v1beta/interactions`                                                          | Bearer, `x-goog-api-key`, or `?api_key=`                 | Create a Gemini Live Interactions session (`store` forced false) |
| POST          | `/v1beta/interactions/:id/auth_tokens`                                          | Owner auth                                               | Mint an interaction-scoped ephemeral token                       |
| DELETE        | `/v1beta/interactions/:id/auth_tokens/:token`                                   | Owner auth                                               | Revoke an ephemeral token                                        |
| POST          | `/v1beta/interactions/:id:webrtc`                                               | Owner auth or minted `auth_token`                        | SDP offer/answer passthrough                                     |
| WS            | `/v1beta/interactions/live`                                                     | Bearer, `x-goog-api-key`, `?api_key=`, or `?auth_token=` | Live Interactions relay                                          |
| WS            | `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | Same, except `auth_token`                                | `gemini-live-1` Bidi relay                                       |
| GET           | `/*`                                                                            | Public assets; API calls need auth                       | Admin UI static assets (root)                                    |
| `/v1/admin/*` | Session or Bearer                                                               | Config CRUD, logs, bundle import                         |

Chat responses keep the **logical** `model` id the client requested.

Responses requests use the logical model's routing graph. Routes with
`wire_protocol: "responses"` invoke a provider's native Responses transport;
OpenAI-compatible and Anthropic routes are converted at the protocol boundary.
Stored responses and canonical input/output items back `previous_response_id`
chaining, with SQLite persistence, TTL, and owner isolation. The official SDK
conformance harness can be run against an isolated or deployed instance with:

```bash
CLIENT_API_KEY=... MODEL_PROXY_BASE=http://127.0.0.1:9876/v1 \
  MODEL_PROXY_MODEL=glm-5.2 bun run test:responses-sdk
```

For a native provider, configure `endpoints.responses` and optionally
`endpoints.responses_streaming` in addition to the normal completion paths.

### Context window resolution (`GET /v1/models`)

For each logical model (primary route `model_routings[0]`):

1. Upstream provider `GET /v1/models` (cached)
2. `provider.models.<id>.context_length` in provider JSON
3. Route or model `context_window` in config
4. `DEFAULT_CONTEXT_WINDOW` env
5. `128000` system default

## CLI

The launcher starts the server and opens the admin UI by default. Use [MP Connect headless commands](docs/MP_CONNECT_HEADLESS.md) for browser-free pairing, outbound-only peer operation and permission management.

```bash
# Launcher (opens the admin UI in your browser)
bun run apps/cli/src/main.ts            # or: bunx model-proxy (when published)

# Single-file native binary (no Bun install needed on the target machine)
bun run build:cli                        # -> dist/model-proxy
./dist/model-proxy --port 9876 --data-dir ~/.model-proxy
```

Flags: `--host`, `--port`, `--data-dir`, `--no-open`, `--version`, `--help`.

The raw server entrypoint (no browser handling; used by Docker) is
`packages/server/src/cli/main.ts` with `--host`, `--port`, `--data-dir`,
`--log-level`.

## Desktop app (Electron)

`apps/desktop` wraps the exact same engine and UI in an installable shell:
the Electron main process spawns the compiled server binary as a sidecar on
a free localhost port, stores all data under the OS app-data path, and
auto-logs-in with a per-install admin key — no login screen, no terminal.

```bash
bun run build:cli && bun run build:web       # build the sidecar + UI once
cd apps/desktop && bun install
bun run start                                # launch the app
bun run dist                                 # build installers (dmg/nsis/AppImage/deb)
```

The desktop app is intentionally NOT part of the Bun workspaces so normal
installs never download Electron.

## Scripts

```bash
bun run dev             # API with --hot
bun run start           # API production mode
bun run test            # contracts + server + migration + UI tests
bun run test:migration  # synthetic two-phase migration rehearsal
bun run typecheck       # all workspaces, migration utility, and Playwright
bun run build:web       # build admin UI → apps/web/out
bun run demo:api-first  # static build + isolated real-browser demo
bun run check           # format, lint, typecheck, tests, and all primary builds
```

## Docker

- **Image:** `model-proxy:v2` (see [Dockerfile](Dockerfile))
- **Compose (dev):** [docker-compose.yml](docker-compose.yml) — bind-mounts `./config` and `./.env`
- **Compose (prod):** [docker-compose.prod.yml](docker-compose.prod.yml) — named volume for config
- **Compose (zero-downtime):** [docker-compose.bluegreen.yml](docker-compose.bluegreen.yml) — Caddy frontdoor on `:9876`, blue/green backends on loopback debug ports `9877`/`9878`

```bash
# Single-container dev path. This recreates the container and can interrupt
# active agents, so do not use it for production rebuilds.
docker compose up -d --build
docker compose -f docker-compose.prod.yml up -d --build

# Production-safe blue/green path.
scripts/deploy-model-proxy.sh status
scripts/deploy-model-proxy.sh bootstrap   # first blue/green start
scripts/deploy-model-proxy.sh deploy      # rebuild + switch + drain old
scripts/deploy-model-proxy.sh rollback    # flip back to previous image/color
```

In blue/green mode, host port `9876` belongs to Caddy. The backend containers must not publish `9876` directly; the deploy script starts the inactive color, waits for `/health/ready`, reloads Caddy to the new upstream, then gives the old color a long graceful shutdown window for active streams.

For the one-time migration from the legacy single `model-proxy` container, `bootstrap` can prepare the blue backend while the legacy container still serves `9876`, but Caddy cannot bind `9876` until the legacy container stops. The script prints the exact stop/rerun command at that point; future `deploy` runs are blue/green and avoid the port gap.

## Development

```bash
bun test
bun run typecheck
```

Tests live under `packages/contracts/tests/`, `packages/server/tests/`, `apps/web/tests/`, `scripts/api-first-migration/tests/`, and `tests/e2e/`. Ordinary tests use temporary configuration/storage roots and fake providers; the server suite rejects unmocked non-loopback network access. The browser demo starts its own scrubbed loopback server and fake upstream rather than reusing a running service or default data directory.

## License

MIT (see repository license file if present).
