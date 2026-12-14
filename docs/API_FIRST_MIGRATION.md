# API-first provider migration

This guide is for operators who want to move a deployment to official APIs only. The legacy consumer-subscription, OAuth-account and browser-session transports are still shipped and on by default (see `MODEL_PROXY_LEGACY_PROVIDERS` in [API_FIRST.md](API_FIRST.md)); nothing here is required to keep running an existing setup. After migrating, set `MODEL_PROXY_LEGACY_PROVIDERS=off`.

**No migration runs at server startup.** The standalone utility is dry-run by default and never infers a live data, storage, config, `.env`, backup, or credential path. Production migration, credential deletion, and deployment require separate operator approval.

## Product boundary

Retired provider names/types and sample configurations are `codex`, `claude-subscription`, `codex-oauth`, `supergrok`, `prism-astra`, `kimi-web`, `deepseek-web`, and `opencode`. This covers:

- ChatGPT/Codex OAuth and local auth import;
- SuperGrok OAuth;
- attached provider accounts and tokens;
- Prism/Astra and its worker/sidecar;
- Kimi Web and its worker bridge;
- DeepSeek Web and its OpenAI-compatible `DSWEB_*` sidecar configuration; and
- OpenCode Zen free-tier emulation.

Retained upstream types are `openai-compat`, `anthropic`, and `gemini`. Official Kimi and DeepSeek API providers, including ordinary `KIMI_API_KEY` and `DEEPSEEK_API_KEY` credentials, are not retired. An untyped legacy provider named `deepseek-web` is retired by name without affecting an official provider named `deepseek`.

OpenAI Chat Completions, OpenAI Responses over HTTP/WebSocket, Anthropic Messages, Gemini, audio routing, and Codex CLI **client** compatibility remain. Codex CLI support does not restore ChatGPT/Codex OAuth as an upstream transport. The Compose mounts for retired auth files and workers were removed; files elsewhere on the host are not modified.

## Existing data and configuration

The API-first server itself performs no destructive migration:

- Fresh operational databases no longer create `provider_accounts`.
- An existing `provider_accounts` table is not read, refreshed, rewritten, or dropped by server startup.
- Retired provider files, local auth files, browser profiles, worker data, and external credential stores are left alone unless an operator explicitly supplies config paths to the migration utility. External credential stores are never discovered or modified by the utility.
- `accounts/secret-box.ts` remains because ordinary UI-managed secrets use it; it is not an attached-provider-account feature.
- Audio-model files and unrelated application files are backed up but not rewritten by the utility. Review them separately if a local customization references a retired provider.

A model with no surviving official route must be explicitly retired or given an operator-approved replacement. The utility never guesses a replacement or silently moves a retired subscription model to a paid API.

## Utility and safety model

The implementation and its detailed reference are in [`scripts/api-first-migration/`](../scripts/api-first-migration/README.md). It supports split layouts such as data under `/app/data` and SQLite under `/app/.storage` through explicit independent arguments.

- `plan` reads source files and optional SQLite metadata. Its only possible write is an explicitly requested, no-clobber decision template containing `action: null` placeholders.
- `prepare` requires explicit data, storage, backup, and decisions paths plus the literal confirmation `API_FIRST_PREPARE`. It creates a fresh backup, migrates configuration, and **retains** `provider_accounts`.
- `finalize` requires a separate fresh backup and the literal confirmation `API_FIRST_FINALIZE`. It first refuses any unprepared primary data config, then drops only `provider_accounts` in SQLite files below the explicit storage root.
- Missing/malformed inputs, symlinks, dangerous path overlap, incomplete decisions, unknown surviving providers, and invalid SQLite fail closed.
- Backups and new files use private permissions. Backup manifests contain paths and byte counts, not secret values; the backups themselves contain sensitive source material.
- SQLite backups use `VACUUM INTO` and integrity checks, including committed WAL contents. Config apply uses atomic file replacement and best-effort byte-level rollback on error.
- The utility does not stop, start, restart, signal, or health-check services. The operator must prevent all writers during either modifying phase.

Run the synthetic rehearsal gate from the repository root:

```bash
bun run test:migration
bunx tsc -p scripts/api-first-migration/tsconfig.json
```

