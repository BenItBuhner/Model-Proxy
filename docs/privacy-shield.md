# Privacy Shield

Privacy Shield is an optional, off-by-default PII and secret firewall at the Model-Proxy boundary. It sanitizes inbound prompts before they reach upstream providers, rehydrates allowed values at the client boundary, enforces tool-call policy, and keeps raw values out of logs, completion archives, the Responses store, Fusion cache, event traces, and config bundles.

The full design and research notes are in [privacy-shield-plan.md](./privacy-shield-plan.md). Implementation status and v1 deviations are in §19 of that document.

## Enable it

Global policy lives at `<dataDir>/config/privacy/policy.json` (default data dir `~/.model-proxy`). All fields are optional and merge over built-in defaults.

```json
{
  "mode": "enforce",
  "profile": "balanced",
  "vault": { "backend": "memory" },
  "streaming": { "holdback_chars": 96 },
  "tool_policy": {
    "default_rehydrate": "deny",
    "on_denied_rehydrate": { "secret": "block", "pii": "keep" }
  }
}
```

Modes:

- `off` — no scanning, no behavior change (default).
- `audit` — detect and record findings without modifying requests or responses.
- `enforce` — sanitize requests/responses, enforce tool policy, and sanitize storage.

Profiles:

- `fast` — deterministic only, smaller holdback, classifier off.
- `balanced` — deterministic core, optional classifier, 96-char holdback.
- `strict` — larger holdback, full-response buffering flag, blocks image/audio inputs, schema validation blocks invalid tool calls.

Per-model overrides use the optional `privacy` block in a model routing config. Request headers can tighten the mode (`x-privacy-mode: audit|enforce`) but cannot loosen it unless `allow_client_disable: true`.

## What gets sanitized

- Inbound text fields: system prompts, messages, input items, tool results, tool-call arguments, metadata, instructions, and tool descriptions. Structural fields (`model`, `role`, `type`, IDs, usage, schemas) are preserved.
- Outbound text: known tokens/surrogates are rehydrated for the client; unknown secrets/PII are redacted. Reasoning channels do not rehydrate by default (`vault.rehydrate_in_reasoning: false`).
- Tool calls: JSON is parsed and schema-validated; secret tokens are blocked in HTTP/shell/email/write tools; browser/UI fill/type tools are allowlisted for secret rehydration; denied rehydration blocks secrets and keeps PII by default.
- Shell commands: conservative parser blocks destructive commands (`rm -rf /`, `mkfs`, raw device writes, fork bombs), credential-file reads, env dumps, pipe-to-shell, remote copy, etc.; `ssh` and inline interpreter code are audited.
- Storage: request logs, completion archive, Responses store, event traces, error messages, and Fusion traces are sanitized. Responses `previous_response_id` chaining stores an encrypted vault snapshot (`vault_blob`) so tokens can be restored on the next turn.

## Default actions

| Kind                                                                        | Action      |
| --------------------------------------------------------------------------- | ----------- |
| `secret.credential`, `secret.api_key`, cloud keys, JWTs, connection strings | `vault`     |
| `secret.private_key`, `secret.crypto_seed`                                  | `redact`    |
| `pii.email`, `pii.phone`, `pii.person`, `pii.address`, `net.ip`, `net.mac`  | `surrogate` |
| `pii.government_id`, `fin.account`, `fin.card`, `fin.iban`, `net.url`       | `vault`     |

Tokens look like `mpv1_cred_<16 hex>_<4 hex checksum>`; surrogates use reserved ranges (`user_...@example.invalid`, `+1 555 01xx`, TEST-NET IPs, `02:00:00:xx:xx:xx`). Private keys and seeds are redacted and never rehydrated.

## Custom rules

Rules live in `<dataDir>/config/privacy/rules/*.json` and are validated by `PrivacyRuleSchema`. Literal values are sealed at rest (`enc:v1:...`) and are write-only through the admin API.

