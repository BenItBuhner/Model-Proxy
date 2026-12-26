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
- `strict` — larger holdback, full-response buffering flag, blocks image/audio inputs, schema validation blocks invalid tool calls. `strict` does not enable or require the optional classifier; enable `detectors.classifier` explicitly if you want it.

Per-model overrides use the optional `privacy` block in a model routing config. Request headers can tighten the mode (`x-privacy-mode: audit|enforce`) but cannot loosen it unless `allow_client_disable: true`.

## What gets sanitized

- Inbound text fields: system prompts, messages, input items, tool results, tool-call arguments, metadata, instructions, and tool descriptions. Structural fields (`model`, `role`, `type`, IDs, usage, schemas) are preserved.
- Outbound text: known tokens/surrogates are rehydrated for the client; unknown secrets/PII are redacted. Reasoning channels do not rehydrate by default (`vault.rehydrate_in_reasoning: false`).
- Tool calls: JSON is parsed and schema-validated; secret tokens are blocked in HTTP/shell/email/write tools; browser/UI fill/type tools are allowlisted for secret rehydration; denied rehydration blocks secrets and keeps PII by default.
- Shell commands: conservative parser blocks destructive commands (`rm -rf /`, `mkfs`, raw device writes, fork bombs), credential-file reads, env dumps, pipe-to-shell, remote copy, etc.; `ssh` and inline interpreter code are audited.
- Storage: request logs, completion archive, Responses store, event traces, error messages, and Fusion traces are sanitized. Responses `previous_response_id` chaining stores an encrypted vault snapshot (`vault_blob`) so tokens can be restored on the next turn; the stateless backend seals the session seed even though it stores no vault entries. Set `storage.redact_response_store: false` only if you explicitly want raw responses stored.

## Default actions

| Kind                                                                        | Action      |
| --------------------------------------------------------------------------- | ----------- |
| `secret.credential`, `secret.api_key`, cloud keys, JWTs, connection strings | `vault`     |
| `secret.private_key`                                                        | `redact`    |
| `secret.crypto_seed` (reserved; emitted by custom/classifier rules)         | `redact`    |
| `pii.email`, `pii.phone`, `pii.person`, `pii.address`, `net.ip`, `net.mac`  | `surrogate` |
| `pii.government_id`, `fin.account`, `fin.card`, `fin.iban`, `net.url`       | `vault`     |

Tokens look like `mpv1_cred_<16 hex>_<4 hex checksum>`; the `stateless` backend uses self-contained `mpv1s_<code>_<base64url ciphertext>_<checksum>` tokens instead. Surrogates use reserved ranges (`user_...@example.invalid`, `+1 555 01xx`, TEST-NET IPs, `02:00:00:xx:xx:xx`). Private keys and seeds are redacted and never rehydrated.

## Detection packs

The deterministic regex matcher ships with four built-in packs: `default-secrets`, `default-pii`, `default-crypto`, and `default-network`. These are the pack names to use in `detectors.regex.packs`. The design document's `gitleaks@8.30.1` pack is not bundled; selecting an unknown pack name silently contributes no rules, so keep the default pack list unless you add your own rules.

The deterministic detectors cover the common secret/PII shapes listed above. Classifier-only labels (for example `pii.date`, `pii.username`, `net.hostname`, or `secret.crypto_seed`) are only emitted when the optional classifier or a custom rule produces them.

## Routes covered

Privacy Shield runs on OpenAI Chat, Anthropic Messages, Responses HTTP and WebSocket, Fusion, Decisions (`/v1/decisions` and `/v1/systemone`), and audio transcription (`/v1/audio/transcriptions`). Audio transcription blocks when `audio: "block"` is enforced and otherwise sanitizes text metadata and textual/JSON responses. Gemini Live HTTP and WebSocket interactions are blocked when `audio: "block"` or `images: "block"` is enforced; live text and transcript fields in WebSocket JSON frames are sanitized in both directions, while raw media frames are not OCR/STT scanned.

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

Install `@huggingface/transformers` and the model pack locally to use it. The classifier is applied to non-streaming request/response preparation and to streaming text via full-response buffering (`finishAsync`); sliding classifier windows are not implemented. `require_classifier: true` fails closed when the classifier errors or times out.

## Verification

```bash
bun run --cwd packages/server test tests/privacy-core.test.ts tests/privacy-wire-leak.test.ts tests/privacy-edge-cases.test.ts tests/privacy-swarm-regressions.test.ts
bun run --cwd packages/server bench:privacy
bun run --cwd packages/contracts typecheck
bun run --cwd packages/server typecheck
bun run --cwd apps/web typecheck
```

The wire-leak harness asserts zero canaries in upstream request bodies, request logs, completion archives, response stores, event traces, and privacy findings across OpenAI Chat, Anthropic Messages, Responses HTTP/WS, Fusion effort-1, fallback retries, and tool calls.

## Limitations (v1)

- Detection is layered but not perfect; unknown secrets and context-dependent PII can be missed. `secret.crypto_seed` has no deterministic detector, and classifier-only kinds require the optional classifier or a custom rule.
- The shell parser is a conservative in-repo tokenizer/parser, not tree-sitter-bash WASM yet; parse errors fail closed.
- Streaming classifier windows are not implemented; when the classifier is enabled, streaming text is buffered and classified at finish (`finishAsync`). `streaming.holdback_ms` flushes buffered text after the delay on the next chunk, and `streaming.tool_call_buffer` is always true for the firewall (false is ignored).
- Blocked tool calls are removed from the response by default; the proxy adds an assistant text notice (`Tool call blocked by privacy policy (rule: ...). No command was executed.`) and sets `finish_reason: "stop"` (or Anthropic `stop_reason: "end_turn"`) when no allowed tool calls remain. Use `tool_policy.block_response: "http_403"` for a hard HTTP block.
- The `stateless` vault backend embeds AES-GCM ciphertext in tokens (`mpv1s_...`) and keeps no server-side vault rows. Plaintext values over 64 bytes fall back to `[REDACTED:<kind>]`, tokens are randomized per occurrence (no dedup), and Responses `vault_blob` still seals the session seed for `previous_response_id` chaining. `memory` is shared across requests within one process; use `shared-sqlite` for shared/blue-green deployments. `vault.max_sessions` evicts the least-recently-used sessions.
- Sealed Responses vault blobs use principal-bound AAD (`privacy-vault-blob-v2`); blobs sealed by older builds are not migrated and will be treated as absent.
- Without a session header, Chat/Anthropic requests use the request ID as the vault session seed, so tokens are not shared across conversations. Send `x-privacy-session`, `x-opencode-session`, `x-session-id`, `x-conversation-id`, or `x-claude-code-session-id` for multi-turn token rehydration; Responses uses the encrypted `vault_blob` for `previous_response_id` chaining.
- Images/audio are blocked in strict mode; OCR/STT inspection is not implemented. Audio transcription blocks when `audio: "block"` is enforced. Gemini Live HTTP/WS blocks media when audio/images are blocked and sanitizes live text/transcript fields; raw live media frames are not OCR/STT scanned.
- Tool execution is client-side; the proxy can block/rewrite tool calls but cannot sandbox the client.
- Fusion cache is disabled while Privacy Shield is active in the OpenAI route; cache writes from other callers are storage-sanitized when `storage.redact_fusion_cache` is enabled.
- `audit.log_preview` adds a redacted context preview to findings when enabled (default false). `storage.redact_response_store` controls whether Responses store writes are sanitized (default true; set false to store raw responses).
- Privacy metrics are process-local and reset on restart; there is no external metrics exporter yet.
