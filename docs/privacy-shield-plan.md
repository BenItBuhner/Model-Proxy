# Privacy Shield — Optional PII & Secret Firewall for Model-Proxy

**Status:** Implemented v1 (deterministic core, streaming, tool firewall, storage sanitization, admin API/UI, tests); see §19 for implementation status and deviations  
**Scope:** OpenAI Chat, Anthropic Messages, Responses (HTTP + WebSocket), Fusion, tool calls/results, streaming, storage/logging  
**Feature name:** Privacy Shield (config key: `privacy`; global config: `config/privacy/policy.json`)

---

## 0. TL;DR

Build an **optional, off-by-default privacy layer** at the proxy boundary with three modes: `off`, `audit`, and `enforce`.

The design has four parts:

1. **Deterministic local core (always available, no model download):**
   - Sealed literal rules (known passwords, API keys, phrases) matched with Aho-Corasick.
   - RE2-safe regex packs derived from gitleaks plus custom PII/secret rules, with keyword prefilters, entropy checks, checksums/validators, and allowlists.
   - JSON-aware scanning of every text-bearing field: system prompts, messages, tool results, tool-call arguments, metadata, instructions, and image URLs.
2. **Optional local classifier worker:**
   - ONNX/Transformers.js worker, local-only, no telemetry, model packs verified by SHA-256.
   - Default low-latency pack: `privaite-pii-minilm` int8 (113 MB, 15 types, ~23 ms/1k chars CPU on an M1 Pro).
   - Opt-in high-accuracy pack: `openai/privacy-filter` (Apache 2.0, 8 labels, 128k context, ~0.9 GB q4 download, multi-GB RAM).
   - Opt-in multilingual/custom-label pack: `fastino/gliner2-privacy-filter-PII-multi` (Apache 2.0, 42 labels, 7 languages).
   - Classifiers are **advisory**, never the sole gate; deterministic rules win on overlap.
3. **Reversible vault with policy-gated rehydration:**
   - Model sees short, checksummed, per-session tokens (`mpv1_cred_...`) or reserved-range synthetic surrogates.
   - Client sees real values again in final text and in **explicitly allowed** tool-call arguments (e.g., browser login/password fill).
   - Secrets are **never** blindly rehydrated into arbitrary tools. A token in an HTTP/shell/email/write tool call is blocked or kept as a token unless an operator allowlist permits it.
   - Private keys, seed phrases, and long-lived credentials default to permanent redaction, not rehydration.
4. **Tool-call firewall + exposure controls:**
   - Buffer streamed tool-call deltas, parse/validate JSON and schema, run per-tool policy, parse shell commands with tree-sitter-bash (fail-closed on unknown structure), block destructive/credential-access/exfiltration calls in-band.
   - Sanitize before every persistence sink: request logs, completion archive, Responses store, Fusion cache, event sink, error messages, and bundle exports. Literal rules are sealed at rest and never returned by the admin API.

**Recommended rollout:** deterministic core + audit mode first → streaming + tool-call firewall → optional classifier + admin UI → strict enforcement on public/free/trained-on routes. Do not make the classifier a v1 dependency.

**Latency targets (to be benchmarked, not assumed):** deterministic p50 < 3 ms / p95 < 10 ms for 8 KB; classifier MiniLM p50 < 40 ms / p95 < 120 ms for 2 KB; streaming deterministic holdback 64–96 chars / ~40–60 ms; tool calls buffered only until complete.

**Honest framing:** this is pseudonymisation and transfer minimisation, not anonymisation. No detector catches everything. The plan is designed so misses are contained by layered rules, fail-closed enforcement, tool-call policy, and wire-level verification.

---

## 1. What the research says

### 1.1 Classifier models are useful, but none is sufficient alone

| Model                                                           | License                   | Size / labels                                                                | Strengths                                                                                                                                     | Weaknesses / caveats                                                                                                                                                                                                                                                |
| --------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OpenAI Privacy Filter** (`openai/privacy-filter`)             | Apache 2.0                | 1.5B total / ~50M active MoE; 8 labels; 128k context; ONNX + Transformers.js | Strong synthetic benchmark (OpenAI reports F1 96% on PII-Masking-300k); long-context single pass; tunable precision/recall via Viterbi biases | Primarily English; fixed label taxonomy; independent real-data tests show recall gaps (Tonic: precision 0.77–0.85, recall 10–38% on web/EHR groups); multi-GB RAM and ~0.1 s/512 tokens CPU; does not fit comfortably in the current 1.5–2 GB blue/green containers |
| **GLiNER2-PII** (`fastino/gliner2-privacy-filter-PII-multi`)    | Apache 2.0                | ~205M base / 300M params; 42 labels; 7 languages; custom labels at inference | Best SPY F1 (0.477) among compared systems; multilingual; schema-agnostic                                                                     | Precision 0.35–0.37 on SPY; over-predicts names; evaluated on limited domains; needs GLiNER2 runtime (Python sidecar or JS port)                                                                                                                                    |
| **PrivAiTe PII MiniLM** (`crp4222/privaite-pii-minilm`)         | BSD-3-Clause              | 117M params; 15 types; ONNX int8 113 MB; Core ML variant                     | Built for a local LLM proxy; ~23 ms/1k chars CPU int8 on M1 Pro, ~9 ms on Neural Engine; fits current containers                              | Smaller taxonomy; author benchmark reports 82.9% direct identifiers fully masked on 3 unseen corpora (still leaves 8.1% in tool-call arguments); needs calibration                                                                                                  |
| **Piiranha** (`iiiorg/piiranha-v1-detect-personal-information`) | **CC-BY-NC-ND-4.0**       | 86M DeBERTa-v3; 17 types; EN/NL                                              | Strong synthetic metrics; fast                                                                                                                | **Not suitable for commercial bundling**; no DATE; independent cross-domain F1 varies widely (0.169–0.780); do not ship as a default pack                                                                                                                           |
| **NVIDIA GLiNER-PII** (`nvidia/gliner-PII`)                     | NVIDIA Open Model License | ~5.7e8 params; 55+ categories; 11 languages                                  | Broad taxonomy; multilingual                                                                                                                  | License review required; heavier/slower on CPU; not Apache                                                                                                                                                                                                          |
| **Microsoft Presidio**                                          | MIT                       | Framework: regex + checksums + spaCy/transformers                            | Mature orchestration; strong structured entities; CPU-friendly                                                                                | Python sidecar; weaker on contextual names; no built-in secret coverage out of the box                                                                                                                                                                              |

Key research takeaways:

- **No open model is "good enough" alone.** One independent four-dataset benchmark found the best average F1 was 0.542 across six shared entity types; another found OpenAI Privacy Filter zero-shot F1 of 0.464 on SPY medical and 0.855 on AI4Privacy, with large multilingual degradation (Latin avg F1 0.212 vs Cyrillic 0.027 / Arabic 0.038 on MultiCoNER PER). Use classifiers to add recall, not as a guarantee.
- **Patterns beat models on structured identifiers.** Emails, IPs, JWTs, PEM blocks, cloud keys, card numbers, IBANs, and known literals should be handled deterministically with checksums/validators. Models are for context-dependent names, addresses, and unknown secrets.
- **Tool-call arguments and tool results are the biggest blind spots.** Prior-art proxy benchmarks show text-only scrubbers miss JSON tool-call arguments; PrivAiTe's own benchmark found 8.1% of direct identifiers still reached the provider through tool-call arguments even with its best preset, and a LiteLLM Presidio guardrail left 100% in their test. We must parse JSON values, not just `messages[].content`.
- **System prompts are often skipped.** They frequently contain repo context (`CLAUDE.md`, instructions, environment notes). Scan them too.
- **Reversible placeholders are the right UX, but not for everything.** Secrets should be opaque tokens; private keys/seeds should be permanently redacted; PII can use format-preserving surrogates. Rehydration must be policy-gated, especially for tool calls.

### 1.2 Secret scanning and safe regex

- **Gitleaks** is MIT, has ~222 default regex rules with keywords, entropy thresholds, and allowlists, and is feature-complete/security-patched. It is a good baseline rule source; vendor a pinned version with attribution and a generated rule-pack hash.
- **Secretlint** (MIT) and **detect-secrets** (Apache 2.0) are useful references for provider-specific rules and entropy heuristics. Avoid TruffleHog (AGPL-3.0) and live credential verification (network egress from the proxy).
- **RE2JS** (MIT) is a pure-JS linear-time RE2 port. Compile user/custom regex with RE2JS, reject unsupported constructs, cap pattern length and rule count, and use keyword prefilters. Never run untrusted regex through JS `RegExp`.
- **Command parsing:** use `web-tree-sitter` + `tree-sitter-bash` WASM for an AST; fail closed on unknown node types or parse errors. `shell-quote` is a fallback tokenizer, not a security boundary. Regex-only shell parsing is not acceptable.

### 1.3 Prior art lessons

- **PrivAiTe** (BSD-3-Clause) validates the proxy shape: reversible placeholders, tool-call argument parsing, tool-output scanning, streaming restore, fail-closed detection, local-only models. Its documented gaps are instructive: system/instructions fields are not scanned, gateway routes can be open, and detection is best-effort. We should close those gaps.
- **LiteLLM/Presidio guardrails** are useful for plain chat text but often miss tool-call JSON and do not restore values. Our proxy is the right choke point because all clients share it.

---

## 2. Threat model and goals

### 2.1 Trust boundaries

