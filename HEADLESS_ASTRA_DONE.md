# HEADLESS_ASTRA_DONE — blocked by Prism backend model allowlist (2026-09-17)

## Result

**Astra not working.** Sol green. **Terra green (new).** Root cause is a Prism _backend_ rejection of the model id, proven from the error body — not our handshake, metadata, sandbox, or session.

## The proof (scrubbed, 2026-09-17 ~11:05 UTC)

`response_with_tools_start` with `model=gpt-6-astra` (effort `xhigh` and `medium`) returns HTTP 200 / `status=completed` / `response.status=error` whose payload the agent used to discard. Dumped:

```
httpStatus: 400
rootCause:  POST http://crixet-backend.oai-science.svc.cluster.local:8081/codex_v2_restore_start failed (400 Bad Request)
codexRequestDebug.error.bodyText: {"error":{"message":"400: Unsupported assistant model","type":"server_error"}}
```

Allowlist sweep (one start per id, same session + fresh sandbox): only `gpt-5.6-sol` and `gpt-5.6-terra` pass the model gate (and _omitting_ `model`, which defaults server-side). `gpt-6-astra`, `gpt-6`, `gpt-6.0-astra`, `astra`, `gpt-6-astra-xhigh`, `gpt-5.6-astra`, `gpt-5.5`, `gpt-5.6`, `o3`, and a bogus id all get `400: Unsupported assistant model` in ~0.6 s.

## Statsig before/after

|                             | Sep 16            | Sep 17                                   |
| --------------------------- | ----------------- | ---------------------------------------- |
| `prism_codex_models.models` | astra, sol, terra | sol, terra                               |
| `free_model`                | gpt-5.6-terra     | gpt-5.5 (backend rejects it too)         |
| `lcut`                      | —                 | 2026-09-17 **08:20:01Z** (config edited) |

Session identity confirmed: email == `bbruhner@gmail.com`, `user.id == PRISM_USER_ID`, `userTier=logged_in`, `plan_type=null`, one personal workspace (`GET /auth/workspaces`), one project (`GET /api/projects`), `prism_workspace_switcher` gate false. There is no alternate workspace or project to switch to.

## Working paths

```bash
curl -s http://127.0.0.1:9876/v1/chat/completions \
  -H "Authorization: Bearer $CLIENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.6-sol","messages":[{"role":"user","content":"Reply ONLY: PONG"}]}'
# → HTTP 200 content PONG
# also: gpt-5.6-terra (HTTP 200 PONG in 9 s), gpt-5.6-terra-high, gpt-5.6-terra-xhigh
```

Effort via `-high` / `-xhigh` logical names or `reasoning_effort` (UI enum: low|medium|high|xhigh).

## Fixes landed while debugging

- systemd prism-agent on Sol-proven sandbox handshake (`/api/y` + wait-for-sync)
- omit null `userId` in provider; agent fills from `/api/auth/session`
- `PRISM_USER_ID` in `.env`
- **agent surfaces backend error**: worker error message now ends with `[backend: 400: Unsupported assistant model]`, codes `prism_unsupported_model` / `prism_backend_NNN`; scrubbed `start-resp` log gains `backend_http`, `root_cause`, `backend_message`
- **Terra routes**: `config/models/gpt-5.6-terra{,-high,-xhigh}.json`
- docs: `docs/ASTRA_NETWORK_DIFF.md`, `docs/prism-astra-probe/`

## Operational caveats

- **Prism degraded flap** 11:27–11:56Z: Sol _and_ Astra returned inner `502 Bad Gateway` from the same backend call; recovered 12:13Z. A 502 on Astra during a flap is not a status change.
- **Remote stale worker** `hl_2957ad70` (headless prism-agent, old code) claims jobs through the Cloudflare tunnel since ≥09:31Z; not on this host. Check blue log `prism job claimed … workerId` to see which worker answered a smoke.

## How to unblock Astra

Only OpenAI can: Astra must reappear in Statsig `prism_codex_models` _and_ in the crixet backend allowlist. Detect it with one start per 15–20 min (throwaway probe or `gpt-6-astra` smoke) — the moment the error stops being `Unsupported assistant model`, re-smoke `gpt-6-astra` + `-xhigh` then medium; the wire path is ready.

Updated: 2026-09-17T12:30Z
