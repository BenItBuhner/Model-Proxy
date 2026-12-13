# Astra network diff (2026-09-17 CT)

Directional use of Sep 16 Prism Network captures vs live headless worker on Local Server.
Secrets omitted: only lengths, prefixes, booleans, and non-secret enums.

## Summary

| Check                               | Result                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `PRISM_USER_ID` in `.env`           | **PRESENT** after extract — length **36** (UUID). Was absent at start of this pass.                           |
| userId on live start                | **set** (after `/api/auth/session` backfill + env wire)                                                       |
| Statsig `prism_codex_models`        | **Sol + Terra only** — **no Astra** (ruleID=`default`)                                                        |
| `/api/ff/initialize` astra mentions | **0** (sol mentions ≥1)                                                                                       |
| Sol smoke `:9876`                   | **HTTP 200** content `PONG` (12:13Z; was inner 502 during 11:27–11:56Z Prism flap)                            |
| Astra `xhigh` / `medium`            | Prism start **HTTP 200** → inner `status=error` → **backend `400: Unsupported assistant model`** → MP **503** |
| Terra in Model-Proxy routes         | **SHIPPED** `gpt-5.6-terra{,-high,-xhigh}` → **HTTP 200** `PONG` (12:13Z)                                     |
| Backend model allowlist (live)      | exactly `{gpt-5.6-sol, gpt-5.6-terra}` — every other id incl. `gpt-6-astra` is rejected                       |

**Root cause (PROVEN 2026-09-17 ~11:05 UTC):** the Prism inner error payload carries `rootCause` + `codexRequestDebug` that the agent previously discarded. Dumped scrubbed:

```
payload.httpStatus = 400
payload.rootCause  = "POST http://crixet-backend.oai-science.svc.cluster.local:8081/codex_v2_restore_start failed (400 Bad Request)"
payload.codexRequestDebug.error.bodyText = {"error":{"message":"400: Unsupported assistant model","type":"server_error"}}
```

The **crixet backend rejects `gpt-6-astra` by model allowlist** at `codex_v2_restore_start`. It is not metadata shape, not sandbox, not `userId`, not effort. Identical for `xhigh` and `medium`.

**Backend allowlist sweep (same session, fresh sandbox, effort `medium`, one start per id):**

| model id sent                                                                                        | backend result                                 |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `gpt-5.6-sol`, `gpt-5.6-terra`                                                                       | **pass** model gate (turn proceeds to sandbox) |
| _(model omitted)_                                                                                    | pass model gate (backend default)              |
| `gpt-6-astra`, `gpt-6`, `gpt-6.0-astra`, `gpt6-astra`, `astra`, `gpt-6-astra-xhigh`, `gpt-5.6-astra` | `400: Unsupported assistant model` (~0.6 s)    |
| `gpt-5.5` (current Statsig `free_model`!), `gpt-5.6`, `gpt-5.5-terra`, `o3`, `bogus-model-zzz`       | `400: Unsupported assistant model`             |

So the live allowlist for this account is exactly **{gpt-5.6-sol, gpt-5.6-terra}**.

**Statsig drift (before/after):**

|                             | Sep 16            | Sep 17 (09:55Z, 11:06Z, 12:20Z)              |
| --------------------------- | ----------------- | -------------------------------------------- |
| `models`                    | astra, sol, terra | **sol, terra**                               |
| `free_model`                | `gpt-5.6-terra`   | `gpt-5.5` (which the backend itself rejects) |
| `ruleID`                    | (not recorded)    | `default`                                    |
| `lcut` (last config update) | —                 | `1789633201956` = **2026-09-17 08:20:01Z**   |

The dynamic config was edited server-side at 08:20Z Sep 17; Astra was removed from the default rule and the backend allowlist at the same time. Nothing client-side can route around a backend model rejection.