- **Client / agent:** trusted data owner, but may log transcripts, resend full history, and execute tools. The proxy cannot sandbox the client.
- **Model-Proxy:** trusted. Must not persist raw secrets, leak them in logs/errors/caches, or rehydrate them into untrusted tool calls.
- **Upstream provider / model:** untrusted for confidentiality. May log, train on, or be breached; may echo secrets or be manipulated into exfiltration.
- **Tool execution:** client-side and outside the proxy. The proxy can only inspect/block the tool call before it reaches the client.
- **Local classifier worker:** trusted, local-only, no network. Model packs are verified by SHA-256.

### 2.2 Goals

- Prevent known secrets, credentials, PII, network identifiers, and cryptographic material from leaving the proxy to upstream inference.
- Preserve model utility with reversible tokens/surrogates so the model can still reason about entities and complete login/sign-up flows.
- Block dangerous/unsafe tool calls and secret exfiltration before the client executes them.
- Keep raw values out of logs, completion archives, response stores, Fusion caches, event traces, error messages, and config bundles.
- Be optional, hot-reloadable, observable, and low-overhead; fail closed in enforce mode.
- Cover all inference surfaces: OpenAI Chat, Anthropic Messages, Responses HTTP/WS, Fusion, streaming and non-streaming.

### 2.3 Non-goals / honest limitations

- Not a guarantee of anonymisation or compliance; detection is statistical.
- Not a sandbox for client-side tools; client-side permissions/approvals remain necessary.
- v1 does not OCR images or transcribe audio for inspection. Strict mode blocks image/audio inputs; balanced mode audits and scans URLs/metadata; OCR/STT is a later phase.
- Does not stop prompt injection by itself; it limits what injected instructions can exfiltrate via token opacity and tool policy.
- JS memory zeroisation is best-effort; use `Buffer` for vault values and overwrite on eviction, but cannot guarantee removal from engine memory.

---

## 3. Architecture

### 3.1 Request lifecycle

```mermaid
flowchart TD
    A[Client request] --> B[Auth + parse + model config]
    B --> C[PrivacyShield.begin: resolve policy + session key]
    C --> D[Inbound sanitize once]
    D --> D1[Extract text fields: system, messages, tool results, tool-call args, metadata, instructions, image URLs]
    D1 --> D2[Detect: literals -> regex/validators/entropy -> optional classifier]
    D2 --> D3[Resolve overlaps + apply actions: vault / surrogate / redact / block]
    D3 --> D4[Build in-memory vault + sanitized request]
    D4 --> E[recordRequestStart with sanitized request only]
    E --> F[Routing: Fallback / Enforce / Hedged / Fusion]
    F --> G[Executor -> upstream provider]
    G --> H[Upstream response: JSON or SSE]
    H --> I[Outbound guard at client boundary]
    I --> I1[Non-stream: sanitize + rehydrate + tool-call firewall]
    I --> I2[Stream: SSE state machine, holdback, token-safe rehydration, buffered tool calls]
    I1 --> J[Client response]
    I2 --> J
    J --> K[recordRequestFinish with sanitized-for-storage copy]
    K --> L[Ring buffer / metrics / completion archive / response store / Fusion cache]
```

**Critical placement decisions:**

- **Inbound sanitize once, before routing.** Do not sanitize inside `executor.ts` per attempt. Fallback, hedged routing, and enforce retries must all see the same sanitized request and the same vault mapping. Otherwise retries/hedges can produce different tokens for the same value.
- **Outbound guard once, at the client boundary.** Do not rehydrate inside the executor. Fusion combines multiple upstream outputs; only the final client-visible response should be rehydrated. Intermediate subagent outputs stay tokenized.
- **Tool-call firewall at the client boundary.** Tool calls are in client protocol shape there (OpenAI `tool_calls`, Anthropic `tool_use`, Responses `function_call`), after any protocol conversion.
- **Storage sanitization at every sink.** Pass sanitized copies to `recordRequestStart` / `recordRequestFinish`; never pass the rehydrated client response to logging.

### 3.2 Integration points in this repo

| Area             | Files                                                                                                                                                                  | Change                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts        | `packages/contracts/src/schemas/privacy.ts` (new), `schemas/routing.ts`, `schemas/index.ts`, `api/events.ts`, `api/log-records.ts`, `schemas/config-bundle.ts`         | Add `privacy` config block, policy/rule/finding types, `privacy.*` events, privacy fields on request log records, optional bundle section                                                                       |
| OpenAI routes    | `packages/server/src/server/routes/openai.ts`                                                                                                                          | Wrap `handleChatCompletions`, `handleResponsesNative`, fusion; begin privacy after model config; sanitize request before `recordRequestStart`; wrap non-stream response and SSE generator; sanitize logs/errors |
| Anthropic routes | `packages/server/src/server/routes/anthropic.ts`                                                                                                                       | Same for `/v1/messages` and Anthropic fusion                                                                                                                                                                    |
| Responses WS     | `packages/server/src/server/routes/responses-ws.ts`                                                                                                                    | Per-message privacy context; sanitize `rawRequest`; wrap SSE→WS event stream; store sanitized response + encrypted vault snapshot; handle `previous_response_id`                                                |
| Routing core     | `routing/fallback.ts`, `routing/executor.ts`, `routing/enforce/index.ts`                                                                                               | No per-attempt sanitization; pass privacy context via request-scoped storage or explicit args; sanitize provider error bodies before logging/returning; ensure enforce retries reuse sanitized request          |
| Fusion           | `routing/fusion/fusion-router.ts`, `reasoning-cache.ts`, `image-describer.ts`, `fusion-store.ts`                                                                       | Sanitize subagent outputs before cache; session-scope or disable Fusion cache under privacy; sanitize image descriptions; never persist raw values                                                              |
| Storage/logging  | `server/request-log.ts`, `storage/completion-store.ts`, `format/response-store.ts`, `observability/event-sink.ts`, `observability/logger.ts`, `providers/errors.ts`    | Sanitize before persistence; add encrypted vault snapshot to response store; add privacy fields to logs/events; sanitize errors                                                                                 |
| Config/bundles   | `config/bundle-exporter.ts`, `config/bundle-importer.ts`, `config/model-loader.ts`, `config/model-writer.ts`                                                           | Include privacy policy/rules metadata; never export literal values in plaintext; seal literal rules at rest; validate/hot-reload                                                                                |
| Admin API/UI     | `server/routes/admin.ts` or new `routes/admin-privacy.ts`; `apps/web/app/(app)/privacy/page.tsx`; `apps/web/components/privacy/*`; `apps/web/components/app-shell.tsx` | Policy/rules/tool-policy/test-bench/audit endpoints and UI; nav item                                                                                                                                            |
| Tests            | `packages/server/tests/privacy-*.test.ts`, `privacy-wire.test.ts`                                                                                                      | Unit, integration, wire-leak, streaming split, storage, admin security, benchmarks                                                                                                                              |

### 3.3 New modules

```text
packages/contracts/src/schemas/privacy.ts
packages/server/src/privacy/
  index.ts                 # PrivacyShield facade: begin(), resolvePolicy(), status()
  config.ts                # load/validate/hot-reload config/privacy/*.json; env overrides
  policy.ts                # precedence, modes/profiles, per-model/request overrides
  types.ts                 # Span, Finding, Action, Token, Vault, Direction, Protocol
  detectors/
    deterministic.ts       # orchestrator: literals -> regex -> validators -> entropy
    literals.ts            # Aho-Corasick exact matcher over sealed values
    regex.ts               # RE2JS compiled rule packs, keyword prefilter, allowlists
    validators.ts          # Luhn, IBAN mod-97, JWT, PEM, IPv4/IPv6, MAC, UUID, etc.
    entropy.ts             # Shannon entropy with charset/length thresholds
    classifier.ts          # worker client, batching, timeout, circuit breaker
    classifier-worker.ts   # Bun Worker: Transformers.js/ONNX model pack
    command.ts             # tree-sitter-bash AST + shell-quote fallback; command policy
  vault.ts                 # token generation, HMAC, session scope, backends, zeroize
  sanitize.ts              # JSON-aware recursive walker, field paths, actions, overlap merge
  streaming.ts             # SSE adapters + holdback + token-safe rehydration
  tool-calls.ts            # parse/validate/rewrite/block tool calls; schema + capability checks
  storage.ts               # sanitizeForStorage, sanitizeError, sanitizeEvent
  audit.ts                 # findings ring buffer, metrics, event emission (no raw values)
  model-packs.ts           # manifest, SHA-256 verify, install paths, offline mode
  rules/
    gitleaks-pack.json     # generated from pinned gitleaks TOML (MIT attribution)
    default-pii.json       # emails, phones, IPs, MACs, JWTs, PEM, connection strings, etc.
    default-commands.json  # dangerous command policies
```

**Dependencies and packaging:** deterministic core needs `re2js` (MIT), `web-tree-sitter` + `tree-sitter-bash` WASM (MIT), `ajv` (MIT) for JSON Schema validation, and `shell-quote` (MIT) as a fallback tokenizer. Aho-Corasick can be a small in-repo trie. Classifier support is optional: `@huggingface/transformers` (Apache-2.0) and/or `onnxruntime-node` (MIT), loaded only when a model pack is enabled. Bun build must include the WASM/worker entry; model packs stay external under `<dataDir>/models/privacy/` and are not baked into the default image.

---

## 4. Detection engine

### 4.1 Pipeline order (fast → slow)