```json
[
  {
    "id": "company-secret",
    "type": "literal",
    "kind": "custom",
    "values": ["known-internal-passphrase"],
    "action": "vault"
  },
  {
    "id": "internal-token",
    "type": "regex",
    "kind": "secret.credential",
    "pattern": "\\bINT_[A-Za-z0-9]{24}\\b",
    "action": "vault"
  }
]
```

## Admin API and UI

Admin-only routes (session or admin key, same-origin mutation guard):

- `GET /v1/admin/privacy/status`
- `GET /v1/admin/privacy/metrics`
- `GET /v1/admin/privacy/policy` / `PUT /v1/admin/privacy/policy`
- `GET /v1/admin/privacy/rules` / `POST /v1/admin/privacy/rules` / `DELETE /v1/admin/privacy/rules`
- `GET /v1/admin/privacy/models` / `PUT /v1/admin/privacy/models/:name`
- `GET /v1/admin/privacy/findings`
- `POST /v1/admin/privacy/test` — in-memory test bench; no audit persistence; rate-limited
- `POST /v1/admin/privacy/reload`

The web UI exposes the same under **Privacy** in the admin nav (`/privacy`): overview metrics, mode/profile, rule metadata, sealed literal rule creation, findings, a tool-policy JSON editor, a per-model override editor, and a test bench showing sanitized upstream text and rehydrated client text. Request details in the observability UI show privacy mode, finding count, blocked state, and latency.

Privacy requests also emit metadata-only `privacy.started`, `privacy.finding`, `privacy.classifier`, `privacy.blocked`, and `privacy.finished` events into the request trace. Metrics include requests by mode/profile/model, findings by kind/action/source/rule, blocked requests/tool calls, classifier calls/timeouts/degraded, rehydrations by context, storage redactions, vault entries, and latency histograms for total and per-stage (inbound/outbound/tool/storage) work.

Literal values are never returned by the admin API or included in config bundle exports. Bundle import accepts policy and non-literal rules and rejects literal rules.

## Optional classifier

The classifier adapter is local-only and disabled by default. Enable it in policy:

```json
{
  "detectors": {
    "classifier": {
      "enabled": true,
      "model": "privaite-pii-minilm-int8",
      "threshold": 0.55,
      "timeout_ms": 250,
      "require_classifier": false
    }
  }
}
```

Install `@huggingface/transformers` and the model pack locally to use it. In v1 the classifier is applied to non-streaming request/response preparation; streaming text uses the deterministic core. `require_classifier: true` fails closed when the classifier errors or times out.

## Verification

```bash
bun run --cwd packages/server test tests/privacy-core.test.ts tests/privacy-wire-leak.test.ts tests/privacy-edge-cases.test.ts
bun run --cwd packages/server bench:privacy
bun run --cwd packages/contracts typecheck
bun run --cwd packages/server typecheck
bun run --cwd apps/web typecheck
```

The wire-leak harness asserts zero canaries in upstream request bodies, request logs, completion archives, response stores, event traces, and privacy findings across OpenAI Chat, Anthropic Messages, Responses HTTP/WS, Fusion effort-1, fallback retries, and tool calls.

## Limitations (v1)

- Detection is layered but not perfect; unknown secrets and context-dependent PII can be missed.
- The shell parser is a conservative in-repo tokenizer/parser, not tree-sitter-bash WASM yet; parse errors fail closed.
- Streaming classifier windows and strict full-response buffering for classifier streams are not implemented.
- The `stateless` vault backend is not implemented; use `memory` for local/dev and `shared-sqlite` for shared/blue-green deployments.
- Images/audio are blocked in strict mode; OCR/STT inspection is not implemented.
- Tool execution is client-side; the proxy can block/rewrite tool calls but cannot sandbox the client.
- Fusion cache is disabled while Privacy Shield is active.
- Privacy metrics are process-local and reset on restart; there is no external metrics exporter yet.