**Account / entitlement facts (scrubbed):** session email == `bbruhner@gmail.com` (**true**), `user.id == PRISM_USER_ID` (**true**), `userTier=logged_in`, `plan_type=null`, `api_subscription_plan_types=[]`, `beta_program_enrolled=false`, `auth_state=siwc_linked`. `GET /auth/workspaces` → exactly **one** workspace (`kind=personal`, `planType=null`); Statsig gate `prism_workspace_switcher=false`. `GET /api/projects` → exactly **one** project (`New Project`). No alternate workspace/project exists to switch to.

**Secondary (ruled down):** missing `userId` — was a real metadata bug (absent while UI always sends it) and is now fixed; Astra still fails with `userId: set`. Effort enum (`xhigh`/`medium`) matches Sep 16 proven Network; not the blocker.

**Prism degraded flap:** 11:27–11:56Z Sol _and_ Astra both returned inner `502 Bad Gateway` from the same `codex_v2_restore_start` (backend outage, not model gate). Recovered by 12:13Z (Sol PONG again). During the flap Astra's error is 502 rather than 400 — do not misread 502 as a change in Astra status.

**Second (remote) worker:** a headless prism-agent `hl_2957ad70` running _stale_ code (no `[backend: …]` detail in its errors) has been claiming jobs since ≥09:31Z via the Cloudflare tunnel (the only non-local `127.0.0.1→9876` socket is root-owned = cloudflared; no local PID). It is not on this host and cannot be stopped from here. When smoking, check blue `prism job claimed … workerId` to know which worker answered.

**Terra shipped:** `config/models/gpt-5.6-terra{,-high,-xhigh}.json`; `gpt-5.6-terra` → HTTP 200 `PONG` in 9 s on local worker `hl_3893a31d` (12:13Z).

## Sep 16 evidence (mirrored)

Path: `docs/prism-astra-probe/` (+ `STEER_ASTRA_NETWORK.md`).

- Statsig then: `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`; free_model `gpt-5.6-terra`.
- Live start HTTP 200 with `model: gpt-6-astra`, `reasoning_effort: medium | xhigh` (and replay `max`).
- UI metadata shape: `projectId`, `userId`, `model`, `reasoning_effort`, `frontend_origin`, `sandbox_url`, `sandbox_token` (+ optional listen snapshot when `conversationId` set).

## Project id

- Live `PRISM_PROJECT_ID` prefix: `3196a06d…` (length 36).
- Sep 16 probe docs did not persist the project UUID in the sanitized files; today we use the env project. Opening `/?u=<projectId>` and `/projects/<id>` did **not** restore Astra in Statsig.

## PRISM_USER_ID

| Step                | Detail                                                                                                                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial `.env`      | `PRESENT=no`                                                                                                                                                         |
| Extract source      | In-page `GET /api/auth/session` → `user.id` (length 36, sha256 prefix `1751b3b22e19`)                                                                                |
| Rejected lookalikes | Statsig cache UUID (different hash), workspace `account_id`, feedback localStorage suffix                                                                            |
| Wired               | Appended/updated `.env` `PRISM_USER_ID` (length 36 only in logs)                                                                                                     |
| Agent backfill      | sessionStorage snapshots were **empty** on dedicated API page; cookie JWT path insufficient. Patched to also `fetch("/api/auth/session")` and prefer `this.apiPage`. |

## Scrubbed Sol vs Astra start (same worker, warm sandbox)

Captured from prism-agent `start-req` / `start-resp` / `runTurn begin` (journal), ~10:01 UTC / 05:01 CT.

### Shared request metadata (both)

| Field                     | Sol                                                                                     | Astra xhigh | Astra medium |
| ------------------------- | --------------------------------------------------------------------------------------- | ----------- | ------------ |
| metaKeys (order)          | projectId, userId, model, reasoning_effort, frontend_origin, sandbox_url, sandbox_token | same        | same         |
| userId                    | **set**                                                                                 | **set**     | **set**      |
| projectIdPrefix           | `3196a06d`                                                                              | `3196a06d`  | `3196a06d`   |
| frontend_origin           | `https://prism.openai.com`                                                              | same        | same         |
| sandbox_url_len           | 43                                                                                      | 43          | 43           |
| sandbox_token_len         | 1100                                                                                    | 1100        | 1100         |
| has_listen_snapshot (req) | false                                                                                   | false       | false        |
| inputItems                | 1                                                                                       | 1           | 1            |