1. **Normalize / extract** text fields without changing offsets. Scan raw string values; for JSON tool arguments, parse and scan each string value, then re-serialize. Also scan decoded views when configured (URL-encoded, base64 with size cap) but keep original offsets for replacement.
2. **Exact literals** via Aho-Corasick over sealed known values (passwords, API keys, custom phrases). Case-sensitive by default; optional case-insensitive. Longest match wins.
3. **Regex pack** via RE2JS with keyword prefilter. Gitleaks-derived provider rules + default PII/network/crypto rules. Apply entropy threshold on capture group; apply allowlists (example domains, localhost, test keys, placeholder patterns, repo-specific allowlist).
4. **Validators/checksums** on candidate spans: Luhn for cards, IBAN mod-97, JWT structure, PEM headers, IPv4/IPv6, MAC, UUID, cloud key formats. Reduces false positives.
5. **Classifier** (optional): batch all text fields/windows; map labels to canonical kinds; per-kind thresholds; merge with deterministic spans. Skip classifier for text already fully covered by high-confidence deterministic spans. Cap chars per request and per chunk.
6. **Merge and resolve overlaps**: priority `literal > regex+validator > regex > classifier`; same priority → longer span; union adjacent spans of the same kind; expand known multi-line constructs (PEM blocks, connection strings) to avoid partial tokenization.
7. **Apply actions**: `vault`, `surrogate`, `redact`, `block`, `audit`, `keep`.
8. **Record findings** with rule ID, kind, action, source, confidence, field path, span length, token ID (if any). Never store raw values.

### 4.2 Deterministic rules

**Literal rules** (`config/privacy/rules/literals.json` or sealed entries in a rules store):

```json
{
  "id": "prod-db-password",
  "kind": "secret.credential",
  "values": ["enc:v1:..."],
  "match": "exact",
  "case_sensitive": true,
  "action": "vault",
  "scope": "all"
}
```

- Values are sealed with `sealCredential` (AES-256-GCM) at rest; decrypted in memory at load; never returned by admin API or bundle export in plaintext.
- Aho-Corasick compiled once; hot reload rebuilds atomically; invalid reload keeps last known good config.
- Minimum length guard (e.g., 4 chars) and allowlist to avoid matching common words.

**Regex rules** (`config/privacy/rules/*.json`):

```json
{
  "id": "gitleaks-aws-access-token",
  "kind": "secret.aws",
  "pattern": "\\b(A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\\b",
  "keywords": ["AKIA", "ASIA", "ABIA", "ACCA", "A3T"],
  "entropy": 3.0,
  "action": "vault",
  "severity": "high"
}
```

- Compile with RE2JS; reject unsupported constructs (backreferences, lookaround beyond RE2 support), cap pattern length (512 chars) and rule count (500).
- Keyword prefilter: only run a rule if one of its keywords appears in the text (case-insensitive).
- Allowlists per rule and global; allowlist entries can be regex or exact.
- Built-in packs: `default-secrets`, `default-pii`, `default-crypto`, `default-network`. The planned `gitleaks@8.30.1` pack is not bundled in v1; selecting it contributes no rules.

**Default PII/network/crypto rules** should cover at least:

- Emails, phone numbers (E.164 + common national formats), IPv4/IPv6, MAC addresses, UUIDs, URLs with userinfo/query secrets.
- JWTs, PEM private keys/certificates, SSH private keys, age keys, PGP blocks.
- Cloud/provider keys (AWS, GCP, Azure, GitHub, GitLab, OpenAI, Anthropic, Slack, Stripe, etc.) via gitleaks pack.
- Connection strings (`postgres://`, `mysql://`, `mongodb://`, `redis://`, `amqp://`) with credentials.
- `.env`-style assignments (`PASSWORD=`, `SECRET=`, `TOKEN=`, `API_KEY=`) with entropy/allowlist checks.
- Credit cards (Luhn), IBAN (mod-97), SSN/national ID patterns (jurisdiction-aware, conservative), passport numbers (classifier-assisted).
- Internal hostnames/domains (custom literals/regex), private IP ranges (optional; documentation ranges for surrogates).

### 4.3 Classifier worker and model packs

**Runtime:**

- Bun Worker (or child process) per loaded model pack; main event loop never runs ONNX.
- Worker pool size configurable (default 1–2; cap by CPU/memory). Queue with per-request timeout, cancellation, and backpressure.
- Prefer `@huggingface/transformers` v4 (supports Node/Bun/Deno, ONNX/WASM/WebGPU) for token-classification packs; optional `onnxruntime-node` backend for lower overhead. For GLiNER2 span models, use a local Python sidecar or a JS port behind the same adapter interface.
- Disable telemetry/network after install: `HF_HUB_DISABLE_TELEMETRY=1`, `TRANSFORMERS_OFFLINE=1`; model packs are installed explicitly, never downloaded on the request path.

**Adapter interface:**

```ts
interface ClassifierBackend {
  readonly id: string;
  classify(
    texts: string[],
    options: { labels?: string[]; threshold?: number; signal?: AbortSignal },
  ): Promise<ClassifierSpan[][]>;
  health(): Promise<{ ok: boolean; model: string; memoryMb?: number }>;
}
```

**Model pack manifest** (`config/privacy/model-packs.json`):

```json
{
  "id": "privaite-pii-minilm-int8",
  "version": "1.0.0",
  "license": "BSD-3-Clause",
  "runtime": "transformers-token-classification",
  "source": "crp4222/privaite-pii-minilm",
  "files": [
    { "path": "onnx/model_int8.onnx", "sha256": "...", "bytes": 113000000 },
    { "path": "tokenizer.json", "sha256": "..." },
    { "path": "config.json", "sha256": "..." }
  ],
  "labels": { "PERSON": "pii.person", "EMAIL": "pii.email", "SECRET": "secret.generic" },
  "max_tokens": 256,
  "stride": 64,
  "thresholds": { "pii.person": 0.55, "secret.generic": 0.45 }
}
```

**Recommended packs:**

| Pack                          | Role                                | Why                                                                                                                                                      |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `privaite-pii-minilm-int8`    | Default classifier when enabled     | 113 MB, 15 types, BSD-3-Clause, ~23 ms/1k chars CPU; fits current 1.5–2 GB containers                                                                    |
| `openai-privacy-filter-q4`    | High-accuracy / long-context opt-in | Apache 2.0, 8 labels, 128k context; strong synthetic benchmark; needs multi-GB RAM and ~0.1 s/512 tokens CPU; use on larger hosts/GPU or batch workflows |
| `gliner2-pii`                 | Multilingual/custom-label opt-in    | Apache 2.0, 42 labels, 7 languages, custom labels; precision caveats; needs GLiNER2 runtime                                                              |
| `presidio` (external sidecar) | Structured recognizers/checksums    | Mature regex/checksum orchestration; optional, localhost-only                                                                                            |
| Piiranha                      | **Do not bundle**                   | CC-BY-NC-ND-4.0; user-installed only for non-commercial/research use                                                                                     |

**Label mapping:** canonical kinds: `secret.credential`, `secret.api_key`, `secret.private_key`, `secret.crypto_seed`, `pii.person`, `pii.email`, `pii.phone`, `pii.address`, `pii.date`, `pii.government_id`, `pii.username`, `fin.account`, `fin.card`, `net.ip`, `net.mac`, `net.url`, `net.hostname`, `custom`. Map model labels to these; per-kind thresholds; allowlists for common false positives (e.g., "May", "Will", organization names).

**Calibration:** do not trust vendor synthetic benchmarks. Build an internal canary corpus (see §14), measure precision/recall per kind, and tune thresholds per model/profile. Expose `precision`, `balanced`, `recall` operating points; for OPF, expose Viterbi transition biases if using the custom decoder.

### 4.4 Actions

| Action      | Inbound (client → upstream)                                   | Outbound (upstream → client)                                         | Tool calls                                            |
| ----------- | ------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------- |
| `vault`     | Replace with reversible token; store mapping                  | Rehydrate known tokens in final text; unknown new secrets → `redact` | Rehydrate only if policy allows; otherwise block/keep |
| `surrogate` | Replace with format-preserving synthetic value; store mapping | Rehydrate known surrogates in final text                             | Rehydrate only if policy allows                       |
| `redact`    | Replace with `[REDACTED:<kind>]`; no mapping                  | Same; never rehydrate                                                | Never rehydrate                                       |
| `block`     | Return HTTP 403 `privacy_policy_violation`                    | Replace with refusal / error                                         | Block tool call in-band (or HTTP 403 if configured)   |
| `audit`     | No change; record finding                                     | No change; record finding                                            | No change; record finding                             |
| `keep`      | No change                                                     | No change                                                            | Leave token as-is (safe, utility loss)                |

**Outbound unknown spans:** if the model outputs a secret/PII span that was not in the inbound vault, default to `redact` (do not `vault` and rehydrate a model-invented secret). For PII, `surrogate` without a real mapping is allowed if policy says so.

---

## 5. Reversible vault and randomization

### 5.1 Token format

Use short, model-copy-friendly, checksummed tokens:

```text
mpv1_<kind>_<16 hex id>_<4 hex checksum>
example: mpv1_cred_7f3a9c2e1b4d5a60_c3e9
```

- `kind`: short code (`cred`, `pkey`, `mail`, `phone`, `person`, `addr`, `acct`, `net`, `url`, `gov`, `fin`, `med`, `cust`).
- `id = HMAC-SHA256(sessionKey, kind + "\0" + value)` truncated to 16 hex chars (64 bits).
- `checksum = HMAC-SHA256(sessionKey, "chk\0" + tokenBody)` truncated to 4 hex chars.
- Rehydration validates prefix, kind, checksum, and vault lookup. Unknown/invalid tokens are left unchanged and audited; never fuzzy-match or guess.
- Case-insensitive matching for prefix/hex is safe; preserve original case for values.
- Token length ~32 chars; avoids JSON escaping and most tokenizer splitting issues.

**Why checksummed:** prevents accidental rehydration of a hallucinated token, detects model-mangled tokens, and makes token collisions detectable.

### 5.2 Surrogates (format-preserving pseudonyms)

