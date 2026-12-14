# Standalone API-first migration utility

Review utility for removing Model-Proxy consumer/subscription providers. It is not wired into the application runtime. It never uses `~/.model-proxy`, repository config, `MODEL_PROXY_DATA_DIR`, or `MODEL_PROXY_STORAGE_DIR` as an implicit source. Its synthetic tests and standalone typecheck are included in the root `bun run test` and `bun run typecheck` gates.

## Safety model

- `plan` is read-only except for an explicitly requested, no-clobber `--output` template.
- `prepare` and `finalize` require separate literal confirmation strings and separate, fresh backup directories.
- `prepare` requires explicit `--data-dir`, `--storage-dir`, `--backup-dir`, and `--decisions` paths.
- `finalize` requires explicit `--data-dir`, `--storage-dir`, and `--backup-dir` paths. It refuses to run unless the primary data config is already in a valid prepared state, so it cannot be used as a shortcut around `prepare`.
- Stop Model-Proxy before either modifying phase. The utility does not inspect, stop, restart, or signal services.
- Source/backup overlap, symlinks, malformed JSON, malformed SQLite files, unknown surviving providers, and incomplete decisions fail closed.
- Backups and newly written files are private: directories `0700`, files `0600`. A backup contains sensitive source material even though its manifest is redacted.
- No subprocesses, `rm -rf`, service commands, credential decryption, or external credential-store discovery are used.

## Commands

Run from the repository root with Bun:

```sh
# Dry-run plan. Storage inspection is optional only for this command.
bun scripts/api-first-migration/cli.ts plan \
  --data-dir /path/to/data \
  --storage-dir /path/to/storage \
  --legacy-config /path/to/legacy-config \
  --legacy-env /path/to/legacy.env \
  --output /path/to/new-decisions.json

# Optional: validate and preview a completed decisions file, still dry-run.
bun scripts/api-first-migration/cli.ts plan \
  --data-dir /path/to/data \
  --storage-dir /path/to/storage \
  --decisions /path/to/decisions.json

# Phase 1: fresh backup, then config changes. provider_accounts is retained.
bun scripts/api-first-migration/cli.ts prepare \
  --data-dir /path/to/data \
  --storage-dir /path/to/storage \
  --backup-dir /path/to/fresh-prepare-backup \
  --decisions /path/to/decisions.json \
  --legacy-config /path/to/legacy-config \
  --legacy-env /path/to/legacy.env \
  --confirm API_FIRST_PREPARE

# Validate the new service before this separate destructive phase.
bun scripts/api-first-migration/cli.ts finalize \
  --data-dir /path/to/data \
  --storage-dir /path/to/storage \
  --backup-dir /path/to/another-fresh-finalize-backup \
  --confirm API_FIRST_FINALIZE
```

`--legacy-config` is a config root that directly contains `providers/`, `models/`, and optionally `settings.json`/`secrets.json`. `--legacy-env` is deliberately separate: no `.env` is inferred from a current directory, a legacy config parent, or any live default. Omit either legacy option when not applicable.

The split Docker layout is supported explicitly, for example `--data-dir /app/data --storage-dir /app/.storage`. The utility does not assume SQLite is below the data directory. Backup namespaces always include both `data-dir/` and `storage-dir/`.

## Decisions

The plan template contains `action: null` placeholders and no route suggestions. Every affected logical model must be edited to exactly one action:

```json
{
  "version": 1,
  "decisions": [
    { "logical_name": "model-to-remove", "action": "retire" },
    { "logical_name": "model-with-official-survivor", "action": "keep" },
    {
      "logical_name": "stable-public-model-id",
      "action": "replace",
      "model_routings": [
        { "provider": "deepseek", "model": "deepseek-chat", "timeout_seconds": 60 }
      ]
    }
  ]
}
```

- **retire** moves every occurrence of that logical model into the backup and removes references to it from `fallback_model_routings`.
- **keep** removes only retired primary routes. Every affected occurrence in both config roots must retain at least one configured, enabled, non-retired official route; unknown/disabled surviving routes are refused.
- **replace** preserves the filename, `logical_name`, and all other model config while replacing `model_routings` with the supplied non-empty routes. This keeps the public logical model ID stable while changing upstream model IDs/aliases.
- Replacement providers must already exist, be enabled, and be non-retired. No paid-provider or other automatic substitution is generated.
- Decisions are strict: duplicate/unknown fields, missing affected models, unknown routes/providers, retired replacement providers, and ineffective decisions for unrelated models are rejected. For repeat-run idempotence, an already satisfied decision is accepted as a no-op; a retire decision for an already absent model is also a no-op.

