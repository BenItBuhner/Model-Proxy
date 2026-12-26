import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { getStorageDir } from "./storage-paths.ts";

let db: Database | undefined;
let dbPath: string | undefined;

export function getOperationalDb(): Database {
  const nextPath = join(getStorageDir("operational"), "model-proxy.sqlite");
  if (db !== undefined && dbPath === nextPath) return db;
  db?.close();
  dbPath = nextPath;
  mkdirSync(dirname(nextPath), { recursive: true });
  db = new Database(nextPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  runMigrations(db);
  return db;
}

export function closeOperationalDbForTests(): void {
  db?.close();
  db = undefined;
  dbPath = undefined;
}

function runMigrations(database: Database): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    runMigrationsLocked(database);
    database.exec("COMMIT");
  } catch (err) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

function runMigrationsLocked(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const current = database
    .query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get() as { version: number } | undefined;
  const version = current?.version ?? 0;
  if (version < 1) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'user')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        completion_logging_enabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_login_at TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        key_last_four TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS signup_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        multi_user_enabled INTEGER NOT NULL DEFAULT 0,
        open_signup_enabled INTEGER NOT NULL DEFAULT 0,
        invite_signup_enabled INTEGER NOT NULL DEFAULT 0,
        default_access_profile_id TEXT,
        default_limits_json TEXT NOT NULL DEFAULT '{}',
        invite_limits_json TEXT NOT NULL DEFAULT '{}',
        allow_user_key_creation INTEGER NOT NULL DEFAULT 1,
        allow_user_completion_logging INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        email TEXT,
        access_profile_id TEXT,
        limits_json TEXT NOT NULL DEFAULT '{}',
        expires_at TEXT NOT NULL,
        used_by_user_id TEXT REFERENCES users(id),
        used_at TEXT,
        revoked_at TEXT,
        created_by_user_id TEXT REFERENCES users(id),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        event_type TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO signup_settings (id, updated_at) VALUES (1, datetime('now'));
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, datetime('now'));
    `);
  }
  if (version < 2) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS access_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        entitlements_json TEXT NOT NULL DEFAULT '[]',
        limits_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_entitlements (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        allowed INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, resource_type, resource_id)
      );

      INSERT INTO schema_migrations (version, applied_at) VALUES (2, datetime('now'));
    `);
  }
  if (version < 3) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS user_limits (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        requests_per_minute INTEGER,
        requests_per_day INTEGER,
        tokens_per_day INTEGER,
        cost_usd_per_day REAL,
        concurrent_requests INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_buckets (
        user_id TEXT NOT NULL,
        bucket_type TEXT NOT NULL,
        bucket_start TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        token_count INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, bucket_type, bucket_start)
      );

      INSERT INTO schema_migrations (version, applied_at) VALUES (3, datetime('now'));
    `);
  }
  if (version < 4) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS fusion_conversations (
        conversation_id TEXT PRIMARY KEY,
        client TEXT,
        project TEXT,
        principal_id TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fusion_turns (
        turn_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES fusion_conversations(conversation_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        input_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fusion_runs (
        fusion_run_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        turn_id TEXT NOT NULL REFERENCES fusion_turns(turn_id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES fusion_conversations(conversation_id) ON DELETE CASCADE,
        logical_model TEXT NOT NULL,
        effort TEXT NOT NULL,
        cache_key TEXT,
        cache_hit INTEGER NOT NULL DEFAULT 0,
        input_fingerprint TEXT NOT NULL,
        config_fingerprint TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        started_at TEXT NOT NULL,
        completed_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS fusion_subagent_runs (
        subagent_run_id TEXT PRIMARY KEY,
        fusion_run_id TEXT NOT NULL REFERENCES fusion_runs(fusion_run_id) ON DELETE CASCADE,
        parent_run_id TEXT,
        subtask_id TEXT NOT NULL,
        focus_area TEXT NOT NULL,
        description_hash TEXT NOT NULL,
        model_routing TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cached', 'skipped')),
        started_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER,
        output_hash TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS fusion_upstream_attempts (
        upstream_attempt_id TEXT PRIMARY KEY,
        parent_run_id TEXT NOT NULL,
        fusion_run_id TEXT NOT NULL REFERENCES fusion_runs(fusion_run_id) ON DELETE CASCADE,
        phase TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        api_key_env_var TEXT,
        route_index INTEGER,
        attempt_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
        latency_ms INTEGER,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_fusion_turns_conversation ON fusion_turns(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_fusion_runs_turn ON fusion_runs(turn_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_fusion_runs_request ON fusion_runs(request_id);
      CREATE INDEX IF NOT EXISTS idx_fusion_subagent_runs_fusion ON fusion_subagent_runs(fusion_run_id);
      CREATE INDEX IF NOT EXISTS idx_fusion_upstream_attempts_fusion ON fusion_upstream_attempts(fusion_run_id);

      INSERT INTO schema_migrations (version, applied_at) VALUES (4, datetime('now'));
    `);
  }
  if (version < 5) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS responses (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        model TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        messages_json TEXT NOT NULL DEFAULT '[]',
        response_json TEXT NOT NULL,
        store_enabled INTEGER NOT NULL DEFAULT 1,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_responses_owner_created
        ON responses(owner_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_responses_expires
        ON responses(expires_at);
      INSERT INTO schema_migrations (version, applied_at) VALUES (5, datetime('now'));
    `);
  }
  if (version < 6) {
    database.exec(`
      ALTER TABLE responses ADD COLUMN input_json TEXT NOT NULL DEFAULT '[]';
      INSERT INTO schema_migrations (version, applied_at) VALUES (6, datetime('now'));
    `);
  }
  if (version < 7) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS provider_accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('oauth', 'token')),
        label TEXT NOT NULL DEFAULT '',
        email TEXT,
        account_id TEXT,
        plan TEXT,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        id_token TEXT,
        expires_at TEXT,
        owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        shared INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'disabled')),
        last_error TEXT,
        last_used_at TEXT,
        last_refreshed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider
        ON provider_accounts(provider, status);
      CREATE INDEX IF NOT EXISTS idx_provider_accounts_owner
        ON provider_accounts(owner_user_id);

      CREATE TABLE IF NOT EXISTS external_identities (
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (provider, external_id)
      );

      INSERT INTO schema_migrations (version, applied_at) VALUES (7, datetime('now'));
    `);
  }
  if (version < 8) {
    // External SSO identities (Clerk) were removed; drop the unused table.
    database.exec(`
      DROP TABLE IF EXISTS external_identities;
      INSERT INTO schema_migrations (version, applied_at) VALUES (8, datetime('now'));
    `);
  }
  if (version < 9) {
    // Databases first opened by the API-first build skipped provider_accounts
    // in migration 7. Legacy subscription accounts are kept, so recreate it.
    database.exec(`
      CREATE TABLE IF NOT EXISTS provider_accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('oauth', 'token')),
        label TEXT NOT NULL DEFAULT '',
        email TEXT,
        account_id TEXT,
        plan TEXT,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        id_token TEXT,
        expires_at TEXT,
        owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        shared INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'disabled')),
        last_error TEXT,
        last_used_at TEXT,
        last_refreshed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider
        ON provider_accounts(provider, status);
      CREATE INDEX IF NOT EXISTS idx_provider_accounts_owner
        ON provider_accounts(owner_user_id);
      INSERT INTO schema_migrations (version, applied_at) VALUES (9, datetime('now'));
    `);
  }
  if (version < 10) {
    migrateAccountPool(database);
  }
  if (version < 11) {
    migrateEmailAuth(database);
  }
  if (version < 12) {
    migrateExternalIdentity(database);
  }
  if (version < 13) {
    migratePrivacyVault(database);
  }
  if (version < 14) {
    migratePrivacyVaultSurrogateIndex(database);
  }
}