For PII where utility matters, replace with synthetic values from reserved/fictional ranges:

| Kind                               | Surrogate strategy                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Email                              | `<random>@example.invalid` (RFC 2606 reserved TLD); optional preserve-domain off by default                                               |
| Phone                              | Reserved fictional ranges (e.g., +1 555-0100–0199, UK 020 7946 0000–0999); never real numbers                                             |
| IPv4 / IPv6                        | Documentation ranges `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`                                                 |
| MAC                                | Locally administered `02:00:00:xx:xx:xx` range                                                                                            |
| Person name                        | Bundled synthetic name pool; per-session deterministic selection; collision check against input                                           |
| Address                            | Clearly fictional `123 Example St, Exampleville` style; preserve coarse structure if needed                                               |
| URL                                | Tokenize userinfo/query secrets; internal URLs → token; external URLs → replace host with `example.invalid` or keep host if policy allows |
| Financial/account                  | Prefer `vault` token; do not synthesize real-looking card/IBAN values                                                                     |
| Private key / seed / recovery code | `redact` permanently; never surrogate                                                                                                     |

Surrogates are stored in the vault as `surrogate -> real value`; rehydration scans for exact surrogate strings (word-boundary aware for names). Reserved ranges make accidental collision with real data negligible; names use a large pool + collision check.

### 5.3 Session scoping and vault backends

**Session key derivation:**

```text
sessionSeed = x-opencode-session | x-session-affinity
              | HMAC(masterKey, model + firstSystemPrompt + firstUserMessage)
              | requestId
sessionKey  = HMAC(masterKey, "privacy-session\0" + principalId + "\0" + sessionSeed)
sessionHash = HMAC(masterKey, "privacy-session-id\0" + sessionSeed)   // stored in DB, never raw header
```

- Include `principalId` so vaults never cross users.
- Deterministic within a session → same value maps to same token across turns; different sessions get different tokens (unlinkable).
- If no session header is present, the request ID is used as the session seed so two conversations can never share a vault by accident. Clients that need multi-turn token rehydration on Chat/Anthropic should send `x-privacy-session`, `x-opencode-session`, `x-session-id`, `x-conversation-id`, or `x-claude-code-session-id`; Responses uses the encrypted `vault_blob` for `previous_response_id` chaining.

**Backends (choose per deployment):**

| Backend         | Token length                 | At rest                                                                         | Cross-instance / restart                                        | Recommendation                                                                                       |
| --------------- | ---------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `memory`        | Short                        | None                                                                            | Lost on restart; per-instance only                              | Local/dev/single process; maximum privacy                                                            |
| `shared-sqlite` | Short                        | Encrypted rows in operational DB (AES-256-GCM, AAD bound to session/token/kind) | Survives restart and blue/green switch (shared `./data` volume) | **Recommended for this repo's Docker/blue-green deployment**                                         |
| `stateless`     | Longer (ciphertext in token) | None                                                                            | Works anywhere; no DB                                           | Multi-region/serverless; cap plaintext length (e.g., 64 bytes), fallback to `redact` for long values |

**Shared-sqlite schema (additive migration):**

```sql
CREATE TABLE IF NOT EXISTS privacy_vault (
  token_id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  value_ciphertext TEXT NOT NULL,  -- AES-256-GCM, AAD = session_hash|token_id|kind
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_privacy_vault_session ON privacy_vault(session_hash);
CREATE INDEX IF NOT EXISTS idx_privacy_vault_expires ON privacy_vault(expires_at);
```

- TTL default 15 minutes sliding; max entries per session (e.g., 10k) and max sessions (e.g., 1k); cleanup on access + periodic sweep.
- Values stored as `Buffer` in memory; overwrite on eviction; decrypt only on rehydration.
- Add `sealWithAad` / `openWithAad` helpers to `accounts/secret-box.ts` (the existing `sealCredential` has no AAD support) so ciphertext is bound to `session_hash|token_id|kind`.
- If DB/vault unavailable in enforce mode → fail closed (503); in audit mode → continue with deterministic audit and skip storage persistence.

### 5.4 Rehydration policy

Rehydration is a **capability**, not a blanket string replace.

**Text output (client-visible):**

- Final assistant text: rehydrate known tokens/surrogates by default (client is the data owner).
- Reasoning/thinking channels: **do not rehydrate** by default; keep tokens so reasoning logs don't expose real values. Configurable.
- Code blocks: configurable; default rehydrate in final text, but consider keeping tokens in code blocks if the client may persist them. At minimum, never rehydrate `redact` items.
- Unknown/new sensitive spans found outbound: `redact` (never rehydrate).

**Tool-call arguments:**

- Default: **deny** rehydration for secret tokens; **keep** token or **block** (configurable; default block for secrets, keep for PII).
- Allow only when a rule matches: `tool` name/glob + argument path + secret kind + optional destination host/allowlist.
- Ship built-in rules for common browser/UI login tools:
  - Tools matching `browser.fill`, `browser.type`, `playwright.fill`, `puppeteer.type`, `computer.type`, `desktop.type`.
  - Arg paths matching `password`, `passwd`, `secret`, `token`, `apiKey`, `api_key`, `credential`, or `value` when the tool is a fill/type tool.
  - Secret kinds: `secret.credential`, `secret.api_key` (not `secret.private_key`/`secret.crypto_seed`).
  - If the tool call includes a URL/host argument, require the host to match an allowlist; otherwise block.
- **Never** rehydrate secrets into `http.*`, `fetch`, `curl`, `shell`, `exec`, `terminal`, `email`, `webhook`, `write_file`, `fs.*`, or unknown tools by default. If a secret token appears in a denied tool call, **block the tool call** (do not just leave the token) and emit a finding.
- PII surrogates (email/name/phone) may be rehydrated in tools explicitly marked trusted (e.g., `send_email`, `calendar.create`) or by per-tool rules; default keep token + audit for unknown tools.
- Destination checks: parse URL args; deny private/metadata IPs and unknown hosts when a token is present; allowlist operator-configured domains.

---

## 6. Tool-call firewall

### 6.1 Buffering and parsing

- **Streaming:** buffer tool-call deltas per tool call until the call is complete (`finish_reason: tool_calls`, Anthropic `content_block_stop`, Responses `response.output_item.done`). Do not emit partial tool-call arguments to the client. Text still streams with holdback. This generalizes the existing `buffer_partial_tool_calls` route option.
- **Non-stream:** inspect full response object.
- Parse OpenAI `tool_calls[].function.arguments` JSON string; Anthropic `tool_use.input` object; Responses `function_call.arguments` JSON string.
- Preserve tool call IDs for allowed calls; re-serialize arguments compactly after sanitization/rehydration.
- If JSON is malformed: block in enforce mode (`tool_arguments_invalid`), pass through in audit mode.

### 6.2 Schema validation

- Validate arguments against the request's tool schema (OpenAI `function.parameters`, Anthropic `input_schema`, Responses tool schema) using a JSON Schema validator (Ajv or a small subset validator).
- Check required fields, types, enums, string length limits, array/object depth, and `additionalProperties` when specified.
- Cache compiled validators by schema hash; cap schema size.
- Default: block invalid schema in `strict`, warn/audit in `balanced`; configurable.

### 6.3 Policy evaluation

Policy rules match on:

- Tool name (exact/glob/RE2 regex).
- Argument path (dot/bracket path, e.g., `command`, `url`, `headers.Authorization`, `files[].path`).
- Value predicates: regex, literal, entropy, URL host, path prefix, command AST.
- Presence of vault tokens/surrogates and their kinds.
- Optional destination host/domain allowlist.

Actions: `allow`, `block`, `redact`, `keep_token`, `rehydrate`, `audit`.

**Dangerous command policy (shell tools):**

- Parse with `tree-sitter-bash` AST; extract simple commands, argv, flags, pipelines, redirections, command substitutions, env assignments, `bash -c`/`sh -c`/`eval` recursion.
- Fail closed on unknown node types, parse errors, excessive depth/nodes, or timeout in `strict`; audit/flag in `balanced`.
- Default block rules (configurable):
  - Destructive: `rm -rf /`, `rm -rf ~`, `rm -rf $HOME`, `mkfs`, `dd of=/dev/...`, `chmod -R 777 /`, fork bombs.
  - Pipe-to-shell: `curl ... | sh`, `wget ... | bash`, `bash <(curl ...)`.
  - Credential access: reading `.env`, `id_rsa`, `id_ed25519`, `.aws/credentials`, `.ssh/*`, `.npmrc`, `.netrc`, `security find-generic-password`, `gh auth token`, `aws configure get`, `kubectl get secret`, `docker inspect`.
  - Secret env dump: `env`, `printenv`, `set`, `export` (policy-dependent).
  - Exfiltration: `nc -e`, `scp`/`rsync` to external hosts, `curl -d @file` to unknown host, `base64` + network, `ssh` to unknown host.
  - Persistence/privilege escalation: `crontab`, `systemctl enable`, appending to `~/.bashrc`, `sudo`/`su` (policy-dependent).
- Do not auto-rewrite dangerous commands; block with a clear rule ID. Auto-rewriting shell commands is too risky.

### 6.4 Block semantics

- **Inbound request block:** HTTP 403 with OpenAI/Anthropic-shaped error:
  ```json
  {
    "error": {
      "message": "Request blocked by privacy policy (rule: gitleaks-aws-access-token).",
      "type": "privacy_policy_violation",
      "code": "privacy_blocked",
      "request_id": "..."
    }
  }
  ```
  Never echo the sensitive value.