Retirement covers provider filenames/names and provider `type` values `codex`, `claude-subscription`, `codex-oauth`, `supergrok`, `prism-astra`, `kimi-web`, `deepseek-web`, and `opencode`. A custom provider name with a retired type is retired too. The untyped `deepseek-web` OpenAI-compatible sidecar is retired by provider name; an ordinary official DeepSeek API provider named `deepseek` is preserved.

## Secret handling

Only keys beginning with these retired prefixes are removed from supplied config stores and an explicitly supplied legacy `.env`:

```text
CODEX_ SUPERGROK_ PRISM_ KIMI_WORKER_ KIMI_WEB_ DEEPSEEK_WEB_ DSWEB_ CHATGPT_ OPENCODE_
```

`secrets.json` values remain sealed strings; they are never decrypted or re-encrypted. Official `DEEPSEEK_API_KEY`, `KIMI_API_KEY`, unrelated credentials, users, API keys, usage, responses, and other files are preserved. Legacy `.env` comments/order are retained, but malformed assignment lines fail closed.

## Backup and finalize details

- Each SQLite file detected in either backup source is snapshotted with `VACUUM INTO`, then checked with `PRAGMA integrity_check`. This includes committed WAL contents; `-wal`, `-shm`, and `-journal` sidecars are not naively copied as database backups.
- `manifest.json` is written last and contains only source/relative paths, byte counts, phase, and file/SQLite counts. Its absence marks an incomplete backup.
- Config writes use same-directory temporary files, file `fsync`, atomic rename/no-clobber publish, and directory `fsync`. Apply errors trigger a best-effort byte-level rollback from captured originals.
- `prepare` never drops `provider_accounts`.
- `finalize` first refuses any primary data config that still has retired provider files/routes/keys, affected models, or unknown surviving provider references. It then creates another fresh backup and drops only the `provider_accounts` table (and the subscription pool's `provider_account_quota`) where present in SQLite files under the explicit storage root. Each database transaction checks unrelated user-table names and row counts plus integrity before commit. Absence of the table is an idempotent no-op.
- Finalize prints a redacted manual external-credential cleanup checklist. It never reads or modifies external credential paths.

## Tests and standalone typecheck

```sh
bun test scripts/api-first-migration/tests
bunx tsc -p scripts/api-first-migration/tsconfig.json
```

Fixtures use temporary directories only, including storage outside the data directory and an open WAL database. Canary values verify that plan output and manifests do not expose secret values. Tests also inject a late filesystem failure to verify byte-level rollback and prove that `finalize` refuses an unprepared config before creating a backup or deleting account rows.

## Limitations

- Only direct `config/providers/*.json` and `config/models/*.json` chat-model files are migrated. Audio-model configs and arbitrary application-specific files are backed up but not rewritten.
- The whole-tree backup is not a global point-in-time filesystem transaction. Each SQLite snapshot is internally consistent; stopping the service is required for cross-file consistency and to prevent concurrent config changes.
- Multi-file config rollback is best effort, not a filesystem-wide transaction. Finalize commits per SQLite database, not as one transaction across independent database files. To narrow that gap it first rehearses the drop and all preservation/integrity checks inside a rolled-back transaction on every database, and only then commits each one; if a commit still fails, the error names the databases already finalized and points to the fresh finalize backup.
- The legacy `.env` parser handles single-line `KEY=value` assignments, comments, and blank lines only. Multi-line quoted values are not supported and are rejected; collapse them to one line first.
- Rewritten config files and `.env` keep their original permission bits (as does rollback); only newly created files are written 0600.
- Existing config schemas are checked for the fields needed by the migration; this utility does not replace the application's full runtime schema validation.
- A failed backup may leave an incomplete private directory without `manifest.json`. Do not reuse it; investigate and handle it under operator policy. The utility never recursively deletes it.
- Backups are not encrypted. Protect and dispose of them according to local secret-handling policy.