### Divergent request fields

| Field            | Sol                | Astra                 |
| ---------------- | ------------------ | --------------------- |
| model            | `gpt-5.6-sol`      | `gpt-6-astra`         |
| reasoning_effort | `medium` (default) | `xhigh` then `medium` |

### Response shape

| Field               | Sol (ok)                                                                         | Astra (fail)                                          |
| ------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------- |
| HTTP                | 200                                                                              | 200                                                   |
| envelope status     | **`started`** then completes                                                     | **`completed`** immediately (~4–6s)                   |
| response keys       | `codex_listen_snapshot`, `conversation_id`, `request_id`, `status`, `turn_state` | `conversation_id`, `request_id`, `response`, `status` |
| conversation_id     | set (`cdx1_…`)                                                                   | **null**                                              |
| has_turn_state      | true                                                                             | false                                                 |
| has_listen_snapshot | true (on start)                                                                  | false                                                 |
| inner_status        | (turn proceeds)                                                                  | **`error`**                                           |
| agent result        | `ok`                                                                             | `error:unknown`                                       |
| MP client           | HTTP 200 `PONG`                                                                  | HTTP **503** all routes failed                        |

## Statsig before / after (same storageState)

### Sep 16

```
models: [gpt-6-astra, gpt-5.6-sol, gpt-5.6-terra]
free_model: gpt-5.6-terra
free_reasoning_effort: high
```

### Sep 17 (live in-page `__STATSIG__.getDynamicConfig("prism_codex_models")`)

```
models: [gpt-5.6-sol, gpt-5.6-terra]
free_model: gpt-5.5
free_reasoning_effort: high
reason: Network:Recognized
ruleID: default
astraMentionsInStatsigCache: 0
/api/ff/initialize astra substring count: 0
```

Re-check after navigating project URL (`/?u=<projectId>` and `/projects/<id>`): **still no Astra**.

## What changed in repo (this pass)

1. `.env`: wired `PRISM_USER_ID` (length 36; value never logged).
2. `prism-agent/src/prism-browser.ts`: userId backfill via `/api/auth/session` when snapshots empty; use `apiPage`; page log slice 300→1200 for scrubbed start-resp.
3. Coordination: `logs/astra-network-diff.log` (this file is the durable report).

Provider already omits null `userId` (prior patch). MP process environ may still lack `PRISM_USER_ID` until a full gateway reload; agent backfill covers the Prism POST.

## Smoke commands (local)

```bash
# Sol
curl -sS -m 120 http://127.0.0.1:9876/v1/chat/completions \
  -H "Authorization: Bearer $CLIENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.6-sol","messages":[{"role":"user","content":"Reply ONLY: PONG"}]}'

# Astra xhigh (prefer over max)
curl -sS -m 120 http://127.0.0.1:9876/v1/chat/completions \
  -H "Authorization: Bearer $CLIENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-6-astra","reasoning_effort":"xhigh","messages":[{"role":"user","content":"Reply ONLY: PONG"}]}'
```

## Remaining / next

1. **Prism-side:** restore Astra on `prism_codex_models` for this account (or identify a project/workspace that still has the Sep 16 gate). Not fixable by metadata alone.
2. Optional: ship `gpt-5.6-terra` Model-Proxy route for Statsig-listed control probes.
3. Keep preferring `xhigh`/`medium` over blind `max`.
4. Do not kill `tmux` session `fable-astra-debug`.

## Verdict

Unblocked path for Sol remains green. Astra is a **hard Prism entitlement blocker** with scrubbed evidence: Statsig drop + identical scrubbed metadata (including userId) still yields inner 400/unknown. Metadata userId gap is closed; it was necessary for UI parity but **not sufficient** to restore Astra.

## Last probe