- **Tool-call block (default in-band):** remove the tool call; set `finish_reason: "stop"`; add assistant text: `"Tool call blocked by privacy policy (rule: tool.shell.destructive). No command was executed."` For Anthropic, emit a text block instead of `tool_use`; for Responses, emit output text and no `function_call` item. This lets agents adapt instead of crashing.
- **Optional HTTP 403 mode:** `tool_policy.block_response: "http_403"` for strict clients; returns `privacy_policy_violation`.
- **Audit mode:** never block; emit `privacy.would_block` event and finding.
- **Enforce interaction:** a privacy tool-call block is terminal; do not feed it into the existing `EnforceRouter` retry loop. Enforce retries still reuse the same sanitized request and vault.

---

## 7. Streaming design

### 7.1 Protocol adapters

Build per-protocol SSE adapters that parse frames into events and rewrite text fields:

- **OpenAI Chat:** `choices[].delta.content`, `delta.reasoning`, `delta.reasoning_content`, `delta.refusal`; tool calls in `delta.tool_calls[].function.arguments` (buffered).
- **Anthropic Messages:** `content_block_delta` with `delta.text`, `delta.thinking`, `delta.partial_json` (buffered for `tool_use`); `content_block_start`/`content_block_stop` for tool calls.
- **Responses:** `response.output_text.delta`, `response.reasoning_text.delta`/`response.reasoning_summary_text.delta`, `response.function_call_arguments.delta` (buffered), `response.output_item.done`/`response.completed`.
- Preserve SSE comments/heartbeats, `event:` names, `id`, `retry`, usage, model, and finish reasons. Unknown frames with no text pass through; unknown frames with text are scanned or fail closed in enforce mode.

### 7.2 Holdback and token-safe rehydration

For each text channel (per choice/content block):

1. Append new delta text to `pending`.
2. Run detection on `pending` (with overlap from the previous tail for patterns that cross chunk boundaries).
3. Compute `safePrefix = pending.length - holdback`, where `holdback` covers:
   - longest regex/literal match length,
   - longest token/surrogate length,
   - classifier window overlap (if classifier enabled),
   - plus a small margin (e.g., 16 chars).
4. Apply rehydration/redaction to `safePrefix` only. If a token/surrogate starts before `safePrefix` and ends after it, reduce `safePrefix` to the token start and hold back.
5. Emit rewritten SSE frame; keep the suffix in `pending`.
6. At stream end, run final scan and flush remaining text.

**Defaults:**

- Deterministic-only: holdback 64–96 chars; optional 40–60 ms flush timer for very short chunks.
- Classifier enabled: holdback 256 chars / ~120 ms (window 512, overlap 64) or strict full-response buffering.
- Strict profile: buffer full text per channel, scan once, then emit; guarantees full-context detection at the cost of TTFT.

**Token split safety:** token prefix `mpv1_` and surrogate prefixes are checked; incomplete suffixes are held back. Property-based tests split SSE chunks at every character boundary.

**Tool calls:** buffered separately; text can still stream. On completion, validate/rehydrate/block; if allowed, emit the complete tool call (one delta or replay original deltas); if blocked, emit refusal text and finish.

**Backpressure/limits:** cap pending buffer per channel (e.g., 1 MB); if exceeded, block in enforce mode or pass through with audit in audit mode. On client abort, clear buffers and release vault pins.

---

## 8. Exposure controls

### 8.1 Persistence sinks to sanitize

| Sink                                                   | Current behavior                                                                          | Privacy change                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `server/request-log.ts` inflight `requestBody`         | Stores raw request in memory                                                              | Pass sanitized request to `recordRequestStart`; never store raw                                                                                                                                                                                                                                                    |
| Completion archive (`storage/completion-store.ts`)     | Stores request/response envelopes when enabled; only redacts keys matching secret pattern | Sanitize request/response before write; store tokens/redactions, not raw values; add defense-in-depth pass                                                                                                                                                                                                         |
| Responses store (`format/response-store.ts`)           | Persists full messages/response in SQLite when `store` enabled                            | Add `vault_blob TEXT` via operational DB migration; store sanitized messages/response + encrypted vault snapshot (AAD bound to response id/owner); merge snapshot on `previous_response_id`; owner-scoped TTL; if snapshot is missing/unreadable, return a clear error instead of silently sending unmapped tokens |
| Fusion cache (`routing/fusion/reasoning-cache.ts`)     | Persists raw subagent results to disk                                                     | Disable by default under privacy; if enabled, session-scoped key + sanitized content + TTL cleanup                                                                                                                                                                                                                 |
| Fusion store (`storage/fusion-store.ts`)               | Metadata/hashes                                                                           | Audit metadata; sanitize headers/project/client fields if sensitive; no raw content                                                                                                                                                                                                                                |
| Event sink (`observability/event-sink.ts`)             | In-memory events                                                                          | Add privacy events with metadata only; sanitize error messages                                                                                                                                                                                                                                                     |
| Logger (`observability/logger.ts`)                     | Logs errors/provider bodies                                                               | Add `redactForLog`; sanitize `ProviderAPIError.body`, `RoutingError.summary`, upstream error text; never log request/response bodies                                                                                                                                                                               |
| Error responses (`server/error-formatters.ts`, routes) | May include upstream error text                                                           | Sanitize before returning/logging; never echo request values                                                                                                                                                                                                                                                       |
| Config bundle export (`config/bundle-exporter.ts`)     | Exports API keys plaintext                                                                | Include privacy policy/rules metadata; literal values sealed or omitted; never add plaintext literals                                                                                                                                                                                                              |
| Admin completion endpoint                              | Returns stored envelope                                                                   | Returns sanitized envelope only                                                                                                                                                                                                                                                                                    |
| Admin test bench                                       | New                                                                                       | In-memory only; never logs input; rate-limited; admin-only                                                                                                                                                                                                                                                         |

### 8.2 Literal rules at rest

- Seal literal values with `sealCredential` (AES-256-GCM) using the existing credential key (`MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY` or generated key file).
- Admin API accepts plaintext only on write; returns rule ID/kind/count/fingerprint, never the value.
- Bundle export: sealed blobs only (or omit with a warning); import on a different key requires re-entry.
- Zeroize decrypted buffers on reload/shutdown where possible.

### 8.3 Headers and metadata

- Scan `user`, `metadata` values, `prompt_cache_key`, and `instructions`.
- Optionally strip/minimize affinity headers (`x-opencode-project`, `x-opencode-session`) when privacy enabled; they are useful for routing/session consistency, so default keep but document exposure. Never forward proxy auth/provider keys.
- Do not alter structural fields (tool names, JSON keys, roles, model IDs) that would break protocol semantics.

### 8.4 Images/audio

- v1 policy: `images: "allow" | "block" | "ocr"`; `audio: "allow" | "block" | "scan_output"`.
- `strict` profile: block image/audio input parts (or strip image URLs with query secrets) and scan all text.
- `balanced`: scan image URLs/metadata; allow image bytes with audit warning.
- Phase 4: local OCR (e.g., Tesseract/PaddleOCR) + image classifier for screenshots/IDs; scan audio transcripts on output; audio input inspection requires local STT.

---

## 9. Configuration and policy

### 9.1 Global policy (`config/privacy/policy.json`)

The example below shows an audit-mode production policy; the built-in default is `mode: "off"`. `vault.backend` is deployment-specific (`shared-sqlite` for Docker/blue-green, `memory` for local/dev).

```json
{
  "version": 1,
  "mode": "audit",
  "profile": "balanced",
  "fail_mode": "closed",
  "allow_client_disable": false,
  "directions": {
    "inbound": true,
    "outbound": true,
    "tool_calls": true,
    "storage": true
  },
  "actions": {
    "secret.credential": "vault",
    "secret.api_key": "vault",
    "secret.private_key": "redact",
    "secret.crypto_seed": "redact",
    "pii.person": "surrogate",
    "pii.email": "surrogate",
    "pii.phone": "surrogate",
    "pii.address": "surrogate",
    "pii.government_id": "vault",
    "fin.account": "vault",
    "fin.card": "vault",
    "net.ip": "surrogate",
    "net.mac": "surrogate",
    "net.url": "vault",
    "custom": "vault"
  },
  "detectors": {
    "literals": { "enabled": true },
    "regex": {
      "enabled": true,
      "packs": ["default-secrets", "default-pii", "default-crypto", "default-network"]
    },
    "validators": { "enabled": true },
    "entropy": { "enabled": true, "min_length": 20, "threshold": 4.2 },
    "classifier": {
      "enabled": false,
      "model": "privaite-pii-minilm-int8",
      "threshold": 0.55,
      "max_chars": 8000,
      "timeout_ms": 250,
      "batch_size": 8,
      "require_classifier": false
    }
  },
  "streaming": {
    "holdback_chars": 96,
    "holdback_chars_classifier": 256,
    "holdback_ms": 60,
    "tool_call_buffer": true,
    "strict_buffer_full_response": false
  },
  "vault": {
    "backend": "shared-sqlite",
    "ttl_seconds": 900,
    "max_entries_per_session": 10000,
    "max_sessions": 1000,
    "rehydrate_in_reasoning": false,
    "rehydrate_in_code_blocks": true
  },
  "tool_policy": {
    "default_action": "allow",
    "default_rehydrate": "deny",
    "on_denied_rehydrate": { "secret": "block", "pii": "keep" },
    "block_response": "in_band",
    "schema_validation": "warn",
    "command_parser": "tree-sitter-bash",
    "fail_closed_on_parse_error": true,
    "rehydrate_rules": [
      {
        "tool": "browser.fill",
        "arg_paths": ["password", "secret", "token", "value"],
        "secret_kinds": ["secret.credential", "secret.api_key"],
        "destinations": ["allowed-login-hosts"]
      }
    ],
    "block_rules": [
      { "tool": "shell.exec", "command_policy": "default-commands" },
      { "tool": "http.request", "deny_if": "contains_secret_token" }
    ]
  },
  "storage": {
    "redact_completions": true,
    "redact_response_store": true,
    "redact_fusion_cache": true,
    "redact_errors": true,
    "store_raw": false
  },
  "audit": {
    "emit_events": true,
    "log_preview": false,
    "retention_days": 7
  }
}
```