The tests use temporary split data/storage layouts, an open WAL database, sealed-secret canaries, confirmation-gate failures, a late filesystem failure with byte-level rollback verification, and finalize-before-prepare refusal. They do not access production paths or external credentials.

## 1. Preflight

Before any live migration is approved:

1. Identify the actual data directory, storage directory, legacy config root, and optional legacy `.env` from the deployment configuration. Do not assume they share a parent. Supplying `--legacy-env` is always a separate opt-in.
2. Run the full API-first checks and build the candidate image without deploying it.
3. Inventory logical models and choose an explicit action for every affected model:
   - **keep** removes retired routes and requires an enabled official route in every config root;
   - **replace** preserves the logical model ID and other model settings but replaces all primary routes with explicitly supplied official routes; or
   - **retire** removes the model file and references to it from model fallbacks.
4. Confirm replacement providers and credentials are official API configuration. Environment variables set by the operator remain authoritative over UI-managed values.
5. Decide how both blue/green backends will be stopped for the modifying phases. Two backends sharing writable config/SQLite must never migrate concurrently.
6. Choose two new, non-overlapping backup paths and protect them as secret-bearing files. Existing paths are refused rather than overwritten.

## 2. Rehearse on a synthetic fixture or private copy

Use the synthetic tests first. For a command-level rehearsal, use a private copy with no running service attached. The paths below are placeholders, not defaults:

```bash
# Read-only inventory plus a no-clobber decision template.
bun scripts/api-first-migration/cli.ts plan \
  --data-dir /path/to/rehearsal/data \
  --storage-dir /path/to/rehearsal/storage \
  --legacy-config /path/to/rehearsal/legacy-config \
  --legacy-env /path/to/rehearsal/legacy.env \
  --output /path/to/rehearsal/new-decisions.json

# Edit new-decisions.json: replace every action:null with keep, replace, or retire.
# Preview the completed decisions without changing source files.
bun scripts/api-first-migration/cli.ts plan \
  --data-dir /path/to/rehearsal/data \
  --storage-dir /path/to/rehearsal/storage \
  --legacy-config /path/to/rehearsal/legacy-config \
  --legacy-env /path/to/rehearsal/legacy.env \
  --decisions /path/to/rehearsal/new-decisions.json

# Exercise the real config migration on the copy only.
bun scripts/api-first-migration/cli.ts prepare \
  --data-dir /path/to/rehearsal/data \
  --storage-dir /path/to/rehearsal/storage \
  --legacy-config /path/to/rehearsal/legacy-config \
  --legacy-env /path/to/rehearsal/legacy.env \
  --decisions /path/to/rehearsal/new-decisions.json \
  --backup-dir /path/to/rehearsal/fresh-prepare-backup \
  --confirm API_FIRST_PREPARE
```

Verify the plan/report without printing secret-bearing files:

- expected provider and model files were retired;
- intended official routes and model IDs survived;
- fallbacks to retired models were removed;
- `CODEX_`, `SUPERGROK_`, `PRISM_`, `KIMI_WORKER_`, `KIMI_WEB_`, `DEEPSEEK_WEB_`, `DSWEB_`, `CHATGPT_`, and `OPENCODE_` keys were removed only from explicitly supplied stores;
- official Kimi/DeepSeek and unrelated credentials, users, client keys, usage, responses, and files were preserved;
- the backup has a final `manifest.json` and consistent SQLite snapshots; and
- `provider_accounts` still exists after `prepare`.

Only after validating that prepared rehearsal should a rehearsal `finalize` be run, with a different fresh backup path. Repeating `prepare` or `finalize` with new backup paths must be a safe no-op where the work is already complete.

## 3. Controlled cutover plan (requires explicit approval)

The utility does not implement deployment and a stopped-writer migration is not inherently zero-downtime. Blue/green limits deployment exposure; it does not make cross-file config mutation or SQLite finalization a traffic-only operation.