- **When:** 2026-10-15T11:27:00Z (2026-10-15 06:27 CDT)
- **Fable:** still down (no tmux session fable-astra-debug, no agent process). Restart retried with claude-fable-5-1-high: `agent -p` still returns "Authentication required" (`agent status` misleadingly prints logged in). Needs `agent login` on Local Server.
- **prism-agent:** active since 11:09Z, but worker still logs "prism auth probe inconclusive" (404) every minute, so sandbox_ready not confirmed. Not restarted again (restarted 18 min earlier with no change).
- **Sol gpt-5.6-sol:** HTTP 400 from proxy guard (only gpt-6-luna allowlisted). Not green.
- **Astra gpt-6-astra xhigh:** HTTP 400, blocked (not on allowlist)
- **Astra gpt-6-astra medium:** HTTP 503, provider key cooldown
- **Statsig:** live dump status 200, astra 0, sol 0, terra 0, luna 3 (Luna only)
- **Notify:** nothing improved; Fable restart still blocked on agent CLI login (second consecutive run)

## Recheck timeline (UTC, 2026-09-17) — temporary-outage watch

Each row: Statsig `prism_codex_models` ids · `/api/maintenance` · one direct `gpt-6-astra` start (backend message) · Sol via `:9876`.

| Time         | Statsig models           | maintenance                                                          | Astra start                                           | Sol                                                                                     |
| ------------ | ------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 09:55Z       | sol, terra               | —                                                                    | inner 400 (unknown)                                   | PONG                                                                                    |
| 11:06Z       | sol, terra (lcut 08:20Z) | —                                                                    | `400: Unsupported assistant model`                    | PONG (probe)                                                                            |
| 11:27–11:56Z | sol, terra               | —                                                                    | inner **502 Bad Gateway** (backend flap; Sol 502 too) | **502**                                                                                 |
| 12:13Z       | sol, terra               | —                                                                    | `400: Unsupported assistant model`                    | PONG                                                                                    |
| 12:18Z       | sol, terra               | —                                                                    | `400: Unsupported assistant model`                    | PONG (hl_3893a31d)                                                                      |
| 12:22Z       | sol, terra               | banner: "Prism service is degraded, you may see some disconnection." | `400: Unsupported assistant model`                    | PONG (hl_3893a31d)                                                                      |
| 13:02Z       | sol, terra               | banner: degraded                                                     | `400: Unsupported assistant model`                    | PONG                                                                                    |
| 13:37Z       | sol, terra               | degraded banner                                                      | Prism **502** (crixet healthz)                        | **502**                                                                                 |
| 14:07Z       | sol, terra               | degraded banner                                                      | Prism **502** (crixet healthz)                        | **502**                                                                                 |
| 14:38Z       | sol, terra               | degraded_banner                                                      | 503/unsupported_model                                 | GREEN/PONG                                                                              |
| 12:40Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | **503** (sandbox healthz 502)                                                           |
| 12:57Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | PONG (hl_2957ad70)                                                                      |
| 13:15Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | **503** (sandbox healthz 502)                                                           |
| 13:33Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | **503** (sandbox healthz 502)                                                           |
| 13:51Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | PONG (hl_2957ad70)                                                                      |
| 14:09Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | **503**                                                                                 |
| 14:26Z       | sol, terra               | banner (degraded)                                                    | `400: Unsupported assistant model`                    | **503**                                                                                 |
| 14:41Z       | —                        | —                                                                    | —                                                     | agent `hl_4ded1053` restarted on own-sandbox + retry-once fix; Sol x4 + Terra x1 → PONG |

Sol 503s in this window all decode (via the new `[rootCause: …]` detail) to `GET …/sandboxes/proxy/codex/healthz failed (502 Bad Gateway)` — the worker's sandbox proxy is disconnected (the degraded banner), not a routing or session fault. Two fixes landed at 14:40Z: turns always run on the worker's _own_ synced sandbox (previously the job carried the broker's live sandbox = whatever worker published last; token lengths differing from the worker's own were observed on 2/20 local turns, though token length alone is not a reliable fingerprint), and a dead-sandbox 5xx triggers one re-provision + retry.