/**
 * v13: Privacy Shield vault entries and sealed Responses vault snapshots.
 */
function migratePrivacyVault(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS privacy_vault (
      token_id TEXT PRIMARY KEY,
      session_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      action TEXT NOT NULL,
      value_ciphertext TEXT NOT NULL,
      surrogate TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_privacy_vault_session ON privacy_vault(session_hash);
    CREATE INDEX IF NOT EXISTS idx_privacy_vault_expires ON privacy_vault(expires_at);
    CREATE INDEX IF NOT EXISTS idx_privacy_vault_surrogate ON privacy_vault(session_hash, surrogate);
  `);
  if (!columnsOf(database, "responses").has("vault_blob")) {
    database.exec("ALTER TABLE responses ADD COLUMN vault_blob TEXT");
  }
  database.exec(
    "INSERT INTO schema_migrations (version, applied_at) VALUES (13, datetime('now'));",
  );
}

/**
 * v14: enforce one surrogate per session so concurrent vault writes cannot
 * create ambiguous surrogate lookups.
 */
function migratePrivacyVaultSurrogateIndex(database: Database): void {
  database.exec(`
    DELETE FROM privacy_vault
    WHERE surrogate IS NOT NULL
      AND rowid NOT IN (
        SELECT rowid FROM (
          SELECT rowid,
                 ROW_NUMBER() OVER (
                   PARTITION BY session_hash, surrogate
                   ORDER BY last_used_at DESC, rowid DESC
                 ) AS rn
          FROM privacy_vault
          WHERE surrogate IS NOT NULL
        )
        WHERE rn = 1
      );
    DROP INDEX IF EXISTS idx_privacy_vault_surrogate;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_privacy_vault_surrogate
      ON privacy_vault(session_hash, surrogate)
      WHERE surrogate IS NOT NULL;
    INSERT INTO schema_migrations (version, applied_at) VALUES (14, datetime('now'));
  `);
}

/**
 * v12: hosted profile. `external_id` links a local user row to its identity
 * provider (a Clerk user id), so sign-ins map to one stable row even if the
 * email address changes upstream.
 */
function migrateExternalIdentity(database: Database): void {
  if (!columnsOf(database, "users").has("external_id")) {
    database.exec("ALTER TABLE users ADD COLUMN external_id TEXT");
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_external_id
      ON users(external_id) WHERE external_id IS NOT NULL;
    INSERT INTO schema_migrations (version, applied_at) VALUES (12, datetime('now'));
  `);
}