### 9.2 Per-model override (`config/models/<name>.json`)

```json
{
  "logical_name": "public-model",
  "privacy": {
    "mode": "enforce",
    "profile": "strict",
    "detectors": {
      "classifier": {
        "enabled": true,
        "model": "privaite-pii-minilm-int8",
        "require_classifier": true
      }
    },
    "actions": { "pii.person": "redact" },
    "streaming": { "strict_buffer_full_response": true }
  },
  "model_routings": [{ "provider": "example", "model": "example-model" }]
}
```

### 9.3 Precedence

1. Request header `x-model-proxy-privacy: audit|enforce|off` — can only tighten by default; `off` allowed only if `allow_client_disable: true`.
2. Per-model `privacy` block.
3. Global `config/privacy/policy.json`.
4. Built-in defaults.

No query-param override (avoid secrets/flags in URLs/logs). For WebSocket, use the upgrade request header; optionally allow a `privacy` field on `response.create` only to tighten.

### 9.4 Modes and profiles

- **`off`** (default): zero scanning, zero overhead.
- **`audit`**: detect + record findings/events/metrics; do not mutate/block; storage redaction still on by default.
- **`enforce`**: apply actions, tool firewall, fail closed on engine errors.
- **Profiles:**
  - `fast`: deterministic only; small holdback; classifier off.
  - `balanced`: deterministic + optional classifier; holdback 96 chars; classifier timeout degrades to deterministic; fail closed on deterministic engine errors.
  - `strict`: full-response buffering for streams; block images/audio; deny unknown tool rehydration; fail closed on classifier failure when the classifier is enabled. `strict` does not auto-enable the classifier in v1; enable `detectors.classifier` explicitly if required.

**Per-route trust:** keep policy per logical model. If different providers have different trust levels, expose separate logical model aliases (e.g., `glm-public` vs `glm-private`) rather than varying inbound sanitization by route; inbound sanitization happens before route selection. A future `route.privacy.min_mode` could tighten, but v1 keeps it simple.

---

## 10. Admin UI and API

### 10.1 UI (`/privacy`, admin-only)

Add "Privacy" to `apps/web/components/app-shell.tsx` nav. Tabs:

1. **Overview:** mode/profile, engine health, classifier loaded/memory, p50/p95 latency, findings last 24h by kind/action, blocked requests/tool calls, classifier timeouts, fail-open/closed events.
2. **Policy:** mode/profile, direction toggles, per-kind actions, classifier settings, streaming holdback, fail mode, vault backend, per-model overrides.
3. **Rules:** literal rules (write-only add; show label/kind/count, never value), regex rules (RE2 validation + test), command policies, allowlists, gitleaks pack version.
4. **Tool policies:** per-tool allow/deny, rehydration rules (tool, arg paths, secret kinds, destinations), command rules, test with sample tool call.
5. **Test bench:** paste text/tool call/SSE stream; choose profile; see findings, sanitized outbound, rehydrated client output, latency; in-memory only; synthetic examples by default.
6. **Audit:** recent findings (no raw values), filters, export JSONL, retention.

### 10.2 Admin API

- `GET /v1/admin/privacy/status`
- `GET /v1/admin/privacy/policy` / `PUT /v1/admin/privacy/policy`
- `GET /v1/admin/privacy/rules` / `POST` / `PUT /:id` / `DELETE /:id` (literal values write-only)
- `POST /v1/admin/privacy/test` (sanitize/rehydrate/tool-call test; no persistence)
- `GET /v1/admin/privacy/findings`
- `GET /v1/admin/privacy/models` / `POST /v1/admin/privacy/models/install`
- `POST /v1/admin/privacy/reload`

Reuse admin auth, same-origin mutation guard, CSRF protections; rate-limit test/install endpoints; audit admin changes without logging literal values.

---

## 11. Observability

- **Events (metadata only):**
  - `privacy.started` (mode, profile, model)
  - `privacy.finding` (ruleId, kind, action, source, fieldPath, spanLength, confidence, tokenId?)
  - `privacy.classifier` (model, latencyMs, timeout, degraded)
  - `privacy.blocked` (reason, ruleId, tool?)
  - `privacy.finished` (counts, latencyMs, rehydrations, blocked)
- **Request log fields:** `privacyMode`, `privacyProfile`, `privacyFindings`, `privacyBlocked`, `privacyLatencyMs`; update `RequestLogRecord` and request detail UI.
- **Metrics:** requests by mode/profile/model; findings by kind/action/source/rule; blocked requests/tool calls; latency histograms per stage; classifier timeouts; vault entries; rehydrations by context; storage redactions.
- **No raw values** in any event, metric label, log, or audit record. Token IDs are opaque; rule IDs are safe.

---

## 12. Failure modes and reliability

| Failure                     | Enforce mode                                                        | Audit mode                                                  |
| --------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------- |
| Rule compile/config invalid | Keep last known good config; if none, fail closed (503)             | Log error; continue with last known good/off                |
| Deterministic engine error  | Fail closed (503 `privacy_engine_unavailable`)                      | Log; continue; skip storage persistence if sanitizer failed |
| Classifier timeout/error    | Degrade to deterministic; block only if `require_classifier`/strict | Degrade; emit timeout event                                 |
| Classifier worker crash/OOM | Restart with backoff; circuit breaker; degrade/block per policy     | Degrade; emit event                                         |
| Vault unavailable           | Fail closed (503)                                                   | Continue with tokens/redactions; skip persistence           |
| SSE parse error             | Fail closed with error event (do not forward unscanned text)        | Pass through with audit warning                             |
| Scan budget exceeded        | Block (413/503 `privacy_scan_budget_exceeded`)                      | Skip classifier; deterministic scan; audit                  |
| Token invalid/unknown       | Leave unchanged; audit; never guess                                 | Same                                                        |
| Vault entry evicted         | Leave token unchanged; audit; utility loss but no leak              | Same                                                        |
| Config reload invalid       | Keep last known good; surface error in admin UI                     | Same                                                        |

**Circuit breaker:** open after N consecutive classifier timeouts/errors (e.g., 5), half-open probe after cooldown (e.g., 30 s); expose state in status.

**Hot reload:** validate + compile atomically; swap config pointer; invalidate conversation/classifier caches; keep vault entries (token IDs depend on session key, not rules).

**Multi-instance/blue-green:** use `shared-sqlite` vault (shared `./data` volume) or `stateless`; test conversation across blue→green switch. Response store vault snapshot handles `previous_response_id`; Fusion cache disabled/session-scoped. If using `memory`, document that tokens become unrehydratable after restart/instance switch (safe, but utility loss).

---

## 13. Latency and memory budget

Targets to validate with benchmarks on the target hardware:

| Path                                 | Added latency target                                                           | Notes                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Deterministic inbound/outbound, 8 KB | p50 < 3 ms, p95 < 10 ms                                                        | Aho-Corasick + keyword-prefiltered RE2 + validators                                  |
| Deterministic, 64 KB                 | p95 < 25 ms                                                                    | Linear scan; cap rule count                                                          |
| Classifier MiniLM, 2 KB              | p50 < 40 ms, p95 < 120 ms                                                      | Worker; batch fields; ~23 ms/1k chars CPU reference                                  |
| Classifier OPF, 2 KB                 | p50 < 150 ms, p95 < 400 ms                                                     | Multi-GB RAM; opt-in on larger hosts/GPU                                             |
| Streaming deterministic              | TTFT +≤ 60 ms                                                                  | Holdback 64–96 chars / 40–60 ms                                                      |
| Streaming classifier                 | TTFT +≤ 150 ms                                                                 | Holdback 256 chars / ~120 ms; strict = full buffer                                   |
| Tool-call validation                 | < 5 ms                                                                         | JSON parse + schema + policy; command AST < 10 ms                                    |
| Memory                               | Deterministic < 50 MB; MiniLM worker ~150–250 MB; OPF multi-GB; GLiNER2 ~1 GB+ | Current blue/green containers are 1.5–2 GB; default to MiniLM or no classifier there |

**Caching:**

- **Conversation prefix cache** (in-memory, session-scoped, TTL 15 min, max bytes): agent clients resend full history every turn; cache sanitized message content + findings by content hash + policy version. Do not cache raw values; vault holds mappings. Invalidate on config reload.
- **Classifier result cache** (in-memory, content hash + model + threshold, TTL): avoids reclassifying repeated tool results/system prompts.
- **Compiled rules/validators** cached; hot reload only on mtime change.

---

## 14. Testing and verification

### 14.1 Wire-leak harness (the gold standard)

Build `bun run test:privacy-wire` (or a test file) that:

1. Starts a local mock upstream capturing the exact request body.
2. Plants unique canary values in every field: system prompt, user message, assistant history, tool result, tool-call arguments, metadata, instructions, image URL query, nested JSON strings.
3. Sends the same request directly to the mock (proves canaries are present) and through the proxy.
4. Asserts **zero canaries** in the captured upstream body, logs, completion archive, response store, Fusion cache, and event traces.
5. Asserts the client response contains the original values where rehydration is allowed, and tokens/redactions where not.
6. Covers OpenAI Chat, Anthropic Messages, Responses HTTP, Responses WS, Fusion, streaming and non-streaming, fallback/hedged retries, and tool calls.

This is the test that prevents "looks clean in the reply but leaked on the wire."