1. **Read-only live plan:** run `plan` with the exact deployment paths and review the redacted output. No live file is changed.
2. **Freeze writes:** stop every old and candidate backend that can write the supplied config/storage. Keep the frontdoor state and previous image/color recorded with `scripts/deploy-model-proxy.sh status`.
3. **Prepare:** run `prepare` with the reviewed decisions and a fresh backup. Confirm its manifest is complete before starting any writer. If apply fails, inspect the rollback result; do not rerun blindly over a partially recovered tree.
4. **Start one candidate:** use the established Compose/deploy procedure to start exactly one backend with the candidate image and prepared mounts. Do not let the previous image start against the same writable storage at the same time.
5. **Validate before switching:** check the candidate through its loopback debug address where applicable. Confirm readiness, authentication, exact logical-model inventory, official routing, configuration durability, and removed-surface 404s. Use only explicitly approved official provider credentials for live route tests.
6. **Switch traffic:** only after validation and separate cutover approval, use the existing blue/green procedure to point Caddy at the candidate and drain the previous color normally. Preserve the previous image, config backup, and storage backup until acceptance.
7. **Accept or roll back:** keep `provider_accounts` during the acceptance window. Do not finalize merely because deployment succeeded.
8. **Finalize separately:** after acceptance and explicit destructive-data approval, stop all writers again and run:

   ```bash
   bun scripts/api-first-migration/cli.ts finalize \
     --data-dir /path/to/approved/data \
     --storage-dir /path/to/approved/storage \
     --backup-dir /path/to/approved/fresh-finalize-backup \
     --confirm API_FIRST_FINALIZE
   ```

   Confirm the new backup manifest before restarting one API-first backend. Finalize refuses a primary config that still contains retired providers/routes/keys, affected models, or unknown surviving provider references.

## 4. Validation checklist

For an isolated rehearsal or an explicitly approved candidate, record evidence for:

- `GET /health` and `GET /health/ready` succeed;
- anonymous `/v1/models` and `/v1/admin/*` requests are `401`;
- authenticated non-admin users cannot administer configuration, users, logs, or secrets;
- `/v1/models` contains exactly the intended surviving logical IDs;
- retired account and worker routes such as `/v1/accounts`, `/v1/prism-worker/health`, and `/v1/kimi-worker/health` are `404`;
- an approved official OpenAI-compatible route returns the requested logical model ID and reaches the intended upstream credential;
- Responses HTTP/WebSocket, Anthropic, Gemini, and audio workflows used by the deployment still pass their isolated or explicitly approved checks;
- provider/model edits and UI-managed settings survive restart, while real environment overrides remain authoritative;
- bundle export/preview/apply uses the same frozen options and destructive UI actions require confirmation;
- request/token/cost/concurrency accounting remains correct after success, upstream failure, streaming disconnect, and WebSocket disconnect; and
- external consumer credentials were not read or deleted by the migration utility.

Do not print provider responses, API keys, sealed secret values, account tokens, or backup contents into CI logs, tickets, or chat.

## 5. Rollback

### After `plan`

No source file changed except an explicitly requested new decision template. No rollback is required.

### After `prepare`, before `finalize`

`provider_accounts` and the operational database are unchanged.

1. Stop every writer.
2. Restore the intended configuration from the prepare backup's `data-dir/`, `legacy-config/`, and `legacy-env/` namespaces to the exact source locations recorded in its manifest. Preserve any files needed for forensic comparison; do not overwrite a running deployment.
3. Start the previous image/color with the restored configuration and original storage. Validate it before routing traffic.
4. Switch the frontdoor back through the established blue/green procedure and drain the candidate.

### After `finalize`

Finalization is a data recovery boundary, not a traffic flip. Restoring a pre-finalize SQLite snapshot can discard users, keys, usage, responses, and other writes committed after that snapshot.

1. Stop every writer and preserve the current files for diagnosis.
2. Decide explicitly whether software/config rollback is sufficient or account-row recovery is truly required. Do not restore an old database merely as a convenience.
3. If database restoration is approved, use the finalize backup manifest to identify each SQLite snapshot and its exact original relative path. Restore only the intended databases while offline, and ensure stale WAL/SHM/journal sidecars cannot be replayed into a restored snapshot.
4. Run SQLite integrity and preservation checks before starting a writer. Restore compatible configuration from the appropriate backup, start the previous image/color, validate, and only then switch traffic.
5. Account for post-backup data loss in the recovery record. If a globally consistent recovery cannot be established, keep the service stopped and escalate rather than starting both versions.

Multi-file config rollback is best effort, and finalize is transactional per database rather than across multiple independent database files. Backups are not encrypted and are never deleted by the utility; retain or dispose of them only under the operator's secret-handling policy.