/**
 * v11: email verification, password reset and first-run setup codes.
 * Accounts that existed before verification was introduced are treated as
 * verified (they were created by an owner or an invite).
 */
function migrateEmailAuth(database: Database): void {
  const userColumns = columnsOf(database, "users");
  if (!userColumns.has("email_verified_at")) {
    database.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT");
    database.exec("UPDATE users SET email_verified_at = created_at");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password', 'owner_setup')),
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, purpose);
    CREATE TABLE IF NOT EXISTS mail_outbox (
      id TEXT PRIMARY KEY,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      delivery TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO schema_migrations (version, applied_at) VALUES (11, datetime('now'));
  `);
}

const ACCOUNT_COLUMNS = [
  "id",
  "provider",
  "kind",
  "label",
  "access_token",
  "refresh_token",
  "expires_at",
  "owner_user_id",
  "shared",
  "status",
  "created_at",
  "updated_at",
  "metadata_json",
];

function columnsOf(database: Database, table: string): Set<string> {
  const rows = database.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/**
 * v10: subscription account pool. provider_accounts comes from an older
 * build's v7 or from v9; a table with the expected shape keeps its rows and
 * only gains the routing columns. A table of any other shape is renamed
 * aside (never dropped) so a fresh one can be created.
 */
function migrateAccountPool(database: Database): void {
  const existing = columnsOf(database, "provider_accounts");
  if (existing.size > 0 && !ACCOUNT_COLUMNS.every((column) => existing.has(column))) {
    database.exec("ALTER TABLE provider_accounts RENAME TO provider_accounts_legacy_pre_v10");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS provider_accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('oauth', 'token')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      account_id TEXT,
      plan TEXT,
      access_token TEXT NOT NULL,
      refresh_token TEXT,
      id_token TEXT,
      expires_at TEXT,
      owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      shared INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'disabled')),
      last_error TEXT,
      last_used_at TEXT,
      last_refreshed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider
      ON provider_accounts(provider, status);
    CREATE INDEX IF NOT EXISTS idx_provider_accounts_owner
      ON provider_accounts(owner_user_id);
  `);
  const columns = columnsOf(database, "provider_accounts");
  for (const [name, ddl] of [
    ["email", "email TEXT"],
    ["account_id", "account_id TEXT"],
    ["plan", "plan TEXT"],
    ["id_token", "id_token TEXT"],
    ["last_error", "last_error TEXT"],
    ["last_used_at", "last_used_at TEXT"],
    ["last_refreshed_at", "last_refreshed_at TEXT"],
    ["priority", "priority INTEGER NOT NULL DEFAULT 0"],
    ["plan_weight", "plan_weight REAL"],
  ] as const) {
    if (!columns.has(name)) database.exec(`ALTER TABLE provider_accounts ADD COLUMN ${ddl}`);
  }
  database.exec(`
    -- Pooled accounts are private to their owner; sharing is no longer supported.
    UPDATE provider_accounts SET shared = 0;
    CREATE TABLE IF NOT EXISTS provider_account_quota (
      account_id TEXT PRIMARY KEY REFERENCES provider_accounts(id) ON DELETE CASCADE,
      snapshot_json TEXT,
      observed_at INTEGER,
      cooldown_until INTEGER,
      cooldown_reason TEXT,
      cooldown_scope TEXT
    );
    INSERT INTO schema_migrations (version, applied_at) VALUES (10, datetime('now'));
  `);
}