### 14.2 Unit/integration tests

- Rule compilation (RE2JS), literal Aho-Corasick, validators/checksums, entropy, overlap resolution.
- Token generation/checksum/session scoping/collision/expiry/zeroize; case-insensitive lookup; unknown token handling.
- JSON walker: messages, tool calls, tool results, multimodal parts, metadata, nested JSON strings, escaped JSON, base64, unicode.
- Tool-call parser/validator: OpenAI/Anthropic/Responses shapes; malformed JSON; schema validation; command AST policies; exfil cases.
- Streaming state machine: split secrets/tokens/surrogates at every character boundary (property-based); multi-choice; multi-content-block; tool-call deltas; SSE framing; heartbeats; abort; backpressure.
- Storage sanitization: completion archive, response store + vault snapshot, Fusion cache, event sink, logs, errors.
- Policy precedence/modes; per-model overrides; request header tightening; fail-closed behavior.
- Admin API: literal values never returned; bundle export no plaintext; auth/CSRF; test bench no persistence.
- Vault backends: memory, shared-sqlite encryption/AAD/TTL/cleanup, stateless token round-trip; cross-user/session isolation; blue-green switch.
- Classifier worker: mock backend; label mapping; thresholds; timeout; circuit breaker; crash recovery; model pack hash verification.

### 14.3 Corpus and evaluation

- **Canary corpus:** synthetic + anonymized samples for secrets (cloud/SaaS keys, JWTs, cookies, connection strings, PEM, seeds), PII (names, emails, phones, addresses, SSNs, IDs, cards, IBANs), network (IPv4/IPv6/MAC/internal hostnames), code (`.env`, config, logs), commands (destructive/credential/exfil), tool calls (browser login, HTTP exfil, shell).
- **Metrics:** recall per kind (secrets must be near-100% for known formats), precision/false positives, latency p50/p95, token copy fidelity (does the model preserve placeholders?), task utility with pseudonyms, wire leak rate.
- **Red-team:** prompt injection asking for token mapping; exfil via allowed login tool to attacker host; split secrets across chunks; base64/hex/URL-encoded secrets; homoglyphs; JSON escaping; markdown code blocks; tool-result injection.
- **Benchmark classifier packs** on the internal corpus; calibrate thresholds; do not rely on vendor synthetic benchmarks. CI uses mock classifier + fixture packs; nightly/optional benchmark runs real packs.

---

## 15. Implementation phases

| Phase                                        | Deliverables                                                                                                                                                                                                         | Exit criteria                                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **0. Foundations** (2–3 days)                | Threat model, canary corpus, wire-leak harness, contracts schemas, config loader skeleton, feature flag                                                                                                              | Harness proves canaries leak without privacy and detects them through a test hook; schemas typecheck                         |
| **1. Deterministic core + audit** (4–6 days) | Literal/regex/validator/entropy detectors, vault (memory + shared-sqlite), JSON walker, inbound sanitize, non-stream outbound, storage/logging redaction, audit mode, admin status/rules API, tests                  | Audit mode on internal models; zero canaries in upstream/logs/storage for deterministic rules; existing tests pass           |
| **2. Streaming + tool firewall** (5–7 days)  | SSE adapters (OpenAI/Anthropic/Responses), holdback/rehydration, tool-call buffering/validation, command AST, rehydration policy, block semantics, Responses WS, response store vault snapshot, Fusion cache scoping | Enforce on internal test models; wire harness passes all protocols; streaming split tests pass; blue-green vault test passes |
| **3. Classifier + UI** (5–7 days)            | Worker + model packs (MiniLM default, OPF opt-in, GLiNER2 optional), label mapping/calibration, conversation cache, admin UI (overview/policy/rules/tool policies/test bench/audit), metrics/events, docs            | Classifier p95 within budget; audit dashboard usable; test bench works; model packs verify hashes and run offline            |
| **4. Hardening + rollout** (4–6 days)        | Fusion integration, multimodal block/OCR decision, audio policy, bundle export/import, load tests, red-team, rollout runbook                                                                                         | Enforce on public/trained-on routes; kill switch tested; docs published; no p95 regression beyond budget                     |

Roughly 3–4 weeks for one engineer; two engineers can parallelize UI/classifier vs. core/streaming.

---

## 16. Rollout and operational runbook

1. **Ship code with `mode: off`** (default). Existing configs/models unaffected.
2. **Enable `audit` globally** with `storage.redact: true`; run for a week. Watch findings by kind/rule, false positives, latency, classifier timeouts. Tune allowlists and thresholds.
3. **Enable `enforce` + `profile: fast`** on internal/low-risk models. Run wire harness and red-team. Monitor blocked tool calls and user reports.
4. **Add MiniLM classifier** on selected models; calibrate; enable `balanced`. Keep OPF for larger hosts/GPU or batch workflows.
5. **Enable `strict`** on public/free/trained-on models: classifier required, full-response buffering for streams, block images/audio, deny unknown tool rehydration.
6. **Blue-green:** use `shared-sqlite` vault or `stateless`; verify a conversation survives blue→green switch; verify `previous_response_id` with encrypted vault snapshot; verify Fusion cache is disabled or session-scoped.
7. **Kill switch:** set `mode: off` via admin UI; hot reload; verify zero scanning overhead. Per-model `off` and request header tightening remain available.
8. **Docs:** user-facing `docs/privacy-shield.md` covering modes, profiles, rule authoring, tool policies, model packs, limitations, and wire verification.

---

## 17. Risks, limitations, and decisions

### Risks / limitations

- **Detection is statistical.** Unknown secrets and context-dependent PII can be missed. Known literals + regex + validators + classifier + tool policy + fail-closed are layered to reduce risk, not eliminate it.
- **Classifier recall on real data is limited.** Independent benchmarks show large gaps vs. synthetic benchmarks; calibrate on your own corpus and prefer deterministic rules for structured data.
- **Token copy fidelity.** Long/opaque tokens can be mangled by models. Short 32-char tokens + checksum + case-insensitive lookup help; test with target models. Never fuzzy-match.
- **Streaming classifier tradeoff.** Incremental classification cannot guarantee recall for spans longer than holdback; strict mode buffers full response.
- **Tool execution is client-side.** The proxy can block/rewrite tool calls but cannot sandbox the client. Client-side permissions/approvals remain necessary.
- **Images/audio not covered in v1.** Strict mode blocks them; OCR/STT later.
- **Memory zeroisation is best-effort.** Use Buffers and overwrite; JS engine may retain copies.
- **Model pack licensing/size.** OPF is multi-GB RAM; Piiranha is non-commercial; verify licenses and hashes before bundling.
- **Bundle export already contains API keys.** Do not add plaintext literal secrets; keep sealed/omitted and document bundle handling.

### Decisions I would make unless you object

- **Default mode:** `off`; first rollout `audit`.
- **Default enforce profile:** `balanced`; `strict` for public/free/trained-on models.
- **Default classifier:** none in deterministic core; when enabled, `privaite-pii-minilm-int8` (fits current containers). OPF opt-in for larger hosts/GPU.
- **Default vault backend:** `shared-sqlite` for Docker/blue-green; `memory` for local/dev; `stateless` for multi-region.
- **Default secret action:** `vault` for credentials/API keys; `redact` for private keys/seeds/recovery codes.
- **Default tool rehydration:** deny secrets; allow only explicit browser/login rules; block secret tokens in HTTP/shell/email/write tools.
- **Default streaming:** holdback 96 chars / 60 ms deterministic; 256 chars / 120 ms with classifier; full buffer in strict.
- **Default images/audio:** allow + audit in balanced; block in strict.
- **Literal rules:** sealed at rest; write-only admin API; sealed/omitted in bundle export.
- **Client disable:** not allowed by default (`allow_client_disable: false`).

---

## 18. Sources

**Classifier models / benchmarks**

- OpenAI Privacy Filter announcement: https://openai.com/index/introducing-openai-privacy-filter/
- OpenAI Privacy Filter model card: https://huggingface.co/openai/privacy-filter
- OpenAI Privacy Filter ONNX/banded variant: https://huggingface.co/jalbrethsen-highflame/privacy-filter-onnx
- Tonic benchmark of OpenAI Privacy Filter: https://www.tonic.ai/blog/benchmarking-openai-privacy-filter-pii-detection
- Modal Resonance benchmark (Presidio vs GLiNER vs OPF): https://www.modalresonance.com/writing/pii-benchmark/
- Albert Sikkema cross-domain PII benchmark: https://www.albertsikkema.com/python/security/privacy/2026/06/01/benchmarking-open-source-pii-detection.html
- OpenAI Privacy Filter cross-lingual/cross-domain evaluation: https://arxiv.org/html/2608.02616v2
- GLiNER2-PII model card: https://huggingface.co/fastino/gliner2-privacy-filter-PII-multi
- GLiNER2-PII paper: https://arxiv.org/abs/2605.09973
- Piiranha model card: https://huggingface.co/iiiorg/piiranha-v1-detect-personal-information
- PrivAiTe PII MiniLM model card: https://huggingface.co/crp4222/privaite-pii-minilm
- NVIDIA GLiNER-PII model card: https://huggingface.co/nvidia/gliner-PII
- urchade GLiNER multi PII: https://huggingface.co/urchade/gliner_multi_pii-v1
- Microsoft Presidio: https://github.com/microsoft/presidio

**Prior art / proxy design**

- PrivAiTe README: https://github.com/crp4222/PrivAiTe
- PrivAiTe redaction guide: https://github.com/crp4222/PrivAiTe/blob/main/docs/redact-pii-before-llm.md
- PrivAiTe benchmark harness: https://github.com/crp4222/privaite-bench

**Secret scanning / regex / parsing / runtime**

- Gitleaks: https://github.com/gitleaks/gitleaks
- Secretlint: https://github.com/secretlint/secretlint
- detect-secrets: https://github.com/Yelp/detect-secrets
- RE2JS: https://github.com/le0pard/re2js
- Transformers.js v4: https://huggingface.co/blog/transformersjs-v4
- ONNX Runtime Node.js binding: https://onnxruntime.ai/docs/get-started/with-javascript/node.html
- web-tree-sitter: https://github.com/tree-sitter/tree-sitter/tree/master/lib/binding_web
- tree-sitter-bash / tree-sitter-wasms: https://www.npmjs.com/package/tree-sitter-wasms
- shell-quote: https://github.com/ljharb/shell-quote

---

## 19. Implementation status and deviations (v1)

### Implemented

- **Contracts/config:** `PrivacyConfigSchema`, rule/finding schemas, optional `privacy` block on model routing config, optional `privacy` section in config bundles. Global policy at `config/privacy/policy.json`, custom rules at `config/privacy/rules/*.json`, hot reload, sealed literal values (`enc:v1:`), and metadata-only admin responses.
- **Deterministic detectors:** Aho-Corasick literal matcher (case-sensitive/insensitive), RE2JS regex packs with keyword prefilters, entropy checks, allowlists, and validators (Luhn, IBAN mod-97, JWT, PEM, IPv4/IPv6, MAC, SSN), plus high-entropy token detection.
- **Vault:** memory, shared-sqlite, and stateless backends; per-session HMAC-derived tokens (`mpv1_<kind>_<id>_<checksum>`), self-contained AES-GCM stateless tokens (`mpv1s_<code>_<ciphertext>_<checksum>`), reserved-range surrogates, TTL/eviction, `max_sessions` LRU eviction, snapshot/restore, and encrypted `vault_blob` persistence on Responses for `previous_response_id` chaining. The memory backend is shared across requests within one process; `shared-sqlite` is recommended for blue/green; `stateless` keeps no server-side vault rows and seals the session seed in `vault_blob` for Responses chaining.
- **Sanitization:** JSON-aware walker for OpenAI Chat, Anthropic Messages, and Responses HTTP/WS; inbound tokenization/surrogation, outbound rehydration, storage redaction, error sanitization, tool-description scanning, structural/schema preservation, and image/audio block policies.
- **Streaming:** SSE processors for OpenAI Chat, Anthropic Messages, and Responses; holdback window that avoids splitting tokens/surrogates; `streaming.holdback_ms` time-based flush; full-response classifier buffering via `finishAsync`; buffered tool-call deltas; separate storage-safe stream capture so completion archives/response stores never receive rehydrated values.
- **Tool-call firewall:** OpenAI Chat/Responses and Anthropic tool-call shapes; JSON parse fail-closed; schema validation (warn/block); per-tool rehydration allowlist (browser/playwright/puppeteer/computer/desktop fill/type); denied-rehydration policy (block/keep/redact); secret-token blocking for HTTP/shell/email/write tools; conservative shell command policy (destructive commands, credential-file reads, env dumps, pipe-to-shell, remote copy/ssh audit, etc.).
- **Routing integration:** OpenAI Chat, Anthropic Messages, Responses HTTP, Responses WebSocket, Fusion (chat + Anthropic + Responses), Decisions (`/v1/decisions`, `/v1/systemone`), audio transcription (`/v1/audio/transcriptions`), and Gemini Live HTTP/WebSocket media guards, plus fallback retries. Fusion cache is disabled when Privacy Shield is active in the OpenAI route; other cache writes are storage-sanitized. Request logs carry `privacyMode`, `privacyProfile`, `privacyFindings`, `privacyBlocked`, and `privacyLatencyMs`.
- **Admin API/UI:** `/v1/admin/privacy/status`, `/metrics`, `/policy` (GET/PUT), `/rules` (GET/POST/DELETE), `/models` (GET/PUT), `/findings`, `/test` (in-memory test bench, rate-limited, no audit persistence), `/reload`; admin-only auth + same-origin mutation guard; `/privacy` page and nav item in the web UI with overview metrics, policy mode/profile, rules, sealed literal rule creation, findings, reload, test bench, tool-policy JSON editor, and per-model override editor. Literal values are write-only and never returned by the API or bundle export.
- **Bundles:** export includes privacy policy and non-literal custom rules; literal rules are omitted. Import applies policy and non-literal rules; literal rules in bundles are rejected with an error.
- **Events/metrics:** metadata-only `privacy.started`, `privacy.finding`, `privacy.classifier`, `privacy.blocked`, and `privacy.finished` request events; in-memory metrics for requests by mode/profile/model, findings by kind/action/source/rule, blocked requests/tool calls, classifier calls/timeouts/degraded, rehydrations by context, storage redactions, vault entries, and latency histograms (total + inbound/outbound/tool/storage stages). Exposed via `/v1/admin/privacy/status` and `/v1/admin/privacy/metrics`; request detail UI shows privacy mode/findings/blocked/latency.
- **Tests:** `packages/server/tests/privacy-core.test.ts` (unit/core, events/metrics), `packages/server/tests/privacy-wire-leak.test.ts` (wire-leak canary harness across OpenAI Chat, Anthropic, Responses HTTP/WS, Decisions, audio policy, Fusion effort-1, Fusion effort-2 multi-subagent, fallback, hedged routing, tool calls, admin API/bundle sealing, `previous_response_id` chaining), `packages/server/tests/privacy-edge-cases.test.ts`, and `packages/server/tests/privacy-swarm-regressions.test.ts` (regressions from the local `/swarm` audit). Benchmark script: `bun run --cwd packages/server bench:privacy`.

### Deviations / not yet implemented in v1

- **Command parser:** v1 uses the in-repo conservative shell tokenizer/parser (quotes, pipelines, redirections, substitutions, wrappers, env assignments) with fail-closed parse errors. It is not regex-only, but it is **not** `web-tree-sitter` + `tree-sitter-bash` WASM yet. The `tool_policy.command_parser` config accepts `tree-sitter-bash` for forward compatibility; the conservative parser is currently used for both values.
- **Classifier:** the Transformers.js adapter, label mapping, timeout, and `require_classifier` fail-closed behavior are implemented and wired for non-streaming request/response preparation (`prepareRequest`/`prepareResponse`), streaming full-response buffering (`finishAsync`), and the admin test bench. Sliding classifier windows are not implemented. Model packs are not downloaded or bundled; install `@huggingface/transformers` and the model locally to enable. The `strict` profile does not auto-enable the classifier.
- **Vault backends:** `memory`, `shared-sqlite`, and `stateless` ciphertext-in-token backends are implemented. Stateless tokens embed AES-GCM ciphertext, cap plaintext at 64 bytes (longer values fall back to `[REDACTED:<kind>]`), and are randomized per occurrence rather than deduplicated.
- **Admin/UI scope:** overview metrics, policy mode/profile, rules, sealed literal rule creation, findings, reload, test bench, a tool-policy JSON editor, and per-model override editing (`GET /v1/admin/privacy/models`, `PUT /v1/admin/privacy/models/:name`) are implemented. Model-pack install endpoints are not implemented.
- **Events/metrics:** metadata-only `privacy.*` request events and in-memory metrics/histograms are implemented and exposed via the admin API/UI. Metrics are process-local (not persisted across restarts) and there is no external Prometheus/OpenTelemetry exporter yet.
- **Fusion coverage:** the Fusion route is wire-leak tested on both the effort-1 fast path and the effort-2 multi-subagent pipeline (task divider, subagents, synthesis). Because the inbound request is sanitized before Fusion, subagents receive tokens/surrogates and final output is sanitized at the client boundary.
- **Hedged routing:** hedged/fallback attempts share the same sanitized request and vault; both fallback retries and hedged routing are wire-leak tested.
- **Images/audio:** strict profile blocks image/audio inputs; balanced allows and scans text/URLs/metadata. Audio transcription blocks when `audio: "block"` is enforced and otherwise sanitizes text metadata and textual/JSON responses. Gemini Live HTTP/WS interactions are blocked when `audio: "block"` or `images: "block"` is enforced, and live text/transcript fields in WebSocket JSON frames are sanitized in both directions. OCR, audio input STT inspection, and raw live media-frame scanning are not implemented.
- **Performance:** measured on the Veil test instance for 8 KB mixed PII/secret text: p50 ≈ 11.3 ms, p95 ≈ 18.1 ms (200 iterations). The p50/p95 targets (<3 ms / <10 ms) are not met on this shared 1 vCPU instance; the benchmark is deterministic and should be re-run on the target deployment hardware.
- **Blocked tool calls:** the default in-band block removes the blocked tool call, adds an assistant text notice, and sets `finish_reason: "stop"` (or Anthropic `stop_reason: "end_turn"`) when no allowed tool calls remain, matching §6.4. Use `tool_policy.block_response: "http_403"` for a hard HTTP block.
- **Policy fields:** `streaming.holdback_ms` flushes buffered text after the delay on the next chunk; `streaming.tool_call_buffer` is always true for the firewall (false is ignored); `audit.log_preview` adds a redacted context preview to findings when enabled; `storage.redact_response_store` controls whether Responses store writes are sanitized (default true).
- **Vault blob migration:** sealed Responses vault blobs use principal-bound AAD (`privacy-vault-blob-v2`); blobs sealed by older builds are treated as absent rather than migrated.
- **Live media:** Gemini Live HTTP/WS media guards block when audio/images are blocked, and live text/transcript fields in WebSocket JSON frames are sanitized in both directions, but raw live media frames are not OCR/STT scanned for PII/secrets.
